import './mcpVscodeShim';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import * as vscode from 'vscode';
import { getResolvedConfig } from './config';
import { analyzeDocument } from './diagnostics';
import { runReviewChanges, ReviewComparisonMode } from './reviewChanges';
import { RULE_REGISTRY } from './ruleRegistry';
import { diffYamlKeySets } from './tooling';
import { redactSecretText } from './types';
import {
  buildIndexForRoots,
  discoverMuleAppRoots,
  getAppIndexForUri,
  resolveAppErrorHandlerRef,
  resolveAppFlowRef,
} from './workspaceIndex';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'list_projects',
    description: 'Read-only discovery of Mule application roots within allowed workspace boundaries.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'list_flows',
    description: 'Lists flows, sub-flows, and global error handlers inside an allowed Mule project root.',
    inputSchema: {
      type: 'object',
      properties: {
        projectRoot: { type: 'string', description: 'Absolute path to an allowed Mule project root.' },
      },
      required: ['projectRoot'],
    },
  },
  {
    name: 'resolve_symbol',
    description: 'Resolves a Mule flow or global error-handler reference with full 6-state provenance.',
    inputSchema: {
      type: 'object',
      properties: {
        projectRoot: { type: 'string' },
        kind: { type: 'string', enum: ['flow', 'error-handler'] },
        name: { type: 'string' },
      },
      required: ['projectRoot', 'kind', 'name'],
    },
  },
  {
    name: 'analyze_file',
    description: 'Runs deterministic MuleGuard rules on a single allowed Mule XML or DataWeave file and returns redacted findings.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        projectRoot: { type: 'string' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'get_finding_evidence',
    description: 'Returns rule metadata and a redacted source excerpt for a given finding line.',
    inputSchema: {
      type: 'object',
      properties: {
        ruleId: { type: 'string' },
        filePath: { type: 'string' },
        line: { type: 'number' },
      },
      required: ['ruleId'],
    },
  },
  {
    name: 'compare_environment_keys',
    description: 'Compares nested dotted key paths (never secret values) between two allowed YAML/YML config files.',
    inputSchema: {
      type: 'object',
      properties: {
        baseFilePath: { type: 'string' },
        targetFilePath: { type: 'string' },
      },
      required: ['baseFilePath', 'targetFilePath'],
    },
  },
  {
    name: 'get_change_impact',
    description: 'Runs deterministic Git change impact analysis for an allowed Mule project root.',
    inputSchema: {
      type: 'object',
      properties: {
        projectRoot: { type: 'string' },
        mode: { type: 'string', enum: ['working-tree', 'staged', 'branch', 'no-git'] },
        baseRef: { type: 'string' },
      },
      required: ['projectRoot'],
    },
  },
];

function makeVirtualDocument(filePath: string, content: string): vscode.TextDocument {
  const ext = path.extname(filePath).toLowerCase();
  const languageId = ext === '.dwl' ? 'dataweave' : ext === '.yaml' || ext === '.yml' ? 'yaml' : 'xml';
  const lines = content.split(/\r?\n/);
  const lineStarts: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const positionAt = (offset: number): vscode.Position => {
    const clamped = Math.max(0, Math.min(offset, content.length));
    let line = 0;
    for (let i = 0; i < lineStarts.length; i++) {
      if (lineStarts[i] <= clamped) line = i;
      else break;
    }
    return new vscode.Position(line, clamped - lineStarts[line]);
  };
  const offsetAt = (pos: vscode.Position): number => {
    const ln = Math.max(0, Math.min(pos.line, lines.length - 1));
    return lineStarts[ln] + Math.max(0, Math.min(pos.character, (lines[ln] ?? '').length));
  };
  return {
    uri: vscode.Uri.file(filePath),
    fileName: filePath,
    languageId,
    isUntitled: false,
    version: 1,
    isDirty: false,
    isClosed: false,
    eol: vscode.EndOfLine.LF,
    encoding: 'utf8',
    lineCount: lines.length,
    lineAt: ((lineOrPos: number | vscode.Position) => {
      const idx = Math.max(
        0,
        Math.min(typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line, lines.length - 1)
      );
      const text = lines[idx] ?? '';
      return {
        lineNumber: idx,
        text,
        range: new vscode.Range(idx, 0, idx, text.length),
        rangeIncludingLineBreak: new vscode.Range(idx, 0, idx + 1, 0),
        firstNonWhitespaceCharacterIndex: text.search(/\S|$/),
        isEmptyOrWhitespace: text.trim().length === 0,
      };
    }) as vscode.TextDocument['lineAt'],
    offsetAt,
    positionAt,
    getText: (range?: vscode.Range) =>
      range ? content.slice(offsetAt(range.start), offsetAt(range.end)) : content,
    getWordRangeAtPosition: () => undefined,
    validateRange: (r: vscode.Range) => r,
    validatePosition: (p: vscode.Position) => p,
    save: async () => false,
  } as unknown as vscode.TextDocument;
}

export class MuleGuardMcpHandler {
  private readonly allowedRoots: string[];
  private readonly canonicalRoots: string[];

  constructor(allowedRoots: string[]) {
    this.allowedRoots = allowedRoots.map((r) => path.resolve(r));
    this.canonicalRoots = this.allowedRoots.map((r) => this.safeCanonicalPath(r));
  }

  /**
   * Resolves symlinks and Windows directory junctions via `fs.realpathSync` so links
   * cannot escape allowed workspace roots. If the leaf does not yet exist, canonicalizes
   * the nearest existing ancestor and re-appends the remaining relative segments.
   */
  private safeCanonicalPath(candidatePath: string): string {
    const resolved = path.resolve(candidatePath);
    try {
      return fs.realpathSync(resolved);
    } catch {
      const trailing: string[] = [];
      let current = resolved;
      while (true) {
        const parent = path.dirname(current);
        if (parent === current) {
          return resolved;
        }
        trailing.unshift(path.basename(current));
        current = parent;
        try {
          const realParent = fs.realpathSync(current);
          return path.resolve(realParent, ...trailing);
        } catch {
          // continue walking up
        }
      }
    }
  }

  private isInsideRootList(targetPath: string, roots: string[]): boolean {
    const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    for (const root of roots) {
      const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
      const rel = path.relative(normRoot, normTarget);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        return true;
      }
    }
    return false;
  }

  public isPathAllowed(candidatePath: string): boolean {
    const lexical = path.resolve(candidatePath);
    if (!this.isInsideRootList(lexical, this.allowedRoots)) {
      return false;
    }
    const canonical = this.safeCanonicalPath(lexical);
    return this.isInsideRootList(canonical, this.canonicalRoots);
  }

  private assertAllowedPath(candidatePath: unknown, label: string): string {
    if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
      throw new Error(`Missing required path parameter '${label}'.`);
    }
    const resolved = path.resolve(candidatePath);
    if (!this.isPathAllowed(resolved)) {
      throw new Error(`Access denied: '${label}' is outside allowed workspace roots (including canonical symlink/junction checks).`);
    }
    return this.safeCanonicalPath(resolved);
  }

  private redactPayload<T>(value: T): T {
    if (typeof value === 'string') {
      return redactSecretText(value) as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactPayload(item)) as unknown as T;
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.redactPayload(v);
      }
      return out as T;
    }
    return value;
  }

  public async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (name === 'list_projects') {
      const discovered = await discoverMuleAppRoots().catch(() => [] as string[]);
      const roots = discovered.filter((r) => this.isPathAllowed(r));
      const projects = (roots.length > 0 ? roots : this.allowedRoots).filter((r) => fs.existsSync(r));
      return this.redactPayload({
        projects: projects.map((p) => ({
          name: path.basename(p),
          root: p,
          hasPom: fs.existsSync(path.join(p, 'pom.xml')),
          hasMuleSrc: fs.existsSync(path.join(p, 'src', 'main', 'mule')),
        })),
      });
    }

    if (name === 'list_flows') {
      const projectRoot = this.assertAllowedPath(args.projectRoot, 'projectRoot');
      const wsIndex = await buildIndexForRoots([projectRoot]);
      const appIndex = getAppIndexForUri(wsIndex, projectRoot);
      if (!appIndex) {
        throw new Error(`No Mule index built for ${projectRoot}`);
      }
      const flows: Array<{ name: string; kind: string; file: string; line: number; hasFlowLevelErrorHandler: boolean }> = [];
      for (const [, list] of appIndex.flows.entries()) {
        for (const f of list) {
          flows.push({
            name: f.name,
            kind: f.kind,
            file: path.relative(projectRoot, f.uri.fsPath).replace(/\\/g, '/'),
            line: f.line,
            hasFlowLevelErrorHandler: f.hasFlowLevelErrorHandler,
          });
        }
      }
      return this.redactPayload({
        projectRoot,
        flowCount: flows.length,
        globalErrorHandlers: Array.from(appIndex.globalErrorHandlers.keys()),
        flows,
      });
    }

    if (name === 'resolve_symbol') {
      const projectRoot = this.assertAllowedPath(args.projectRoot, 'projectRoot');
      const kind = String(args.kind ?? 'flow');
      const symName = String(args.name ?? '').trim();
      if (!symName) throw new Error('Missing required parameter `name`.');
      const wsIndex = await buildIndexForRoots([projectRoot]);
      const appIndex = getAppIndexForUri(wsIndex, projectRoot);
      if (!appIndex) throw new Error(`No Mule index built for ${projectRoot}`);
      const cfg = getResolvedConfig(vscode.Uri.file(projectRoot));
      const resolution =
        kind === 'error-handler'
          ? resolveAppErrorHandlerRef(appIndex, symName, cfg.externalSymbols)
          : resolveAppFlowRef(appIndex, symName, cfg.externalSymbols);
      return this.redactPayload(resolution);
    }

    if (name === 'analyze_file') {
      const filePath = this.assertAllowedPath(args.filePath, 'filePath');
      if (!fs.existsSync(filePath)) {
        throw new Error(`File not found: ${filePath}`);
      }
      const content = fs.readFileSync(filePath, 'utf8');
      const inferRoot =
        typeof args.projectRoot === 'string' && args.projectRoot.trim()
          ? this.assertAllowedPath(args.projectRoot, 'projectRoot')
          : this.allowedRoots.find((r) => {
              const rel = path.relative(r, filePath);
              return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
            }) ?? path.dirname(filePath);
      const wsIndex = await buildIndexForRoots([inferRoot]);
      const vDoc = makeVirtualDocument(filePath, content);
      const diags = analyzeDocument(vDoc, wsIndex);
      return this.redactPayload({
        filePath,
        findingCount: diags.length,
        findings: diags.map((d) => ({
          ruleId: String(d.code ?? 'MG'),
          severity:
            d.severity === vscode.DiagnosticSeverity.Error
              ? 'error'
              : d.severity === vscode.DiagnosticSeverity.Information
              ? 'info'
              : 'warning',
          line: d.range.start.line + 1,
          message: d.message,
        })),
      });
    }

    if (name === 'get_finding_evidence') {
      const ruleId = String(args.ruleId ?? '').trim();
      const ruleDef = RULE_REGISTRY.find((r) => r.id.toLowerCase() === ruleId.toLowerCase());
      let redactedExcerpt: string | undefined;
      if (typeof args.filePath === 'string' && args.filePath.trim()) {
        const filePath = this.assertAllowedPath(args.filePath, 'filePath');
        if (fs.existsSync(filePath)) {
          const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
          const ln = Math.max(1, Number(args.line ?? 1));
          const start = Math.max(0, ln - 3);
          const end = Math.min(lines.length, ln + 2);
          redactedExcerpt = redactSecretText(
            lines
              .slice(start, end)
              .map((txt, idx) => `${start + idx + 1}: ${txt}`)
              .join('\n')
          );
        }
      }
      return this.redactPayload({
        ruleId: ruleDef?.id ?? ruleId,
        rule: ruleDef ?? null,
        redactedExcerpt,
      });
    }

    if (name === 'compare_environment_keys') {
      const baseFilePath = this.assertAllowedPath(args.baseFilePath, 'baseFilePath');
      const targetFilePath = this.assertAllowedPath(args.targetFilePath, 'targetFilePath');
      const baseContent = fs.readFileSync(baseFilePath, 'utf8');
      const targetContent = fs.readFileSync(targetFilePath, 'utf8');
      const diff = diffYamlKeySets(
        path.basename(baseFilePath),
        baseContent,
        path.basename(targetFilePath),
        targetContent
      );
      return this.redactPayload(diff);
    }

    if (name === 'get_change_impact') {
      const projectRoot = this.assertAllowedPath(args.projectRoot, 'projectRoot');
      const rawMode = String(args.mode ?? 'working-tree');
      const mode: ReviewComparisonMode =
        rawMode === 'staged' || rawMode === 'branch' || rawMode === 'no-git'
          ? rawMode
          : 'working-tree';
      const report = await runReviewChanges({
        appRoot: projectRoot,
        mode,
        baseRef: typeof args.baseRef === 'string' ? args.baseRef : undefined,
      });
      return this.redactPayload({
        appRoot: report.appRoot,
        mode: report.mode,
        baseRefLabel: report.baseRefLabel,
        changedFiles: report.changedFiles,
        changedFlows: report.changedFlows,
        changedDwlFiles: report.changedDwlFiles,
        dependencyChanges: report.dependencyChanges,
        impactedEntryPoints: report.impactedEntryPoints,
        classifiedFindings: report.classifiedFindings,
        baseAnalysisErrors: report.baseAnalysisErrors,
      });
    }

    throw new Error(`Unknown or unsupported read-only tool: ${name}`);
  }

  public async handleJsonRpcMessage(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;

    // Notifications (no id) require no JSON-RPC response
    if (req.method === 'notifications/initialized' || id === undefined) {
      if (req.method === 'notifications/initialized') return null;
    }

    try {
      if (req.method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: 'muleguard-mcp-readonly',
              version: '1.1.1',
            },
          },
        };
      }

      if (req.method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (req.method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        };
      }

      if (req.method === 'tools/call') {
        const params = req.params ?? {};
        const toolName = String(params.name ?? '');
        const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
        const data = await this.callTool(toolName, toolArgs);
        const safeText = redactSecretText(JSON.stringify(data, null, 2));
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: safeText }],
            isError: false,
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
    } catch (err) {
      const msg = redactSecretText(err instanceof Error ? err.message : String(err));
      if (req.method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: msg }],
            isError: true,
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: msg },
      };
    }
  }
}

export function startStdioMcpServer(allowedRoots: string[]): void {
  const handler = new MuleGuardMcpHandler(allowedRoots);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const msg = JSON.parse(trimmed) as JsonRpcRequest;
        const resp = await handler.handleJsonRpcMessage(msg);
        if (resp) {
          process.stdout.write(`${JSON.stringify(resp)}\n`);
        }
      } catch (err) {
        const resp: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: redactSecretText(err instanceof Error ? err.message : 'Invalid JSON-RPC payload'),
          },
        };
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    })();
  });
}

if (require.main === module) {
  const roots = process.argv.slice(2);
  startStdioMcpServer(roots.length > 0 ? roots : [process.cwd()]);
}
