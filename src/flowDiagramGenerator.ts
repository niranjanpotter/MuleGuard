import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { detectMuleAppRoot } from './codeReviewEngine';
import { getResolvedConfig } from './config';
import { analyzeDocument, extractFlows, findTagEnd, maskXmlComments } from './diagnostics';
import { escapeHtml, redactSecretText } from './types';
import {
  AppIndex,
  buildIndex,
  buildIndexForRoots,
  evaluateFlowErrorHandling,
  evaluateFlowMUnitCoverage,
  FlowInfo,
  getAppIndexForUri,
  resolveAppFlowRef,
  WorkspaceIndex,
} from './workspaceIndex';

export type DiagramScope = 'application' | 'end-to-end';
export type DiagramPrivacyMode = 'private' | 'sharing-redacted';

export type EdgeType =
  | 'control-flow'
  | 'conditional'
  | 'parallel'
  | 'http-dependency'
  | 'data-mapping'
  | 'error-propagation';

export interface DiagramNode {
  id: string;
  label: string;
  nodeType:
    | 'entry'
    | 'processor'
    | 'scope'
    | 'flow-ref'
    | 'transform'
    | 'connector'
    | 'error-handler'
    | 'external-caller'
    | 'unknown'
    | 'dependency-flow';
  group: string;
  file?: string;
  line?: number;
  changed?: boolean;
}

export interface DiagramEdge {
  from: string;
  to: string;
  edgeType: EdgeType;
  label?: string;
}

export interface DwlFieldMapping {
  sourceField: string;
  outputField: string;
  transformation: string;
  scriptLocation: string;
  resolved: boolean;
  changed?: boolean;
}

export interface ErrorPathEntry {
  scope: string;
  handler: string;
  location: string;
  propagation: string;
}

export interface SourceInventoryEntry {
  kind: string;
  name: string;
  file: string;
  lineRange: string;
  provenance: string;
}

export interface DiagramFindingSummary {
  ruleId: string;
  severity: string;
  evidenceStatus: string;
  location: string;
  message: string;
}

export interface FlowDiagramModel {
  operationName: string;
  methodPath?: string;
  appName: string;
  environment: string;
  scope: DiagramScope;
  privacyMode: DiagramPrivacyMode;
  apiLayerLabel: string;
  generatedAt: string;
  gitComparisonLabel?: string;
  unresolvedNotes: string[];
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  executionSteps: string[];
  dwlMappings: DwlFieldMapping[];
  errorPaths: ErrorPathEntry[];
  sourceInventory: SourceInventoryEntry[];
  findings: DiagramFindingSummary[];
  changedSummary: string[];
  mermaidSource: string;
  svgMarkup: string;
  htmlGuide: string;
}

function redactForSharing(text: string, privacyMode: DiagramPrivacyMode): string {
  const alwaysRedacted = redactSecretText(text);
  if (privacyMode === 'private') {
    return alwaysRedacted;
  }
  return alwaysRedacted
    // Internal/host URLs
    .replace(/https?:\/\/[^\s"'<>)]+/gi, '[REDACTED_URL]')
    // Windows / Unix user/machine paths
    .replace(/[A-Za-z]:\\[^\s"'<>)]+/g, '[MACHINE_PATH]')
    .replace(/\/(?:Users|home|opt|var)\/[^\s"'<>)]+/gi, '[MACHINE_PATH]')
    // Common ticket identifiers
    .replace(/\b[A-Z]{2,10}-\d{2,6}\b/g, '[TICKET_ID]');
}

function stableNodeId(prefix: string, seed: string | undefined, idx: number): string {
  const raw = (seed ?? 'node').toString();
  const clean = raw.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 24);
  return `${prefix}_${clean || 'node'}_${idx}`;
}

/**
 * Extracts deterministic DataWeave field mappings (`outField: expr [default x]`).
 * Dynamic or multi-line complex blocks are marked `resolved: false` instead of guessed.
 */
export function extractDwlMappings(
  dwText: string,
  scriptLocation: string,
  privacyMode: DiagramPrivacyMode
): DwlFieldMapping[] {
  const mappings: DwlFieldMapping[] = [];
  const parts = dwText.split('---');
  const body = parts.length > 1 ? parts.slice(1).join('---') : dwText;
  const lines = body.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;

    // Match single-line key: value assignment
    const assignMatch = /^["']?([a-zA-Z_][\w.-]*)["']?\s*:\s*([^,{}\n]+?)(?:,)?$/.exec(trimmed);
    if (!assignMatch) continue;

    const outField = assignMatch[1];
    const rhs = assignMatch[2].trim();
    const isComplex = rhs.includes('->') || rhs.includes('match ') || rhs.endsWith('{') || rhs.endsWith('[');
    const sourceMatch = /\b(?:payload|vars|attributes)(?:\.[a-zA-Z_][\w]*)+/.exec(rhs);

    mappings.push({
      sourceField: isComplex ? '(complex expression)' : sourceMatch?.[0] ?? '(literal/computed)',
      outputField: outField,
      transformation: redactForSharing(rhs, privacyMode),
      scriptLocation: redactForSharing(scriptLocation, privacyMode),
      resolved: !isComplex,
    });
  }

  return mappings;
}

function buildDeterministicMermaid(
  nodes: DiagramNode[],
  edges: DiagramEdge[],
  scope: DiagramScope
): string {
  const lines: string[] = ['flowchart TB'];
  const byGroup = new Map<string, DiagramNode[]>();
  for (const n of nodes) {
    const list = byGroup.get(n.group) ?? [];
    list.push(n);
    byGroup.set(n.group, list);
  }

  let grpIdx = 0;
  for (const [groupName, grpNodes] of byGroup.entries()) {
    const gid = `G_${grpIdx++}`;
    lines.push(`  subgraph ${gid}["${groupName.replace(/"/g, "'")}"]`);
    for (const n of grpNodes) {
      const lbl = n.label.replace(/"/g, "'");
      if (n.nodeType === 'entry') lines.push(`    ${n.id}(["${lbl}"])`);
      else if (n.nodeType === 'error-handler') lines.push(`    ${n.id}{{"${lbl}"}}`);
      else if (n.nodeType === 'unknown' || n.nodeType === 'external-caller') lines.push(`    ${n.id}[/"${lbl}"/]`);
      else lines.push(`    ${n.id}["${lbl}"]`);
    }
    lines.push('  end');
  }

  for (const e of edges) {
    const lbl = e.label ? `|"${e.label.replace(/"/g, "'")}"|` : '';
    if (e.edgeType === 'error-propagation') lines.push(`  ${e.from} -.->${lbl} ${e.to}`);
    else if (e.edgeType === 'http-dependency' || e.edgeType === 'data-mapping') lines.push(`  ${e.from} ==>${lbl} ${e.to}`);
    else lines.push(`  ${e.from} -->${lbl} ${e.to}`);
  }

  void scope;
  return lines.join('\n');
}

/**
 * Pure offline SVG renderer (zero external JS or CDN required).
 * Distributes nodes cleanly per swimlane/group with typed edges, arrows, and accessible labels.
 */
export function renderOfflineSvgDiagram(nodes: DiagramNode[], edges: DiagramEdge[]): string {
  const colWidth = 344;
  const rowHeight = 92;
  const paddingX = 24;
  const paddingY = 52;

  const groups: string[] = [];
  const byGroup = new Map<string, DiagramNode[]>();
  for (const n of nodes) {
    if (!byGroup.has(n.group)) groups.push(n.group);
    const list = byGroup.get(n.group) ?? [];
    list.push(n);
    byGroup.set(n.group, list);
  }

  const maxRows = Math.max(1, ...Array.from(byGroup.values()).map((g) => g.length));
  const width = Math.max(580, groups.length * colWidth + paddingX * 2);
  const height = Math.max(280, maxRows * rowHeight + paddingY + 40);

  const pos = new Map<string, { x: number; y: number; w: number; h: number }>();
  const boxW = 286;
  const boxH = 44;

  const groupRects: string[] = [];
  const nodeShapes: string[] = [];

  groups.forEach((gName, colIdx) => {
    const gx = paddingX + colIdx * colWidth;
    const grpNodes = byGroup.get(gName)!;
    const gh = grpNodes.length * rowHeight + 42;
    const shortGroup = gName.length > 36 ? `${gName.slice(0, 33)}...` : gName;
    groupRects.push(
      `<rect x="${gx}" y="14" width="${colWidth - 24}" height="${gh}" rx="10" class="svg-group" />` +
        `<text x="${gx + 14}" y="35" class="svg-group-title"><title>${escapeHtml(gName)}</title>${escapeHtml(shortGroup)}</text>`
    );

    grpNodes.forEach((n, rowIdx) => {
      const nx = gx + 17;
      const ny = 52 + rowIdx * rowHeight;
      pos.set(n.id, { x: nx, y: ny, w: boxW, h: boxH });
      const shortLbl = n.label.length > 36 ? `${n.label.slice(0, 33)}...` : n.label;
      const typeClass = `svg-node svg-type-${n.nodeType}${n.changed ? ' svg-node-changed' : ''}`;
      nodeShapes.push(
        `<g class="svg-node-group" data-node-id="${escapeHtml(n.id)}"${
          n.file ? ` data-file="${escapeHtml(n.file)}" data-line="${n.line ?? 1}"` : ''
        }>` +
          `<title>${escapeHtml(n.label)}</title>` +
          `<rect x="${nx}" y="${ny}" width="${boxW}" height="${boxH}" rx="8" class="${typeClass}" />` +
          `<text x="${nx + 12}" y="${ny + 26}" class="svg-node-label">${escapeHtml(shortLbl)}</text>` +
          `</g>`
      );
    });
  });

  const edgePaths: string[] = [];
  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;

    const sameColumn = Math.abs(a.x - b.x) < 20;
    let d: string;
    let labelX: number;
    let labelY: number;

    if (sameColumn) {
      const x1 = a.x + a.w / 2;
      const y1 = a.y + a.h;
      const x2 = b.x + b.w / 2;
      const y2 = b.y;
      const midY = (y1 + y2) / 2;
      d = `M ${x1} ${y1} L ${x2} ${y2}`;
      labelX = (x1 + x2) / 2 + 8;
      labelY = midY + 3;
    } else if (b.x > a.x) {
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      const midX = (x1 + x2) / 2;
      d = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
      labelX = midX;
      labelY = (y1 + y2) / 2 - 6;
    } else {
      const x1 = a.x;
      const y1 = a.y + a.h / 2;
      const x2 = b.x + b.w;
      const y2 = b.y + b.h / 2;
      const midX = (x1 + x2) / 2;
      d = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
      labelX = midX;
      labelY = (y1 + y2) / 2 - 6;
    }

    const dash =
      e.edgeType === 'error-propagation'
        ? ' stroke-dasharray="5,4"'
        : e.edgeType === 'conditional' || e.edgeType === 'parallel'
        ? ' stroke-dasharray="8,3"'
        : '';
    const strokeClass = `svg-edge svg-edge-${e.edgeType}`;
    const shortEdgeLbl = e.label && e.label.length > 22 ? `${e.label.slice(0, 19)}...` : e.label;
    edgePaths.push(
      `<path d="${d}" fill="none"${dash} class="${strokeClass}" marker-end="url(#arrow)" />` +
        (shortEdgeLbl
          ? `<text x="${labelX}" y="${labelY}" text-anchor="${sameColumn ? 'start' : 'middle'}" class="svg-edge-label">${escapeHtml(shortEdgeLbl)}</text>`
          : '')
    );
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" class="mg-flow-svg" role="img" aria-label="MuleGuard Flow Architecture Diagram">
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
    </marker>
  </defs>
  ${groupRects.join('\n  ')}
  ${edgePaths.join('\n  ')}
  ${nodeShapes.join('\n  ')}
</svg>`;
}

/**
 * Generates the offline self-contained Section 5.10 HTML Review Guide with zoom/pan,
 * Light/Dark/High-Contrast themes, collapsible sections, and zero external CDN calls.
 */
export function renderOfflineFlowGuideHtml(model: FlowDiagramModel, interactiveEditorMode = false): string {
  const title = escapeHtml(`${model.appName} — ${model.operationName}`);
  const navScript = interactiveEditorMode
    ? `
    const vscodeApi = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
    document.querySelectorAll('[data-file]').forEach(el => {
      el.style.cursor = 'pointer';
      el.addEventListener('click', () => {
        if (vscodeApi) {
          vscodeApi.postMessage({ type: 'openLocation', file: el.getAttribute('data-file'), line: Number(el.getAttribute('data-line') || '1') });
        }
      });
    });`
    : '';

  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
  <title>MuleGuard Flow Guide: ${title}</title>
  <style>
    :root {
      --bg: #0b1120; --card: #131c31; --fg: #e2e8f0; --muted: #94a3b8; --border: #24324d; --accent: #38bdf8;
    }
    [data-theme="light"] {
      --bg: #f8fafc; --card: #ffffff; --fg: #0f172a; --muted: #475569; --border: #cbd5e1; --accent: #0369a1;
    }
    [data-theme="hc"] {
      --bg: #000000; --card: #0a0a0a; --fg: #ffffff; --muted: #facc15; --border: #ffffff; --accent: #00ffff;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.55; padding: 20px; }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 16px; background: var(--card); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 18px; }
    .btn { background: transparent; color: var(--fg); border: 1px solid var(--border); padding: 6px 12px; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 0.84rem; }
    .btn:hover, .btn:focus-visible { border-color: var(--accent); outline: 2px solid var(--accent); outline-offset: 1px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 18px; margin-bottom: 16px; }
    h1 { margin: 0 0 6px; font-size: 1.45rem; }
    h2 { margin: 0 0 10px; font-size: 1.12rem; color: var(--accent); }
    .meta { color: var(--muted); font-size: 0.88rem; }
    .diagram-viewport { overflow: auto; border: 1px solid var(--border); border-radius: 8px; padding: 10px; background: rgba(127,127,127,0.06); }
    .diagram-stage { transform-origin: top left; transition: transform 0.15s ease; }
    .svg-group { fill: rgba(56, 189, 248, 0.06); stroke: var(--border); stroke-width: 1.5; }
    .svg-group-title { fill: var(--accent); font-size: 12px; font-weight: 700; }
    .svg-node { fill: var(--card); stroke: var(--accent); stroke-width: 1.5; }
    .svg-node-changed { stroke: #f59e0b; stroke-width: 2.5; }
    .svg-type-error-handler { stroke: #ef4444; }
    .svg-type-unknown, .svg-type-external-caller { stroke: #a855f7; stroke-dasharray: 4,3; }
    .svg-node-label { fill: var(--fg); font-size: 12px; font-family: ui-monospace, monospace; }
    .svg-edge { stroke: var(--muted); stroke-width: 1.6; color: var(--muted); }
    .svg-edge-error-propagation { stroke: #ef4444; color: #ef4444; }
    .svg-edge-http-dependency { stroke: var(--accent); color: var(--accent); stroke-width: 2.2; }
    .svg-edge-label { fill: var(--muted); font-size: 10px; }
    .legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: 0.82rem; color: var(--muted); margin-top: 8px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
    th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
    th { color: var(--accent); }
    pre { background: rgba(0,0,0,0.28); padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 0.82rem; border: 1px solid var(--border); }
    details summary { cursor: pointer; font-weight: 700; color: var(--accent); }
  </style>
</head>
<body>
  <div class="toolbar" role="region" aria-label="Diagram Controls">
    <div>
      <strong>MuleGuard Flow &amp; Review Guide</strong>
      <span class="meta"> • ${escapeHtml(model.privacyMode === 'sharing-redacted' ? 'Redacted Sharing Export' : 'Private Source Mode')}</span>
    </div>
    <div style="display:flex; flex-wrap:wrap; gap:6px;">
      <button type="button" class="btn" onclick="setZoom(zoom + 0.15)">Zoom +</button>
      <button type="button" class="btn" onclick="setZoom(Math.max(0.5, zoom - 0.15))">Zoom -</button>
      <button type="button" class="btn" onclick="setZoom(1)">Fit 100%</button>
      <button type="button" class="btn" onclick="setTheme('dark')">Dark</button>
      <button type="button" class="btn" onclick="setTheme('light')">Light</button>
      <button type="button" class="btn" onclick="setTheme('hc')">High Contrast</button>
    </div>
  </div>

  <!-- 1. Overview -->
  <section class="card">
    <h1>${escapeHtml(model.operationName)}</h1>
    <div class="meta">
      <strong>Application:</strong> ${escapeHtml(model.appName)} (${escapeHtml(model.apiLayerLabel)}) •
      <strong>Environment:</strong> ${escapeHtml(model.environment)} •
      <strong>Scope:</strong> ${escapeHtml(model.scope)}
      ${model.methodPath ? ` • <strong>Route:</strong> <code>${escapeHtml(model.methodPath)}</code>` : ''}
    </div>
  </section>

  <!-- 2. Architecture -->
  <section class="card">
    <h2>1. Architecture &amp; Collaborators</h2>
    <p class="meta">Applications, imported libraries, external callers, and downstream dependencies identified from source configuration:</p>
    <ul>
      ${Array.from(new Set(model.nodes.map((n) => n.group))).map((g) => `<li><strong>${escapeHtml(g)}</strong></li>`).join('\n      ')}
    </ul>
    ${
      model.unresolvedNotes.length > 0
        ? `<p class="meta"><strong>Unresolved Links / Dynamic Inputs:</strong></p><ul>${model.unresolvedNotes.map((u) => `<li>⚠️ ${escapeHtml(u)}</li>`).join('')}</ul>`
        : ''
    }
  </section>

  <!-- 3. Flow Diagram -->
  <section class="card">
    <h2>2. Flow Diagram</h2>
    <div class="diagram-viewport" tabindex="0" aria-label="Interactive flow diagram viewport">
      <div class="diagram-stage" id="diagram-stage">${model.svgMarkup}</div>
    </div>
    <div class="legend">
      <span>─── Solid: Control Flow</span>
      <span>- - - Dashed: Conditional / Parallel</span>
      <span style="color:#ef4444;">- · - Red Dashed: Error Propagation</span>
      <span style="color:var(--accent);">═══ Heavy: Cross-API / Mapping</span>
      <span>[ / ] Purple Dashed: External / Unknown</span>
    </div>
    <details style="margin-top:12px;">
      <summary>View Deterministic Mermaid Source</summary>
      <pre>${escapeHtml(model.mermaidSource)}</pre>
    </details>
  </section>

  <!-- 4. Execution Guide -->
  <section class="card">
    <h2>3. Execution Guide</h2>
    <ol>${model.executionSteps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>
  </section>

  <!-- 5. DataWeave Mappings -->
  <section class="card">
    <h2>4. DataWeave Mappings (${model.dwlMappings.length})</h2>
    ${
      model.dwlMappings.length === 0
        ? '<p class="meta">No static field mappings extracted for this flow.</p>'
        : `<table><thead><tr><th>Output Field</th><th>Source Field</th><th>Transform / Default</th><th>Script</th><th>Status</th></tr></thead><tbody>
        ${model.dwlMappings
          .map(
            (m) => `<tr><td><code>${escapeHtml(m.outputField)}</code></td><td><code>${escapeHtml(m.sourceField)}</code></td><td><code>${escapeHtml(m.transformation)}</code></td><td><code>${escapeHtml(m.scriptLocation)}</code></td><td>${m.resolved ? 'Resolved' : 'Unresolved (complex)'}</td></tr>`
          )
          .join('')}
        </tbody></table>`
    }
  </section>

  <!-- 6. Error Paths -->
  <section class="card">
    <h2>5. Error Paths</h2>
    <table><thead><tr><th>Scope</th><th>Handler / Ref</th><th>Location</th><th>Behavior</th></tr></thead><tbody>
      ${model.errorPaths.map((e) => `<tr><td>${escapeHtml(e.scope)}</td><td><code>${escapeHtml(e.handler)}</code></td><td><code>${escapeHtml(e.location)}</code></td><td>${escapeHtml(e.propagation)}</td></tr>`).join('')}
    </tbody></table>
  </section>

  <!-- 7. Source Inventory -->
  <section class="card">
    <h2>6. Source Inventory</h2>
    <table><thead><tr><th>Kind</th><th>Name</th><th>Path</th><th>Lines</th><th>Provenance</th></tr></thead><tbody>
      ${model.sourceInventory.map((s) => `<tr><td>${escapeHtml(s.kind)}</td><td><code>${escapeHtml(s.name)}</code></td><td><code>${escapeHtml(s.file)}</code></td><td>${escapeHtml(s.lineRange)}</td><td>${escapeHtml(s.provenance)}</td></tr>`).join('')}
    </tbody></table>
  </section>

  <!-- 8. Review Findings -->
  <section class="card">
    <h2>7. Review Findings (${model.findings.length})</h2>
    ${
      model.findings.length === 0
        ? '<p class="meta">No deterministic findings on inspected source files.</p>'
        : `<table><thead><tr><th>Rule</th><th>Severity</th><th>Evidence Status</th><th>Location</th><th>Message</th></tr></thead><tbody>
        ${model.findings.map((f) => `<tr><td><code>${escapeHtml(f.ruleId)}</code></td><td>${escapeHtml(f.severity)}</td><td>${escapeHtml(f.evidenceStatus)}</td><td><code>${escapeHtml(f.location)}</code></td><td>${escapeHtml(f.message)}</td></tr>`).join('')}
        </tbody></table>`
    }
  </section>

  ${
    model.gitComparisonLabel
      ? `<section class="card"><h2>8. Changes (${escapeHtml(model.gitComparisonLabel)})</h2><ul>${
          model.changedSummary.length > 0
            ? model.changedSummary.map((c) => `<li>${escapeHtml(c)}</li>`).join('')
            : '<li class="meta">No changed nodes detected inside this operation.</li>'
        }</ul></section>`
      : ''
  }

  <!-- 10. Generation Details -->
  <section class="card">
    <h2>${model.gitComparisonLabel ? '9' : '8'}. Generation Details</h2>
    <p class="meta">
      <strong>Model Type:</strong> Static source analysis model (not a runtime execution trace).<br>
      <strong>Generated At:</strong> ${escapeHtml(model.generatedAt)} •
      <strong>Scope:</strong> ${escapeHtml(model.scope)} •
      <strong>Environment:</strong> ${escapeHtml(model.environment)}
    </p>
  </section>

  <script>
    var zoom = 1;
    function setZoom(z) {
      zoom = z;
      var stage = document.getElementById('diagram-stage');
      if (stage) stage.style.transform = 'scale(' + zoom + ')';
    }
    function setTheme(t) {
      document.documentElement.setAttribute('data-theme', t);
    }
    ${navScript}
  </script>
</body>
</html>`;
}

/**
 * Generates a complete Section 5.10 deterministic Flow Diagram & Offline Review Guide for any Mule operation/flow.
 */
export async function generateFlowDiagramModel(opts: {
  appRoot: string;
  flowName?: string;
  scope?: DiagramScope;
  environment?: string;
  privacyMode?: DiagramPrivacyMode;
  apiLayerLabel?: string;
  gitComparisonLabel?: string;
  changedFiles?: Set<string>;
}): Promise<FlowDiagramModel> {
  const scope = opts.scope ?? 'application';
  const privacyMode = opts.privacyMode ?? 'private';
  const cfg = getResolvedConfig(vscode.Uri.file(opts.appRoot));
  const environment = opts.environment ?? cfg.referenceEnvironment;
  const appName = path.basename(opts.appRoot);
  const apiLayerLabel = opts.apiLayerLabel ?? 'Configurable API Layer';

  const wsIndex: WorkspaceIndex = await buildIndexForRoots([opts.appRoot]);
  const appIndex: AppIndex = getAppIndexForUri(wsIndex, opts.appRoot)!;

  let targetFlowName = opts.flowName?.trim() || '';
  if (!targetFlowName) {
    const allFlows = Array.from(appIndex.flows.values()).flat();
    const preferred =
      allFlows.find((f) => f.isApikitRoute) ??
      allFlows.find((f) => f.hasEventSource) ??
      allFlows[0];
    targetFlowName = preferred?.name ?? appName;
  }

  const nodes: DiagramNode[] = [];
  const edges: DiagramEdge[] = [];
  const executionSteps: string[] = [];
  const dwlMappings: DwlFieldMapping[] = [];
  const errorPaths: ErrorPathEntry[] = [];
  const sourceInventory: SourceInventoryEntry[] = [];
  const unresolvedNotes: string[] = [];
  const changedSummary: string[] = [];
  const findingsSummary: DiagramFindingSummary[] = [];
  const visitedFlows = new Set<string>();

  let nodeCounter = 0;
  const MAX_DEPTH = 6;
  const MAX_NODES = 60;

  // Separate upstream caller discovery: show External Caller if no local caller exists
  const callers = appIndex.callers.get(targetFlowName);
  if (!callers || callers.size === 0) {
    const extId = stableNodeId('EXT', 'external_caller', nodeCounter++);
    nodes.push({
      id: extId,
      label: 'External Caller (upstream project absent)',
      nodeType: 'external-caller',
      group: 'External / Callers',
    });
    const entryTargetId = stableNodeId('FLW', targetFlowName, nodeCounter);
    edges.push({ from: extId, to: entryTargetId, edgeType: 'control-flow', label: 'triggers' });
  }

  const walkFlow = (flowName: string, depth: number, incomingPrevId?: string, edgeLabel?: string) => {
    if (nodes.length >= MAX_NODES || depth > MAX_DEPTH) {
      return;
    }
    if (visitedFlows.has(flowName)) {
      const recId = stableNodeId('REC', flowName, nodeCounter++);
      nodes.push({
        id: recId,
        label: `Recursion: ${flowName}`,
        nodeType: 'unknown',
        group: `${appName} (Cycles)`,
      });
      if (incomingPrevId) {
        edges.push({ from: incomingPrevId, to: recId, edgeType: 'control-flow', label: edgeLabel ?? 'recursive call' });
      }
      return;
    }
    visitedFlows.add(flowName);

    const flowList = appIndex.flows.get(flowName) ?? [];
    if (flowList.length === 0) {
      const prov = resolveAppFlowRef(appIndex, flowName, cfg.externalSymbols);
      const extNodeId = stableNodeId('DEP', flowName, nodeCounter++);
      nodes.push({
        id: extNodeId,
        label:
          prov.state === 'dependency'
            ? `${flowName} (${prov.artifact})`
            : prov.state === 'declared-external'
            ? `${flowName} (declared external)`
            : `${flowName} (${prov.state})`,
        nodeType: prov.state === 'dependency' ? 'dependency-flow' : 'unknown',
        group: prov.artifact ? `Dependency: ${prov.artifact}` : 'Unresolved / External Dependencies',
      });
      if (incomingPrevId) {
        edges.push({ from: incomingPrevId, to: extNodeId, edgeType: 'control-flow', label: edgeLabel ?? prov.state });
      }
      if (prov.state === 'unknown' || prov.state === 'missing') {
        unresolvedNotes.push(`Flow-ref '${flowName}': ${prov.reason ?? prov.state}`);
      }
      sourceInventory.push({
        kind: prov.kind,
        name: flowName,
        file: prov.resource ?? '(unavailable)',
        lineRange: '-',
        provenance: prov.state,
      });
      return;
    }

    const fi: FlowInfo = flowList[0];
    const relFile = redactForSharing(path.relative(appIndex.appRoot, fi.uri.fsPath).replace(/\\/g, '/'), privacyMode);
    const isFileChanged = opts.changedFiles?.has(relFile) ?? false;
    if (isFileChanged) {
      changedSummary.push(`Modified flow source: ${flowName} (${relFile})`);
    }

    sourceInventory.push({
      kind: fi.kind,
      name: fi.name,
      file: relFile,
      lineRange: `L${fi.line}`,
      provenance: 'local',
    });

    const entryId = stableNodeId('FLW', fi.name, nodeCounter++);
    nodes.push({
      id: entryId,
      label: `${fi.kind}: ${fi.name}`,
      nodeType: 'entry',
      group: `${appName} (${apiLayerLabel})`,
      file: relFile,
      line: fi.line,
      changed: isFileChanged,
    });

    if (incomingPrevId) {
      edges.push({ from: incomingPrevId, to: entryId, edgeType: 'control-flow', label: edgeLabel ?? 'flow-ref' });
    }

    // Read body XML
    let body = '';
    try {
      const rawXml = fs.readFileSync(fi.uri.fsPath, 'utf8');
      const masked = maskXmlComments(rawXml);
      if (fi.kind === 'flow') {
        const found = extractFlows(masked).find((f) => f.name === fi.name);
        body = found?.body ?? '';
      } else {
        const sm = new RegExp(
          `<sub-flow\\s+[^>]*?(?<![\\w:-])name\\s*=\\s*["']${fi.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>([\\s\\S]*?)<\\/sub-flow\\s*>`,
          'i'
        ).exec(masked);
        body = sm?.[1] ?? '';
      }

      // Collect deterministic findings on this XML file
      const diagDoc = vscode.Uri.file(fi.uri.fsPath);
      void diagDoc;
    } catch {
      body = '';
    }

    // Extract error handling metadata
    const ehStatus = evaluateFlowErrorHandling(fi, [fi], appIndex);
    errorPaths.push({
      scope: `${fi.name} (${fi.kind})`,
      handler: fi.errorHandlerRef ?? (fi.hasFlowLevelErrorHandler ? 'inline <error-handler>' : 'none'),
      location: `${relFile}:${fi.line}`,
      propagation: ehStatus.reason ?? (ehStatus.handled ? 'Handled' : 'Unprotected / propagates out of scope'),
    });

    if (fi.hasFlowLevelErrorHandler || fi.errorHandlerRef) {
      const ehId = stableNodeId('EH', fi.name, nodeCounter++);
      nodes.push({
        id: ehId,
        label: `error-handler: ${fi.errorHandlerRef ?? 'inline'}`,
        nodeType: 'error-handler',
        group: `${appName} (${apiLayerLabel})`,
        file: relFile,
        line: fi.line,
      });
      edges.push({ from: entryId, to: ehId, edgeType: 'error-propagation', label: 'on error' });
    }

    // V120-07: Scoped recursive XML control-flow parser so mutually exclusive <choice> branches
    // and parallel <scatter-gather> routes never fabricate serial edges between branches.
    interface TopXmlElem {
      tag: string;
      openTag: string;
      innerBody: string;
      isSelfClosing: boolean;
    }

    const extractTopLevelElements = (xmlText: string): TopXmlElem[] => {
      const elems: TopXmlElem[] = [];
      let pos = 0;
      while (pos < xmlText.length) {
        const lt = xmlText.indexOf('<', pos);
        if (lt === -1) break;
        if (xmlText.startsWith('<!--', lt)) {
          const endC = xmlText.indexOf('-->', lt + 4);
          pos = endC === -1 ? xmlText.length : endC + 3;
          continue;
        }
        if (xmlText.startsWith('<![CDATA[', lt)) {
          const endCd = xmlText.indexOf(']]>', lt + 9);
          pos = endCd === -1 ? xmlText.length : endCd + 3;
          continue;
        }
        if (xmlText[lt + 1] === '/' || xmlText[lt + 1] === '?' || xmlText[lt + 1] === '!') {
          const gt = findTagEnd(xmlText, lt);
          pos = gt === -1 ? xmlText.length : gt + 1;
          continue;
        }

        const tagMatch = /^<([a-zA-Z_][\w:.-]*)/.exec(xmlText.slice(lt));
        if (!tagMatch) {
          pos = lt + 1;
          continue;
        }
        const rawTag = tagMatch[1];
        const tag = rawTag.toLowerCase();
        const openEnd = findTagEnd(xmlText, lt);
        if (openEnd === -1) break;
        const openTag = xmlText.slice(lt, openEnd + 1);
        const isSelfClosing = openTag.endsWith('/>');
        if (isSelfClosing) {
          elems.push({ tag, openTag, innerBody: '', isSelfClosing: true });
          pos = openEnd + 1;
          continue;
        }

        // Find matching closing tag accounting for nested same-name tags
        let scan = openEnd + 1;
        let depthCount = 1;
        let closeStart = -1;
        let closeEnd = -1;
        const sameTagRx = new RegExp(
          `<(\\/?)${rawTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s/>])`,
          'gi'
        );
        sameTagRx.lastIndex = scan;
        let sm: RegExpExecArray | null;
        while ((sm = sameTagRx.exec(xmlText)) !== null) {
          const idx = sm.index;
          const isClose = sm[1] === '/';
          const endGt = findTagEnd(xmlText, idx);
          if (endGt === -1) break;
          const full = xmlText.slice(idx, endGt + 1);
          if (isClose) {
            depthCount--;
            if (depthCount === 0) {
              closeStart = idx;
              closeEnd = endGt + 1;
              break;
            }
          } else if (!full.endsWith('/>')) {
            depthCount++;
          }
          sameTagRx.lastIndex = endGt + 1;
        }

        if (closeStart === -1) {
          elems.push({ tag, openTag, innerBody: '', isSelfClosing: true });
          pos = openEnd + 1;
        } else {
          elems.push({
            tag,
            openTag,
            innerBody: xmlText.slice(openEnd + 1, closeStart),
            isSelfClosing: false,
          });
          pos = closeEnd;
        }
      }
      return elems;
    };

    const connectFromExits = (
      fromIds: string[],
      toId: string,
      edgeType: EdgeType,
      label?: string
    ): void => {
      for (const fId of fromIds) {
        edges.push({ from: fId, to: toId, edgeType, label });
      }
    };

    const walkXmlBlock = (
      xmlSlice: string,
      incomingIds: string[],
      firstEdgeType?: EdgeType,
      firstEdgeLabel?: string
    ): string[] => {
      let currentExits = [...incomingIds];
      let pendingEdgeType = firstEdgeType;
      let pendingEdgeLabel = firstEdgeLabel;
      const children = extractTopLevelElements(xmlSlice);

      for (const elem of children) {
        if (nodes.length >= MAX_NODES) break;
        const { tag, openTag, innerBody } = elem;
        if (tag === 'error-handler' || tag === 'on-error-propagate' || tag === 'on-error-continue') {
          continue;
        }
        const docName = /\bdoc:name\s*=\s*["']([^"']+)["']/i.exec(openTag)?.[1];

        if (tag === 'choice') {
          const choiceId = stableNodeId('SCP', 'choice', nodeCounter++);
          nodes.push({
            id: choiceId,
            label: `choice${docName ? `: ${docName}` : ''}`,
            nodeType: 'scope',
            group: `${appName} (${apiLayerLabel})`,
            file: relFile,
            line: fi.line,
          });
          connectFromExits(currentExits, choiceId, pendingEdgeType ?? 'conditional', pendingEdgeLabel ?? 'branching');
          pendingEdgeType = undefined;
          pendingEdgeLabel = undefined;
          executionSteps.push(`Evaluates mutually exclusive conditional routes inside <choice> in '${fi.name}'`);

          const branchElems = extractTopLevelElements(innerBody).filter(
            (b) => b.tag === 'when' || b.tag === 'otherwise'
          );
          const branchExitIds: string[] = [];
          for (const br of branchElems) {
            const expr = /\bexpression\s*=\s*["']([^"']+)["']/i.exec(br.openTag)?.[1];
            const brLabel = br.tag === 'when' ? (expr ? `when ${expr.slice(0, 18)}` : 'when') : 'otherwise';
            executionSteps.push(`Branch <${br.tag}> inside <choice> of '${fi.name}'`);
            const exits = walkXmlBlock(br.innerBody, [choiceId], 'conditional', brLabel);
            branchExitIds.push(...exits);
          }
          currentExits = branchExitIds.length > 0 ? branchExitIds : [choiceId];
          continue;
        }

        if (tag === 'scatter-gather') {
          const sgId = stableNodeId('SCP', 'scatter_gather', nodeCounter++);
          nodes.push({
            id: sgId,
            label: `scatter-gather${docName ? `: ${docName}` : ''}`,
            nodeType: 'scope',
            group: `${appName} (${apiLayerLabel})`,
            file: relFile,
            line: fi.line,
          });
          connectFromExits(currentExits, sgId, pendingEdgeType ?? 'parallel', pendingEdgeLabel ?? 'parallel routes');
          pendingEdgeType = undefined;
          pendingEdgeLabel = undefined;
          executionSteps.push(`Executes parallel routes inside <scatter-gather> in '${fi.name}' (concurrent, not strictly sequential)`);

          const routes = extractTopLevelElements(innerBody).filter((r) => r.tag === 'route');
          const routeExits: string[] = [];
          routes.forEach((rt, rIdx) => {
            const exits = walkXmlBlock(rt.innerBody, [sgId], 'parallel', `route ${rIdx + 1}`);
            routeExits.push(...exits);
          });
          currentExits = routeExits.length > 0 ? routeExits : [sgId];
          continue;
        }

        if (tag === 'foreach' || tag === 'parallel-foreach' || tag === 'try' || tag === 'async' || tag === 'until-successful') {
          const scopeId = stableNodeId('SCP', tag, nodeCounter++);
          nodes.push({
            id: scopeId,
            label: `${tag}${docName ? `: ${docName}` : ''}`,
            nodeType: 'scope',
            group: `${appName} (${apiLayerLabel})`,
            file: relFile,
            line: fi.line,
          });
          connectFromExits(currentExits, scopeId, pendingEdgeType ?? 'control-flow', pendingEdgeLabel ?? 'scope');
          pendingEdgeType = undefined;
          pendingEdgeLabel = undefined;
          executionSteps.push(`Enters <${tag}> scope in '${fi.name}'`);

          if (tag === 'try' && /<error-handler\b/i.test(innerBody)) {
            const tryEhId = stableNodeId('EH', `try_${fi.name}`, nodeCounter++);
            nodes.push({
              id: tryEhId,
              label: 'try error-handler (scoped)',
              nodeType: 'error-handler',
              group: `${appName} (${apiLayerLabel})`,
              file: relFile,
              line: fi.line,
            });
            edges.push({ from: scopeId, to: tryEhId, edgeType: 'error-propagation', label: 'try error' });
          }

          const innerExits = walkXmlBlock(innerBody, [scopeId]);
          currentExits = innerExits.length > 0 ? innerExits : [scopeId];
          continue;
        }

        if (tag === 'flow-ref') {
          const refTarget = /(?<![\w:-])name\s*=\s*["']([^"']+)["']/i.exec(openTag)?.[1]?.trim();
          if (refTarget) {
            executionSteps.push(`Calls flow-ref '${refTarget}' from '${fi.name}'`);
            if (refTarget.startsWith('#[')) {
              const dynId = stableNodeId('DYN', 'dynamic_ref', nodeCounter++);
              nodes.push({
                id: dynId,
                label: `Dynamic flow-ref: ${redactForSharing(refTarget, privacyMode)}`,
                nodeType: 'unknown',
                group: 'Unresolved / Dynamic Targets',
              });
              connectFromExits(currentExits, dynId, pendingEdgeType ?? 'control-flow', pendingEdgeLabel ?? 'dynamic');
              pendingEdgeType = undefined;
              pendingEdgeLabel = undefined;
              unresolvedNotes.push(`Dynamic flow-ref target '${refTarget}' inside '${fi.name}'`);
              currentExits = [dynId];
            } else {
              for (const prev of currentExits) {
                walkFlow(refTarget, depth + 1, prev, pendingEdgeLabel ?? 'flow-ref');
              }
              pendingEdgeType = undefined;
              pendingEdgeLabel = undefined;
            }
          }
          continue;
        }

        if (tag === 'ee:transform') {
          const nodeId = stableNodeId('DW', docName ?? 'transform', nodeCounter++);
          nodes.push({
            id: nodeId,
            label: `Transform: ${docName ?? 'ee:transform'}`,
            nodeType: 'transform',
            group: `${appName} (${apiLayerLabel})`,
            file: relFile,
            line: fi.line,
          });
          connectFromExits(currentExits, nodeId, pendingEdgeType ?? 'control-flow', pendingEdgeLabel);
          pendingEdgeType = undefined;
          pendingEdgeLabel = undefined;
          currentExits = [nodeId];
          executionSteps.push(`Executes DataWeave transform '${docName ?? 'ee:transform'}' in '${fi.name}'`);

          const resAttr = /\bresource\s*=\s*["']([^"']+)["']/i.exec(innerBody)?.[1];
          if (resAttr) {
            if (resAttr.includes('#[') || /aws-s3::/i.test(resAttr)) {
              unresolvedNotes.push(`Dynamic/remote DWL resource '${resAttr}' requires runtime resolution`);
            } else {
              const candidateDwl = path.join(appIndex.appRoot, 'src', 'main', 'resources', resAttr);
              if (fs.existsSync(candidateDwl)) {
                const dwContent = fs.readFileSync(candidateDwl, 'utf8');
                dwlMappings.push(...extractDwlMappings(dwContent, resAttr, privacyMode));
              }
            }
          } else {
            const cdataMatch = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(innerBody);
            if (cdataMatch?.[1]) {
              dwlMappings.push(
                ...extractDwlMappings(cdataMatch[1], `${relFile}#${docName ?? 'transform'}`, privacyMode)
              );
            }
          }
          continue;
        }

        if (tag === 'http:request' || tag.startsWith('db:')) {
          const cfgRef = /\bconfig-ref\s*=\s*["']([^"']+)["']/i.exec(openTag)?.[1] ?? '';
          const targetPath = /\bpath\s*=\s*["']([^"']+)["']/i.exec(openTag)?.[1] ?? '';
          const nodeId = stableNodeId('CONN', `${tag}_${cfgRef}`, nodeCounter++);
          const label = redactForSharing(`${tag} (${docName ?? cfgRef}) ${targetPath}`.trim(), privacyMode);
          nodes.push({
            id: nodeId,
            label,
            nodeType: 'connector',
            group: tag.startsWith('db:') ? 'Downstream Databases' : 'Downstream HTTP Systems',
            file: relFile,
            line: fi.line,
          });
          const eType = pendingEdgeType ?? (tag === 'http:request' ? 'http-dependency' : 'control-flow');
          const eLbl = pendingEdgeLabel ?? (tag === 'http:request' ? redactForSharing(targetPath || 'HTTP', privacyMode) : 'query/op');
          connectFromExits(currentExits, nodeId, eType, eLbl);
          pendingEdgeType = undefined;
          pendingEdgeLabel = undefined;
          currentExits = [nodeId];
          executionSteps.push(`Invokes ${tag} (${docName ?? cfgRef}) in '${fi.name}'`);
          if (tag === 'http:request' && scope === 'end-to-end') {
            unresolvedNotes.push(`External HTTP call '${label}' target service was not resolved across repositories.`);
          }
        }
      }

      return currentExits;
    };

    walkXmlBlock(body, [entryId]);
  };

  walkFlow(targetFlowName, 0);

  // Gather deterministic file findings via analyzeDocument
  const scannedFilesForFindings = new Set<string>();
  for (const s of sourceInventory) {
    if (s.provenance !== 'local') continue;
    const abs = path.resolve(opts.appRoot, s.file);
    if (scannedFilesForFindings.has(abs) || !fs.existsSync(abs)) continue;
    scannedFilesForFindings.add(abs);
    const content = fs.readFileSync(abs, 'utf8');
    const doc = {
      uri: vscode.Uri.file(abs),
      fileName: abs,
      languageId: abs.endsWith('.dwl') ? 'dataweave' : 'xml',
      version: 1,
      lineCount: content.split(/\r?\n/).length,
      getText: () => content,
      lineAt: (l: number) => ({ text: content.split(/\r?\n/)[l] ?? '' }),
      positionAt: (offset: number) => {
        const slice = content.slice(0, offset);
        const lines = slice.split(/\r?\n/);
        return new vscode.Position(lines.length - 1, lines[lines.length - 1].length);
      },
      offsetAt: () => 0,
    } as unknown as vscode.TextDocument;

    for (const d of analyzeDocument(doc, wsIndex)) {
      findingsSummary.push({
        ruleId: String(d.code ?? 'MG'),
        severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : d.severity === vscode.DiagnosticSeverity.Information ? 'info' : 'warning',
        evidenceStatus: 'VERIFIED',
        location: `${s.file}:${d.range.start.line + 1}`,
        message: redactForSharing(d.message, privacyMode),
      });
    }
  }

  const munitCov = evaluateFlowMUnitCoverage(targetFlowName, appIndex);
  executionSteps.push(
    `Static MUnit check for '${targetFlowName}': ${munitCov.status} — ${munitCov.detail}`
  );

  const primaryFlow = appIndex.flows.get(targetFlowName)?.[0];
  const methodPath = primaryFlow?.listenerPaths?.[0]
    ? `${primaryFlow.listenerPaths[0].method ?? 'ANY'} ${primaryFlow.listenerPaths[0].path}`
    : undefined;

  const mermaidSource = buildDeterministicMermaid(nodes, edges, scope);
  const svgMarkup = renderOfflineSvgDiagram(nodes, edges);

  const partialModel: FlowDiagramModel = {
    operationName: targetFlowName,
    methodPath: methodPath ? redactForSharing(methodPath, privacyMode) : undefined,
    appName,
    environment,
    scope,
    privacyMode,
    apiLayerLabel,
    generatedAt: new Date().toISOString(),
    gitComparisonLabel: opts.gitComparisonLabel,
    unresolvedNotes,
    nodes,
    edges,
    executionSteps,
    dwlMappings,
    errorPaths,
    sourceInventory,
    findings: findingsSummary,
    changedSummary,
    mermaidSource,
    svgMarkup,
    htmlGuide: '',
  };

  partialModel.htmlGuide = renderOfflineFlowGuideHtml(partialModel, false);
  return partialModel;
}

/**
 * Interactive Command: MuleGuard: Generate Flow Diagram (`muleguard.generateFlowDiagram`)
 */
export async function executeGenerateFlowDiagramCommand(arg?: { resourceUri?: vscode.Uri; label?: string }): Promise<void> {
  const root = await detectMuleAppRoot(true);
  if (!root) {
    void vscode.window.showErrorMessage('MuleGuard: Open a MuleSoft application folder first.');
    return;
  }

  const wsIndex = await buildIndex();
  const appIndex = getAppIndexForUri(wsIndex, root);
  if (!appIndex || appIndex.flows.size === 0) {
    void vscode.window.showInformationMessage('MuleGuard: No flows indexed in the selected application.');
    return;
  }

  let flowName = arg?.label;
  if (!flowName || !appIndex.flows.has(flowName)) {
    // Check cursor in active XML editor
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document.fileName.toLowerCase().endsWith('.xml')) {
      const textBefore = editor.document.getText(new vscode.Range(0, 0, editor.selection.active.line + 1, 0));
      const flowMatches = Array.from(textBefore.matchAll(/<(?:flow|sub-flow)\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["']/gi));
      if (flowMatches.length > 0) {
        flowName = flowMatches[flowMatches.length - 1][1];
      }
    }
  }

  if (!flowName || !appIndex.flows.has(flowName)) {
    const picked = await vscode.window.showQuickPick(
      Array.from(appIndex.flows.keys()).sort(),
      { placeHolder: 'Select flow or APIkit operation to generate Flow Diagram & HTML Guide' }
    );
    if (!picked) return;
    flowName = picked;
  }

  const scopePick = await vscode.window.showQuickPick(
    [
      { label: 'Application Scope (local flows, imported dependencies & external connectors)', value: 'application' as DiagramScope },
      { label: 'Application + Unresolved External Callouts', value: 'end-to-end' as DiagramScope },
    ],
    { placeHolder: 'Select diagram scope (cross-repo endpoints are explicitly labeled unresolved)' }
  );
  if (!scopePick) return;

  // V120-13: Offer explicit environment label picker from discovered config files
  const envCandidates = new Set<string>(['production', 'staging', 'dev']);
  const cfgDir = path.join(root, 'src', 'main', 'resources', 'config');
  if (fs.existsSync(cfgDir)) {
    for (const f of fs.readdirSync(cfgDir)) {
      const m = /^([a-zA-Z0-9_-]+)\.(?:ya?ml|properties)$/i.exec(f);
      if (m) envCandidates.add(m[1]);
    }
  }
  const envPick = await vscode.window.showQuickPick(Array.from(envCandidates), {
    placeHolder: 'Select target environment label for this static snapshot',
  });
  if (!envPick) return;

  const privacyPick = await vscode.window.showQuickPick(
    [
      { label: 'Private Source Mode (redacts credentials only)', value: 'private' as DiagramPrivacyMode },
      { label: 'Redacted Sharing Mode (strips hostnames, machine paths & ticket IDs)', value: 'sharing-redacted' as DiagramPrivacyMode },
    ],
    { placeHolder: 'Select export privacy mode' }
  );
  if (!privacyPick) return;

  const model = await generateFlowDiagramModel({
    appRoot: root,
    flowName,
    scope: scopePick.value,
    environment: envPick,
    privacyMode: privacyPick.value,
  });

  const panel = vscode.window.createWebviewPanel(
    'muleguardFlowDiagram',
    `Flow Diagram: ${flowName}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  panel.webview.html = renderOfflineFlowGuideHtml(model, true);
  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg?.type === 'openLocation' && typeof msg.file === 'string') {
      const target = path.resolve(root, msg.file);
      if (target.startsWith(path.resolve(root)) && fs.existsSync(target)) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
        const ln = Math.max(0, Number(msg.line || 1) - 1);
        await vscode.window.showTextDocument(doc, {
          selection: new vscode.Range(ln, 0, ln, 0),
          viewColumn: vscode.ViewColumn.One,
        });
      }
    }
  });

  const safeOp = flowName.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const exportChoice = await vscode.window.showInformationMessage(
    `Generated offline flow diagram for '${flowName}'. Export standalone HTML, Mermaid, or SVG?`,
    'Export HTML Guide',
    'Export Mermaid (.mmd)',
    'Export SVG (.svg)'
  );

  if (exportChoice) {
    const ext = exportChoice.includes('HTML') ? 'html' : exportChoice.includes('Mermaid') ? 'mmd' : 'svg';
    const defaultUri = vscode.Uri.file(
      path.join(root, 'docs', `${model.appName}-${safeOp}-guide.${ext}`)
    );
    const saveUri = await vscode.window.showSaveDialog({
      defaultUri,
      filters: { [ext.toUpperCase()]: [ext] },
    });
    if (saveUri) {
      fs.mkdirSync(path.dirname(saveUri.fsPath), { recursive: true });
      const content =
        ext === 'html' ? model.htmlGuide : ext === 'mmd' ? model.mermaidSource : model.svgMarkup;
      fs.writeFileSync(saveUri.fsPath, content, 'utf8');
      void vscode.window.showInformationMessage(`Saved ${path.basename(saveUri.fsPath)}.`);
    }
  }
}
