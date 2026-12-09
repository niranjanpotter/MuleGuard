import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  buildWorkspaceExcludeGlob,
  getResolvedConfig,
  getWorkspaceRootForUri,
  isExcludedFilePath,
} from './config';
import { redactSecretText } from './types';

export interface EnvDiffResult {
  baseFile: string;
  targetFile: string;
  baseKeyCount: number;
  targetKeyCount: number;
  missingInTarget: string[];
  missingInBase: string[];
}

export interface FlowComplexityMetric {
  flow: string;
  kind: 'flow' | 'sub-flow';
  file: string;
  processors: number;
  maxNestingDepth: number;
  rating: 'LOW' | 'MEDIUM' | 'HIGH';
}

export interface SecretScanFinding {
  file: string;
  line: number;
  rule: string;
  redactedPreview: string;
}

/**
 * Parses nested YAML (.yaml / .yml) keys into dotted full paths (e.g. `db.timeout`, `http.timeout`)
 * without returning or exposing property values.
 */
export function parseYamlKeyPaths(content: string): Set<string> {
  const keys = new Set<string>();
  const stack: Array<{ indent: number; key: string }> = [];
  const lines = content.replace(/\r\n/g, '\n').split('\n');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') {
      continue;
    }
    // Skip pure sequence items `- item` unless they introduce `- key: val`
    const indent = (/^(\s*)/.exec(rawLine)?.[1] ?? '').length;
    const match = /^\s*(?:-\s+)?([a-zA-Z0-9_.-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (!match) {
      continue;
    }

    const key = match[1].trim();
    const rest = match[2].trim();

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    const fullPath = [...stack.map((s) => s.key), key].join('.');
    if (rest.length === 0 || rest.startsWith('#')) {
      stack.push({ indent, key });
      // Also record parent container only if needed; leaf properties matter most for diffing
      keys.add(fullPath);
    } else {
      keys.add(fullPath);
    }
  }

  return keys;
}

/**
 * Pure comparison helper between two YAML/YML configuration file contents using full dotted key paths.
 */
export function diffYamlKeySets(
  baseLabel: string,
  baseContent: string,
  targetLabel: string,
  targetContent: string
): EnvDiffResult {
  const keys1 = parseYamlKeyPaths(baseContent);
  const keys2 = parseYamlKeyPaths(targetContent);

  return {
    baseFile: baseLabel,
    targetFile: targetLabel,
    baseKeyCount: keys1.size,
    targetKeyCount: keys2.size,
    missingInTarget: [...keys1].filter((k) => !keys2.has(k)),
    missingInBase: [...keys2].filter((k) => !keys1.has(k)),
  };
}

/**
 * Feature 11: Env Config Diff (supports `.yaml` and `.yml`, full dotted key paths, no values displayed).
 */
export async function compareEnvConfigs(): Promise<void> {
  const cfg = getResolvedConfig();
  const excludeGlob = buildWorkspaceExcludeGlob(cfg.exclude);
  const yamlUris = await vscode.workspace.findFiles('**/*.{yaml,yml}', excludeGlob);

  if (yamlUris.length < 2) {
    void vscode.window.showInformationMessage(
      'MuleGuard: Need at least 2 YAML (.yaml/.yml) configuration files to run an Env Diff.'
    );
    return;
  }

  const rootPath = getWorkspaceRootForUri();
  const items = yamlUris.map((u) => ({
    label: rootPath ? path.relative(rootPath, u.fsPath).replace(/\\/g, '/') : path.basename(u.fsPath),
    description: u.fsPath,
    uri: u,
  }));

  const file1 = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select base configuration file (e.g. dev.yaml)',
  });
  if (!file1) return;

  const file2 = await vscode.window.showQuickPick(
    items.filter((i) => i.uri.fsPath !== file1.uri.fsPath),
    {
      placeHolder: 'Select target configuration file to compare against (e.g. prod.yaml)',
    }
  );
  if (!file2) return;

  const content1 = fs.readFileSync(file1.uri.fsPath, 'utf8');
  const content2 = fs.readFileSync(file2.uri.fsPath, 'utf8');
  const diff = diffYamlKeySets(file1.label, content1, file2.label, content2);

  let report = `# MuleGuard Environment Config Diff\n\n`;
  report += `**Base File:** \`${diff.baseFile}\` (${diff.baseKeyCount} key paths)\n`;
  report += `**Comparison File:** \`${diff.targetFile}\` (${diff.targetKeyCount} key paths)\n\n`;
  report += `> Compares parsed dotted key paths (without exposing values).\n\n`;
  report += `## Missing in ${diff.targetFile} (${diff.missingInTarget.length})\n`;
  if (diff.missingInTarget.length === 0) {
    report += `*None. All key paths in ${diff.baseFile} are present.*\n\n`;
  } else {
    report += diff.missingInTarget.map((k) => `- ❌ \`${k}\``).join('\n') + '\n\n';
  }

  report += `## Missing in ${diff.baseFile} (${diff.missingInBase.length})\n`;
  if (diff.missingInBase.length === 0) {
    report += `*None. All key paths in ${diff.targetFile} are present.*\n\n`;
  } else {
    report += diff.missingInBase.map((k) => `- ⚠️ \`${k}\``).join('\n') + '\n\n';
  }

  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: report,
  });
  await vscode.window.showTextDocument(doc);
}

const SECRET_SCAN_PATTERNS = [
  { rule: 'AWS Access Key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'JWT Token', regex: /\beyJ[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.?[A-Za-z0-9-_.+/=]*\b/ },
  { rule: 'PEM Private Key Header', regex: /-----BEGIN (?:[A-Z ]*?)PRIVATE KEY-----/ },
  {
    rule: 'Hardcoded Password Attribute/Key',
    regex: /\bpassword\s*[:=]\s*["'](?!\$\{|\#\[)(?!\!\[)([^"']{4,})["']/i,
  },
  {
    rule: 'Hardcoded Client Secret / API Key',
    regex: /\b(?:client_?secret|api_?key|access_?token)\s*[:=]\s*["'](?!\$\{|\#\[)(?!\!\[)([^"']{6,})["']/i,
  },
];

/**
 * Pure deterministic secret pattern scanner that redacts all matched secret values in returned previews.
 */
export function scanContentForSecrets(
  content: string,
  fileLabel: string
): SecretScanFinding[] {
  const results: SecretScanFinding[] = [];
  const lines = content.split(/\r?\n/);

  lines.forEach((line, idx) => {
    for (const p of SECRET_SCAN_PATTERNS) {
      if (p.regex.test(line)) {
        const redacted = redactSecretText(line.trim()).substring(0, 90);
        results.push({
          file: fileLabel,
          line: idx + 1,
          rule: p.rule,
          redactedPreview: redacted,
        });
      }
    }
  });

  return results;
}

/**
 * Feature 12: Secret Scanner (Pattern-based credential scan with mandatory redaction).
 */
export async function runSecretScanner(): Promise<void> {
  const cfg = getResolvedConfig();
  const excludeGlob = buildWorkspaceExcludeGlob(cfg.exclude);
  const files = await vscode.workspace.findFiles(
    '**/*.{xml,dwl,yaml,yml,properties,json}',
    excludeGlob
  );

  const findings: SecretScanFinding[] = [];
  const rootPath = getWorkspaceRootForUri();

  for (const uri of files) {
    if (isExcludedFilePath(uri.fsPath, cfg.exclude)) {
      continue;
    }
    try {
      const content = fs.readFileSync(uri.fsPath, 'utf8');
      const rel = rootPath
        ? path.relative(rootPath, uri.fsPath).replace(/\\/g, '/')
        : path.basename(uri.fsPath);
      findings.push(...scanContentForSecrets(content, rel));
    } catch {
      // ignore unreadable file
    }
  }

  if (findings.length === 0) {
    void vscode.window.showInformationMessage(
      'MuleGuard Secret Scanner: 0 pattern-matched credentials found in scanned workspace files.'
    );
    return;
  }

  let report = `# MuleGuard Secret Scan Report\n\n`;
  report += `**Matched Findings:** ${findings.length}  \n`;
  report += `**Detection Coverage:** Deterministic regex patterns (AWS keys, JWT headers, PEM private key headers, non-placeholder password/clientSecret/apiKey/accessToken literals). Does not run statistical Shannon entropy analysis. Secret values are redacted below.\n\n`;
  report += `| File | Line | Pattern Rule | Redacted Preview |\n`;
  report += `| :--- | :--- | :--- | :--- |\n`;
  for (const f of findings) {
    report += `| \`${f.file}\` | ${f.line} | **${f.rule}** | \`${f.redactedPreview.replace(/\|/g, '\\|')}\` |\n`;
  }

  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: report,
  });
  await vscode.window.showTextDocument(doc);

  void vscode.window.showWarningMessage(
    `MuleGuard Secret Scanner detected ${findings.length} potential credential finding(s). Check redacted report.`
  );
}

const SCOPE_CONTAINER_TAGS = new Set([
  'choice',
  'foreach',
  'parallel-foreach',
  'scatter-gather',
  'try',
  'until-successful',
  'async',
  'round-robin',
  'first-successful',
]);

/**
 * Calculates consistent processor counts and true maximum nesting depth using a stack parser.
 */
export function computeFlowComplexityMetrics(
  xmlContent: string,
  fileLabel: string
): FlowComplexityMetric[] {
  const metrics: FlowComplexityMetric[] = [];
  const masked = xmlContent.replace(/<!--[\s\S]*?(?:-->|$)/g, (c) =>
    c.replace(/[^\r\n]/g, ' ')
  );
  const flowBlockRegex = /<(flow|sub-flow)\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/\1\s*>/gi;

  let m: RegExpExecArray | null;
  while ((m = flowBlockRegex.exec(masked)) !== null) {
    const kind = m[1].toLowerCase() as 'flow' | 'sub-flow';
    const flowName = m[2].trim();
    const body = m[3];

    let processors = 0;
    let maxDepth = 0;
    const scopeStack: string[] = [];

    const tagRegex = /<\/?([a-zA-Z_][\w:.-]*)([^>]*?)>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tagRegex.exec(body)) !== null) {
      const fullTag = tm[0];
      const tagName = tm[1].toLowerCase();
      const isClosing = fullTag.startsWith('</');
      const isSelfClosing = fullTag.endsWith('/>');

      if (isClosing) {
        const idx = scopeStack.lastIndexOf(tagName);
        if (idx !== -1) {
          scopeStack.splice(idx, 1);
        }
        continue;
      }

      if (tagName.includes(':') && !tagName.startsWith('ee:set-') && !tagName.startsWith('ee:message') && !tagName.startsWith('ee:variables')) {
        processors++;
      } else if (tagName === 'logger' || tagName === 'set-payload' || tagName === 'set-variable' || tagName === 'flow-ref') {
        processors++;
      }

      if (!isSelfClosing && SCOPE_CONTAINER_TAGS.has(tagName)) {
        scopeStack.push(tagName);
        if (scopeStack.length > maxDepth) {
          maxDepth = scopeStack.length;
        }
      }
    }

    let rating: 'LOW' | 'MEDIUM' | 'HIGH' = 'LOW';
    if (processors > 15 || maxDepth > 3) rating = 'HIGH';
    else if (processors > 8 || maxDepth > 1) rating = 'MEDIUM';

    metrics.push({
      flow: flowName,
      kind,
      file: fileLabel,
      processors,
      maxNestingDepth: maxDepth,
      rating,
    });
  }

  return metrics;
}

/**
 * Feature 15: Flow Complexity Metrics (stack-based max nesting depth & processor count).
 */
export async function calculateComplexityMetrics(): Promise<void> {
  const cfg = getResolvedConfig();
  const excludeGlob = buildWorkspaceExcludeGlob(cfg.exclude);
  const xmlUris = await vscode.workspace.findFiles('**/src/main/mule/**/*.xml', excludeGlob);
  const metrics: FlowComplexityMetric[] = [];
  const rootPath = getWorkspaceRootForUri();

  for (const uri of xmlUris) {
    if (isExcludedFilePath(uri.fsPath, cfg.exclude)) {
      continue;
    }
    try {
      const content = fs.readFileSync(uri.fsPath, 'utf8');
      const rel = rootPath
        ? path.relative(rootPath, uri.fsPath).replace(/\\/g, '/')
        : path.basename(uri.fsPath);
      metrics.push(...computeFlowComplexityMetrics(content, rel));
    } catch {
      // ignore
    }
  }

  let report = `# MuleGuard Flow Complexity & Maintainability Metrics\n\n`;
  report += `| Flow Name | Kind | File | Processors | Max Nesting Depth | Maintainability Risk |\n`;
  report += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;
  for (const m of metrics) {
    const icon = m.rating === 'HIGH' ? '🔴 High Risk' : m.rating === 'MEDIUM' ? '🟡 Moderate' : '🟢 Clean';
    report += `| \`${m.flow}\` | ${m.kind} | \`${m.file}\` | ${m.processors} | ${m.maxNestingDepth} | ${icon} |\n`;
  }

  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: report,
  });
  await vscode.window.showTextDocument(doc);
}
