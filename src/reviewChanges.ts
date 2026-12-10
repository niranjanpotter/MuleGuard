import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { detectMuleAppRoot } from './codeReviewEngine';
import { getResolvedConfig, isExcludedFilePath } from './config';
import {
  extractMuleImports,
  inspectAppDependencies,
  parsePomXml,
  PomParseResult,
} from './dependencyResolver';
import { analyzeDocument, extractFlows, maskXmlComments } from './diagnostics';
import { redactSecretText } from './types';
import {
  AppIndex,
  buildIndexForRoots,
  evaluateFlowMUnitCoverage,
  getAppIndexForUri,
  indexXmlTextIntoApp,
} from './workspaceIndex';

export type ReviewComparisonMode = 'working-tree' | 'staged' | 'branch' | 'no-git';
export type ChangeFindingStatus = 'new' | 'pre-existing' | 'resolved' | 'not-comparable';

export interface ChangedFileEntry {
  status: 'A' | 'M' | 'D' | 'R';
  path: string;
  oldPath?: string;
}

export interface ComparableDiagnostic {
  ruleId: string;
  severity: 'error' | 'warning' | 'info';
  file: string;
  line: number;
  message: string;
  fingerprint: string;
}

export interface ClassifiedReviewFinding extends ComparableDiagnostic {
  changeStatus: ChangeFindingStatus;
  affectedFlows: string[];
  testGap?: string;
}

export interface ImpactedEntryPoint {
  entryFlow: string;
  kind: 'flow' | 'sub-flow';
  file: string;
  line: number;
  chain: string[];
  munitStatus: string;
  munitCovered: boolean;
}

export interface DependencyVersionDelta {
  artifact: string;
  baseVersion?: string;
  targetVersion?: string;
  change: 'added' | 'removed' | 'updated';
}

export interface ReviewChangesReport {
  appRoot: string;
  mode: ReviewComparisonMode;
  baseRefLabel: string;
  targetLabel: string;
  includesUnsavedBuffers: boolean;
  timestamp: string;
  changedFiles: ChangedFileEntry[];
  changedFlows: string[];
  changedDwlFiles: string[];
  dependencyChanges: DependencyVersionDelta[];
  impactedEntryPoints: ImpactedEntryPoint[];
  unresolvedDynamicEdges: string[];
  classifiedFindings: ClassifiedReviewFinding[];
  baseAnalysisErrors: string[];
  exclusionsApplied: string[];
  markdown: string;
  sarifJson: string;
}

function makeVirtualTextDocument(filePath: string, content: string): vscode.TextDocument {
  const lines = content.split(/\r?\n/);
  const lineStarts: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) {
      lineStarts.push(i + 1);
    }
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
    const ln = Math.max(0, Math.min(pos.line, lineStarts.length - 1));
    return lineStarts[ln] + Math.max(0, pos.character);
  };

  return {
    uri: vscode.Uri.file(filePath),
    fileName: filePath,
    isUntitled: false,
    languageId: filePath.toLowerCase().endsWith('.dwl') ? 'dataweave' : 'xml',
    version: 1,
    isDirty: false,
    isClosed: false,
    eol: vscode.EndOfLine.LF,
    encoding: 'utf8',
    lineCount: lines.length,
    lineAt: ((lineOrPos: number | vscode.Position) => {
      const idx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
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

function execGit(cwd: string, args: string[]): { ok: boolean; stdout: string; error?: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch (err) {
    return {
      ok: false,
      stdout: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function isGitRepository(dir: string): boolean {
  return execGit(dir, ['rev-parse', '--is-inside-work-tree']).ok;
}

function getGitRepoRoot(dir: string): string | undefined {
  const res = execGit(dir, ['rev-parse', '--show-toplevel']);
  return res.ok ? path.resolve(res.stdout.trim()) : undefined;
}

function sevToString(sev?: vscode.DiagnosticSeverity): 'error' | 'warning' | 'info' {
  if (sev === vscode.DiagnosticSeverity.Error) return 'error';
  if (sev === vscode.DiagnosticSeverity.Information || sev === vscode.DiagnosticSeverity.Hint) return 'info';
  return 'warning';
}

function fingerprintDiagnostic(
  relFile: string,
  ruleId: string,
  lineText: string,
  msg: string
): string {
  const normalizedLine = lineText.trim();
  const normMsg = msg.replace(/\d+/g, '#');
  return crypto
    .createHash('sha1')
    .update(`${relFile}::${ruleId}::${normalizedLine}::${normMsg}`)
    .digest('hex')
    .slice(0, 16);
}

function collectDiagnosticsForText(
  absPath: string,
  relFile: string,
  text: string,
  appIndex?: AppIndex
): ComparableDiagnostic[] {
  const doc = makeVirtualTextDocument(absPath, text);
  const singleIndex = appIndex
    ? {
        apps: new Map([[path.resolve(appIndex.appRoot).toLowerCase(), appIndex]]),
        flows: new Map(),
        globalErrorHandlers: new Set<string>(),
        builtAt: Date.now(),
      }
    : undefined;

  const diags = analyzeDocument(doc, singleIndex);
  const lines = text.split(/\r?\n/);

  return diags.map((d) => {
    const lineIdx = Math.min(d.range.start.line, Math.max(0, lines.length - 1));
    const lineText = lines[lineIdx] ?? '';
    const ruleId = String(d.code ?? 'MG');
    const cleanMsg = redactSecretText(d.message);
    return {
      ruleId,
      severity: sevToString(d.severity),
      file: relFile,
      line: lineIdx + 1,
      message: cleanMsg,
      fingerprint: fingerprintDiagnostic(relFile, ruleId, lineText, cleanMsg),
    };
  });
}

function diffDependencies(basePom?: PomParseResult, targetPom?: PomParseResult): DependencyVersionDelta[] {
  const out: DependencyVersionDelta[] = [];
  const baseMap = new Map<string, string>();
  const targetMap = new Map<string, string>();
  for (const d of basePom?.dependencies ?? []) {
    baseMap.set(`${d.groupId}:${d.artifactId}`, d.version || '?');
  }
  for (const d of targetPom?.dependencies ?? []) {
    targetMap.set(`${d.groupId}:${d.artifactId}`, d.version || '?');
  }
  for (const [k, bv] of baseMap.entries()) {
    if (!targetMap.has(k)) {
      out.push({ artifact: k, baseVersion: bv, change: 'removed' });
    } else if (targetMap.get(k) !== bv) {
      out.push({ artifact: k, baseVersion: bv, targetVersion: targetMap.get(k), change: 'updated' });
    }
  }
  for (const [k, tv] of targetMap.entries()) {
    if (!baseMap.has(k)) {
      out.push({ artifact: k, targetVersion: tv, change: 'added' });
    }
  }
  return out;
}

function traceEntryPointsForFlows(
  seedFlows: string[],
  appIndex: AppIndex
): ImpactedEntryPoint[] {
  const results = new Map<string, ImpactedEntryPoint>();

  for (const startFlow of seedFlows) {
    const queue: Array<{ flow: string; chain: string[] }> = [{ flow: startFlow, chain: [startFlow] }];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const { flow, chain } = queue.shift()!;
      if (visited.has(flow)) continue;
      visited.add(flow);

      const infos = appIndex.flows.get(flow) ?? [];
      for (const info of infos) {
        if (info.hasEventSource || info.isApikitRoute || info.isApikitMain) {
          if (!results.has(info.name)) {
            const munitEv = evaluateFlowMUnitCoverage(info.name, appIndex);
            results.set(info.name, {
              entryFlow: info.name,
              kind: info.kind,
              file: path.relative(appIndex.appRoot, info.uri.fsPath).replace(/\\/g, '/'),
              line: info.line,
              chain: [...chain].reverse(),
              munitStatus: munitEv.status,
              munitCovered: munitEv.covered,
            });
          }
        }
      }

      const callers = appIndex.callers.get(flow);
      if (callers) {
        for (const caller of callers) {
          if (!visited.has(caller)) {
            queue.push({ flow: caller, chain: [...chain, caller] });
          }
        }
      }
    }
  }

  return Array.from(results.values());
}

/**
 * Generates a SARIF 2.1.0 JSON report from classified review findings.
 */
export function buildReviewSarifJson(report: ReviewChangesReport): string {
  const sarif = {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'MuleGuard Review Changes',
            version: '1.1.2',
            informationUri: 'https://github.com/niranjanpotter/MuleGuard',
          },
        },
        results: report.classifiedFindings
          .filter((f) => f.changeStatus === 'new' || f.changeStatus === 'not-comparable')
          .map((f) => ({
            ruleId: f.ruleId,
            level: f.severity === 'error' ? 'error' : f.severity === 'info' ? 'note' : 'warning',
            message: {
              text: `[${f.changeStatus.toUpperCase()}] ${redactSecretText(f.message)}`,
            },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: f.file },
                  region: { startLine: Math.max(1, f.line) },
                },
              },
            ],
            properties: {
              changeStatus: f.changeStatus,
              fingerprint: f.fingerprint,
              affectedFlows: f.affectedFlows,
            },
          })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}

/**
 * Builds an isolated AppIndex strictly from a Git revision (`resolvedBaseRef`) or the staged index (`:`),
 * so base and target evaluations never contaminate each other (V120-05).
 */
function buildAppIndexFromGitSnapshot(
  absRoot: string,
  gitRoot: string,
  refSpec: string, // e.g. 'HEAD', '<sha>', or ':' for staged index
  configuredMavenRepo?: string
): { appIndex: AppIndex; errors: string[] } {
  const errors: string[] = [];
  const appIndex: AppIndex = {
    appRoot: absRoot,
    flows: new Map(),
    globalErrorHandlers: new Map(),
    munitEvidence: {
      suiteCount: 0,
      directExecutionTargets: new Set(),
      mockedOnlyTargets: new Set(),
      httpRequests: [],
      measuredCoveredFlows: new Set(),
    },
    callers: new Map(),
    imports: [],
    scanErrors: [],
    builtAt: Date.now(),
  };

  const listArgs =
    refSpec === ':'
      ? ['ls-files', '--cached', '--', absRoot]
      : ['ls-tree', '-r', '--name-only', refSpec, '--', absRoot];
  const listRes = execGit(gitRoot, listArgs);
  if (!listRes.ok) {
    errors.push(`Failed listing files at snapshot '${refSpec}': ${listRes.error ?? 'unknown'}`);
    return { appIndex, errors };
  }

  const gitFiles = listRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const gitRel of gitFiles) {
    const absFile = path.resolve(gitRoot, gitRel);
    const relFromApp = path.relative(absRoot, absFile).replace(/\\/g, '/');
    const lowerRel = relFromApp.toLowerCase();

    if (!lowerRel.endsWith('.xml')) continue;
    const showArg = refSpec === ':' ? `:${gitRel}` : `${refSpec}:${gitRel}`;
    const showRes = execGit(gitRoot, ['show', showArg]);
    if (!showRes.ok) {
      errors.push(`Could not read '${relFromApp}' at snapshot '${refSpec}'.`);
      continue;
    }

    if (lowerRel.startsWith('src/main/mule/')) {
      indexXmlTextIntoApp(showRes.stdout, vscode.Uri.file(absFile), appIndex);
    } else if (lowerRel.startsWith('src/test/munit/')) {
      appIndex.munitEvidence.suiteCount++;
      const masked = maskXmlComments(showRes.stdout);
      for (const execBlock of masked.matchAll(/<munit:execution\b[^>]*>([\s\S]*?)<\/munit:execution\s*>/gi)) {
        for (const fm of execBlock[1].matchAll(/<flow-ref\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["']/gi)) {
          const target = fm[1].trim();
          if (target && !target.startsWith('#[')) {
            appIndex.munitEvidence.directExecutionTargets.add(target);
          }
        }
      }
    }
  }

  // Inspect pom.xml dependencies from the exact snapshot
  const pomGitRel = path.relative(gitRoot, path.join(absRoot, 'pom.xml')).replace(/\\/g, '/');
  const pomShow = execGit(gitRoot, ['show', refSpec === ':' ? `:${pomGitRel}` : `${refSpec}:${pomGitRel}`]);
  if (pomShow.ok) {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mg-snap-pom-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'pom.xml'), pomShow.stdout, 'utf8');
      appIndex.dependencies = inspectAppDependencies(tmpDir, appIndex.imports, configuredMavenRepo);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return { appIndex, errors };
}

/**
 * Core deterministic "Review my changes" workflow (Section 5.3).
 * Compares independent base vs target snapshots, expands scope to impacted unchanged callers,
 * performs strict 1-to-1 finding classification, and never marks findings resolved if base-side analysis failed.
 */
export async function runReviewChanges(options: {
  appRoot: string;
  mode: ReviewComparisonMode;
  baseRef?: string;
  unsavedOverrides?: Map<string, string>; // absPath -> unsaved content
}): Promise<ReviewChangesReport> {
  const { appRoot, mode, unsavedOverrides } = options;
  const cfg = getResolvedConfig(vscode.Uri.file(appRoot));
  const absRoot = path.resolve(appRoot);
  const wsIndex = await buildIndexForRoots([absRoot]);
  let targetAppIndex: AppIndex = getAppIndexForUri(wsIndex, absRoot)!;
  let baseAppIndex: AppIndex | undefined;

  const baseErrors: string[] = [...targetAppIndex.scanErrors];
  const changedFiles: ChangedFileEntry[] = [];
  let baseRefLabel = 'None (Project Snapshot)';
  let targetLabel = 'Working Tree + Open Buffers';

  const gitRoot = mode === 'no-git' ? undefined : getGitRepoRoot(absRoot);
  let resolvedBaseRef = options.baseRef || 'HEAD';

  if (mode !== 'no-git' && gitRoot) {
    if (mode === 'branch') {
      const targetBranch = options.baseRef || 'main';
      const mb = execGit(gitRoot, ['merge-base', targetBranch, 'HEAD']);
      if (mb.ok && mb.stdout.trim()) {
        resolvedBaseRef = mb.stdout.trim();
        baseRefLabel = `merge-base(${targetBranch}, HEAD) [${resolvedBaseRef.slice(0, 7)}]`;
      } else {
        baseErrors.push(`Could not compute merge-base with '${targetBranch}': ${mb.error ?? 'unknown error'}`);
        resolvedBaseRef = targetBranch;
        baseRefLabel = targetBranch;
      }
    } else if (mode === 'staged') {
      baseRefLabel = 'HEAD';
      targetLabel = 'Staged Index (--cached)';
    } else {
      baseRefLabel = 'HEAD';
    }

    // V120-05: Build independent base snapshot index and (for staged mode) independent staged target index!
    const baseSnap = buildAppIndexFromGitSnapshot(absRoot, gitRoot, resolvedBaseRef, cfg.mavenRepository);
    baseAppIndex = baseSnap.appIndex;
    baseErrors.push(...baseSnap.errors);

    if (mode === 'staged') {
      const stagedSnap = buildAppIndexFromGitSnapshot(absRoot, gitRoot, ':', cfg.mavenRepository);
      targetAppIndex = stagedSnap.appIndex;
      baseErrors.push(...stagedSnap.errors);
    }

    const diffArgs =
      mode === 'staged'
        ? ['diff', '--cached', '--name-status', '-M25%', '--', absRoot]
        : mode === 'branch'
        ? ['diff', '--name-status', '-M25%', resolvedBaseRef, '--', absRoot]
        : ['diff', '--name-status', '-M25%', 'HEAD', '--', absRoot];

    const diffRes = execGit(gitRoot, diffArgs);
    if (!diffRes.ok) {
      baseErrors.push(`git diff failed: ${diffRes.error}`);
    } else {
      for (const line of diffRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split('\t');
        const code = parts[0];
        if (code.startsWith('R') && parts.length >= 3) {
          changedFiles.push({
            status: 'R',
            oldPath: path.relative(absRoot, path.resolve(gitRoot, parts[1])).replace(/\\/g, '/'),
            path: path.relative(absRoot, path.resolve(gitRoot, parts[2])).replace(/\\/g, '/'),
          });
        } else if (parts.length >= 2) {
          const st = (code[0] as 'A' | 'M' | 'D') || 'M';
          changedFiles.push({
            status: st,
            path: path.relative(absRoot, path.resolve(gitRoot, parts[1])).replace(/\\/g, '/'),
          });
        }
      }
    }

    // Also include untracked changed files in working-tree mode
    if (mode === 'working-tree') {
      const untracked = execGit(gitRoot, ['ls-files', '--others', '--exclude-standard', '--', absRoot]);
      if (untracked.ok) {
        for (const uLine of untracked.stdout.split(/\r?\n/)) {
          const relGit = uLine.trim();
          if (!relGit) continue;
          const relApp = path.relative(absRoot, path.resolve(gitRoot, relGit)).replace(/\\/g, '/');
          if (!changedFiles.some((c) => c.path === relApp)) {
            changedFiles.push({ status: 'A', path: relApp });
          }
        }
      }
    }
  } else {
    // Non-Git fallback: inventory existing main mule & dwl files clearly labeled
    baseRefLabel = 'No Git Repository (Baseline Unavailable)';
    targetLabel = 'Current Project Files';
  }

  // Merge open unsaved buffers inside absRoot into changedFiles ONLY when not in staged mode
  const openDocs = mode === 'staged' ? [] : (vscode.workspace.textDocuments ?? []);
  let includesUnsavedBuffers = false;
  const openBufferMap = new Map<string, string>();

  if (unsavedOverrides && mode !== 'staged') {
    for (const [absP, txt] of unsavedOverrides.entries()) {
      const normAbs = path.resolve(absP);
      if (normAbs.toLowerCase().startsWith(absRoot.toLowerCase())) {
        includesUnsavedBuffers = true;
        openBufferMap.set(normAbs.toLowerCase(), txt);
        const relApp = path.relative(absRoot, normAbs).replace(/\\/g, '/');
        if (!changedFiles.some((c) => c.path === relApp)) {
          changedFiles.push({ status: 'M', path: relApp });
        }
      }
    }
  }

  for (const doc of openDocs) {
    if (doc.isDirty) {
      const normAbs = path.resolve(doc.uri.fsPath);
      if (normAbs.toLowerCase().startsWith(absRoot.toLowerCase())) {
        includesUnsavedBuffers = true;
        openBufferMap.set(normAbs.toLowerCase(), doc.getText());
        const relApp = path.relative(absRoot, normAbs).replace(/\\/g, '/');
        if (!changedFiles.some((c) => c.path === relApp)) {
          changedFiles.push({ status: 'M', path: relApp });
        }
      }
    }
  }

  const classifiedFindings: ClassifiedReviewFinding[] = [];
  const changedFlowsSet = new Set<string>();
  const changedDwlFiles: string[] = [];
  const unresolvedDynamicEdges: string[] = [];
  let dependencyChanges: DependencyVersionDelta[] = [];

  // V120-06: Identify deleted/modified flows & global handlers from base vs target snapshots,
  // and expand review scope to include unchanged caller files that reference them!
  const filesToInspect: ChangedFileEntry[] = [...changedFiles];
  const inspectedRelPaths = new Set(changedFiles.map((c) => c.path.toLowerCase()));

  if (baseAppIndex) {
    const deletedOrRemovedSymbols = new Set<string>();
    for (const [flowName, baseInfos] of baseAppIndex.flows.entries()) {
      const targetInfos = targetAppIndex.flows.get(flowName);
      if (!targetInfos || targetInfos.length === 0) {
        changedFlowsSet.add(flowName);
        deletedOrRemovedSymbols.add(flowName);
      } else {
        // Also collect flows whose defining file was modified/renamed
        for (const bi of baseInfos) {
          const rel = path.relative(absRoot, bi.uri.fsPath).replace(/\\/g, '/').toLowerCase();
          if (inspectedRelPaths.has(rel)) {
            changedFlowsSet.add(flowName);
          }
        }
      }
    }

    // Expand review scope to unchanged caller files referencing any changed or deleted flow/sub-flow
    const candidateCallers = new Set<string>();
    for (const sym of changedFlowsSet) {
      for (const c of baseAppIndex.callers.get(sym) ?? []) candidateCallers.add(c);
      for (const c of targetAppIndex.callers.get(sym) ?? []) candidateCallers.add(c);
    }
    for (const callerFlow of candidateCallers) {
      const callerInfos = targetAppIndex.flows.get(callerFlow) ?? baseAppIndex.flows.get(callerFlow) ?? [];
      for (const ci of callerInfos) {
        const rel = path.relative(absRoot, ci.uri.fsPath).replace(/\\/g, '/');
        if (!inspectedRelPaths.has(rel.toLowerCase())) {
          inspectedRelPaths.add(rel.toLowerCase());
          filesToInspect.push({ status: 'M', path: rel });
        }
      }
    }

    // Also detect deleted global error-handlers and include any unchanged flow file referencing them
    for (const ehName of baseAppIndex.globalErrorHandlers.keys()) {
      if (!targetAppIndex.globalErrorHandlers.has(ehName)) {
        for (const flowList of targetAppIndex.flows.values()) {
          for (const fl of flowList) {
            if (fl.errorHandlerRef === ehName) {
              const rel = path.relative(absRoot, fl.uri.fsPath).replace(/\\/g, '/');
              if (!inspectedRelPaths.has(rel.toLowerCase())) {
                inspectedRelPaths.add(rel.toLowerCase());
                filesToInspect.push({ status: 'M', path: rel });
              }
            }
          }
        }
      }
    }
    void deletedOrRemovedSymbols;
  }

  for (const entry of filesToInspect) {
    const absTarget = path.resolve(absRoot, entry.path);
    if (isExcludedFilePath(absTarget, cfg.exclude, absRoot)) {
      continue;
    }

    const lower = entry.path.toLowerCase();
    if (lower.endsWith('.dwl')) {
      changedDwlFiles.push(entry.path);
    }

    // Track which XML flows reference changed DWL scripts dynamically or statically
    if (lower.endsWith('.dwl')) {
      const dwlBase = path.basename(entry.path);
      for (const [flowName, infos] of targetAppIndex.flows.entries()) {
        for (const info of infos) {
          try {
            const rawXml =
              openBufferMap.get(path.resolve(info.uri.fsPath).toLowerCase()) ??
              fs.readFileSync(info.uri.fsPath, 'utf8');
            if (rawXml.includes(dwlBase)) {
              changedFlowsSet.add(flowName);
            }
            // Detect dynamic DWL resource expressions
            const dynRes = rawXml.match(/resource\s*=\s*["']([^"']*#\[[^"']+)["']/gi);
            if (dynRes) {
              for (const dr of dynRes) {
                unresolvedDynamicEdges.push(`${path.basename(info.uri.fsPath)}: ${dr}`);
              }
            }
          } catch {
            // ignore
          }
        }
      }
    }

    if (lower === 'pom.xml') {
      if (gitRoot && entry.status !== 'A') {
        const gitRelOld = path.relative(gitRoot, path.resolve(absRoot, entry.oldPath ?? entry.path)).replace(/\\/g, '/');
        const basePomRes = execGit(gitRoot, ['show', `${resolvedBaseRef}:${gitRelOld}`]);
        if (basePomRes.ok) {
          const tmpPom = path.join(absRoot, '.git-base-pom-tmp');
          // Parse directly from string via parsePomXml temp or helper: use temp buffer via fs.mkdtempSync
          const osTmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mg-pom-'));
          const tmpFile = path.join(osTmp, 'pom.xml');
          fs.writeFileSync(tmpFile, basePomRes.stdout, 'utf8');
          const basePomParsed = parsePomXml(tmpFile);
          fs.rmSync(osTmp, { recursive: true, force: true });
          const targetPomParsed = fs.existsSync(absTarget) ? parsePomXml(absTarget) : undefined;
          dependencyChanges = diffDependencies(basePomParsed, targetPomParsed);
          void tmpPom;
        } else {
          baseErrors.push(`Could not read base pom.xml at ${resolvedBaseRef}: ${basePomRes.error ?? ''}`);
        }
      }
    }

    if (!lower.endsWith('.xml') && !lower.endsWith('.dwl')) {
      continue;
    }

    // Read base text if available
    let baseText: string | undefined;
    let baseReadFailed = false;
    if (entry.status !== 'A' && gitRoot && mode !== 'no-git') {
      const oldRelFromRoot = entry.oldPath ?? entry.path;
      const gitRel = path.relative(gitRoot, path.resolve(absRoot, oldRelFromRoot)).replace(/\\/g, '/');
      const baseRes = execGit(gitRoot, ['show', `${resolvedBaseRef}:${gitRel}`]);
      if (baseRes.ok) {
        baseText = baseRes.stdout;
      } else {
        baseReadFailed = true;
        baseErrors.push(`Base snapshot unavailable for '${entry.path}' at ${resolvedBaseRef}`);
      }
    }

    // Read target text (staged vs git index, working tree/unsaved buffer)
    let targetText: string | undefined;
    if (entry.status !== 'D') {
      if (mode === 'staged' && gitRoot) {
        const gitRel = path.relative(gitRoot, absTarget).replace(/\\/g, '/');
        const stRes = execGit(gitRoot, ['show', `:${gitRel}`]);
        if (stRes.ok) targetText = stRes.stdout;
      } else if (openBufferMap.has(absTarget.toLowerCase())) {
        targetText = openBufferMap.get(absTarget.toLowerCase());
      } else if (fs.existsSync(absTarget)) {
        targetText = fs.readFileSync(absTarget, 'utf8');
      }
    }

    if (lower.endsWith('.xml')) {
      if (targetText) {
        const flowsInFile = extractFlows(maskXmlComments(targetText));
        for (const fl of flowsInFile) {
          if (fl.name) changedFlowsSet.add(fl.name);
        }
      }
      if (baseText && entry.status === 'D') {
        const baseFlowsInFile = extractFlows(maskXmlComments(baseText));
        for (const fl of baseFlowsInFile) {
          if (fl.name) changedFlowsSet.add(fl.name);
        }
      }
      void extractMuleImports;
    }

    const baseDiags =
      baseText !== undefined
        ? collectDiagnosticsForText(
            path.resolve(absRoot, entry.oldPath ?? entry.path),
            entry.oldPath ?? entry.path,
            baseText,
            baseAppIndex ?? targetAppIndex
          )
        : [];
    const targetDiags =
      targetText !== undefined
        ? collectDiagnosticsForText(absTarget, entry.path, targetText, targetAppIndex)
        : [];

    // V120-04: Strict 1-to-1 consumed occurrence matching so newly added duplicate findings
    // with the same ruleId/message are NEVER falsely collapsed into 'pre-existing'.
    const basePool = baseDiags.map((b, idx) => ({
      idx,
      diag: b,
      consumed: false,
      renameAdjustedFp: entry.oldPath
        ? fingerprintDiagnostic(
            entry.path,
            b.ruleId,
            (baseText?.split(/\r?\n/)[Math.max(0, b.line - 1)] ?? ''),
            b.message
          )
        : b.fingerprint,
    }));

    const targetStatuses: ChangeFindingStatus[] = new Array(targetDiags.length).fill('new');

    if (mode === 'no-git' || baseReadFailed) {
      targetStatuses.fill('not-comparable');
    } else {
      // Pass 1: Exact fingerprint match (1-to-1)
      for (let ti = 0; ti < targetDiags.length; ti++) {
        const td = targetDiags[ti];
        const matchItem = basePool.find(
          (bp) => !bp.consumed && (bp.diag.fingerprint === td.fingerprint || bp.renameAdjustedFp === td.fingerprint)
        );
        if (matchItem) {
          matchItem.consumed = true;
          targetStatuses[ti] = 'pre-existing';
        }
      }

      // Pass 2: Consumed 1-to-1 fallback by ruleId + message ONLY for remaining unconsumed base findings
      for (let ti = 0; ti < targetDiags.length; ti++) {
        if (targetStatuses[ti] === 'pre-existing') continue;
        const td = targetDiags[ti];
        const matchItem = basePool.find(
          (bp) => !bp.consumed && bp.diag.ruleId === td.ruleId && bp.diag.message === td.message
        );
        if (matchItem) {
          matchItem.consumed = true;
          targetStatuses[ti] = 'pre-existing';
        } else {
          targetStatuses[ti] = 'new';
        }
      }
    }

    for (let ti = 0; ti < targetDiags.length; ti++) {
      classifiedFindings.push({
        ...targetDiags[ti],
        changeStatus: targetStatuses[ti],
        affectedFlows: Array.from(changedFlowsSet),
      });
    }

    // Never mark base findings 'resolved' if base analysis failed or mode is no-git
    if (!baseReadFailed && mode !== 'no-git') {
      for (const bp of basePool) {
        if (!bp.consumed) {
          classifiedFindings.push({
            ...bp.diag,
            changeStatus: 'resolved',
            affectedFlows: [],
          });
        }
      }
    }
  }

  // If DWL changed or XML changed, also detect impacted entry points
  const impactedEntryPoints = traceEntryPointsForFlows(Array.from(changedFlowsSet), targetAppIndex);

  const newCount = classifiedFindings.filter((f) => f.changeStatus === 'new').length;
  const resolvedCount = classifiedFindings.filter((f) => f.changeStatus === 'resolved').length;
  const preExistingCount = classifiedFindings.filter((f) => f.changeStatus === 'pre-existing').length;
  const notComparableCount = classifiedFindings.filter((f) => f.changeStatus === 'not-comparable').length;

  const mermaidLines = ['```mermaid', 'flowchart LR'];
  for (const ep of impactedEntryPoints.slice(0, 12)) {
    const id = ep.entryFlow.replace(/[^a-zA-Z0-9_]/g, '_');
    mermaidLines.push(
      `  ${id}["${ep.entryFlow} (${ep.munitCovered ? ep.munitStatus : 'UNTESTED'})"]`
    );
    if (ep.chain.length > 1) {
      const tailId = ep.chain[ep.chain.length - 1].replace(/[^a-zA-Z0-9_]/g, '_');
      if (tailId !== id) {
        mermaidLines.push(`  ${id} --> ${tailId}["${ep.chain[ep.chain.length - 1]} (changed)"]`);
      }
    }
  }
  mermaidLines.push('```');

  const markdown = [
    '# MuleGuard Code Review Report ("Review My Changes")',
    '',
    `- **Application:** \`${path.basename(absRoot)}\``,
    `- **Comparison Scope:** \`${baseRefLabel}\` ➔ \`${targetLabel}\``,
    `- **Unsaved Editor Buffers Included:** ${includesUnsavedBuffers ? 'Yes' : 'No'}`,
    `- **Generated:** ${new Date().toISOString()}`,
    '',
    '## Summary',
    '',
    `| Metric | Count |`,
    `| :--- | :--- |`,
    `| Changed Files Analyzed | ${changedFiles.length} |`,
    `| Changed / Impacted Flows | ${changedFlowsSet.size} |`,
    `| Impacted Entry Points | ${impactedEntryPoints.length} |`,
    `| **New Findings** | **${newCount}** |`,
    `| Pre-existing Findings | ${preExistingCount} |`,
    `| Resolved Findings | ${resolvedCount} |`,
    `| Not Comparable (Unavailable Base / Missing Git) | ${notComparableCount} |`,
    '',
    ...(baseErrors.length > 0
      ? ['## Comparison Warnings & Unresolved Evidence', ...baseErrors.map((e) => `- ⚠️ ${e}`), '']
      : []),
    ...(unresolvedDynamicEdges.length > 0
      ? ['## Unresolved Dynamic Edges', ...unresolvedDynamicEdges.map((u) => `- ❓ ${u}`), '']
      : []),
    '## Dependency Version Changes',
    dependencyChanges.length === 0
      ? '_No pom.xml dependency version changes detected._'
      : dependencyChanges
          .map(
            (d) =>
              `- \`${d.artifact}\`: ${d.change} (${d.baseVersion ?? 'none'} ➔ ${d.targetVersion ?? 'removed'})`
          )
          .join('\n'),
    '',
    '## Impacted Entry Points & Test Evidence',
    impactedEntryPoints.length === 0
      ? '_No upstream entry points resolved for changed files._'
      : [
          '| Entry Point | File:Line | Call Chain | MUnit Evidence |',
          '| :--- | :--- | :--- | :--- |',
          ...impactedEntryPoints.map(
            (ep) =>
              `| \`${ep.entryFlow}\` | \`${ep.file}:${ep.line}\` | ${ep.chain.map((c) => `\`${c}\``).join(' ➔ ')} | ${ep.munitCovered ? `✅ ${ep.munitStatus}` : `⚠️ ${ep.munitStatus}`} |`
          ),
        ].join('\n'),
    '',
    ...(impactedEntryPoints.length > 0 ? ['### Impact Diagram', ...mermaidLines, ''] : []),
    '## Findings Breakdown',
    classifiedFindings.length === 0
      ? '_No deterministic findings in changed files._'
      : [
          '| Status | Rule | Severity | File:Line | Message |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...classifiedFindings.map(
            (f) =>
              `| **${f.changeStatus.toUpperCase()}** | \`${f.ruleId}\` | ${f.severity} | \`${f.file}:${f.line}\` | ${f.message.replace(/\|/g, '\\|')} |`
          ),
        ].join('\n'),
    '',
    `## Exclusions Applied`,
    ...cfg.exclude.map((ex) => `- \`${ex}\``),
    '',
    '*Deterministic review generated by MuleGuard. AI observations (if any) are separated and marked advisory.*',
    '',
  ].join('\n');

  const partialReport: ReviewChangesReport = {
    appRoot: absRoot,
    mode,
    baseRefLabel,
    targetLabel,
    includesUnsavedBuffers,
    timestamp: new Date().toISOString(),
    changedFiles,
    changedFlows: Array.from(changedFlowsSet),
    changedDwlFiles,
    dependencyChanges,
    impactedEntryPoints,
    unresolvedDynamicEdges,
    classifiedFindings,
    baseAnalysisErrors: baseErrors,
    exclusionsApplied: cfg.exclude,
    markdown,
    sarifJson: '',
  };

  partialReport.sarifJson = buildReviewSarifJson(partialReport);
  return partialReport;
}

/**
 * Interactive Command: MuleGuard: Review My Changes (`muleguard.reviewChanges`)
 */
export async function executeReviewChangesCommand(defaultMode?: ReviewComparisonMode): Promise<void> {
  const root = await detectMuleAppRoot(true);
  if (!root) {
    void vscode.window.showErrorMessage('MuleGuard: Could not locate a MuleSoft application root.');
    return;
  }

  let mode: ReviewComparisonMode = defaultMode ?? 'working-tree';
  let baseRef: string | undefined;

  if (!defaultMode) {
    const inGit = isGitRepository(root);
    if (!inGit) {
      mode = 'no-git';
      void vscode.window.showInformationMessage(
        'MuleGuard: No Git repository found — running clearly labeled non-Git file review.'
      );
    } else {
      const picked = await vscode.window.showQuickPick(
        [
          {
            label: 'Working Tree vs HEAD',
            description: 'Reviews unstaged changes + open unsaved buffers against HEAD',
            mode: 'working-tree' as ReviewComparisonMode,
          },
          {
            label: 'Staged Changes vs HEAD',
            description: 'Reviews changes staged in the Git index',
            mode: 'staged' as ReviewComparisonMode,
          },
          {
            label: 'Branch Comparison (merge-base)',
            description: 'Compare current HEAD against a chosen base branch (e.g. main)',
            mode: 'branch' as ReviewComparisonMode,
          },
        ],
        { placeHolder: 'Select Git comparison scope for Review My Changes' }
      );
      if (!picked) return;
      mode = picked.mode;

      if (mode === 'branch') {
        baseRef = await vscode.window.showInputBox({
          prompt: 'Enter base branch or ref for merge-base comparison',
          value: 'main',
        });
        if (!baseRef) return;
      }
    }
  }

  const report = await runReviewChanges({ appRoot: root, mode, baseRef });
  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: report.markdown,
  });
  await vscode.window.showTextDocument(doc, { preview: false });

  const action = await vscode.window.showInformationMessage(
    `MuleGuard Review My Changes: ${report.changedFiles.length} changed file(s), ${report.impactedEntryPoints.length} impacted entry point(s), ${report.classifiedFindings.filter((f) => f.changeStatus === 'new').length} new finding(s).`,
    'Export Markdown + SARIF'
  );
  if (action === 'Export Markdown + SARIF') {
    const mdPath = path.join(root, 'code-review-changes.md');
    const sarifPath = path.join(root, 'muleguard-changes.sarif');
    fs.writeFileSync(mdPath, report.markdown, 'utf8');
    fs.writeFileSync(sarifPath, report.sarifJson, 'utf8');
    void vscode.window.showInformationMessage(
      `Exported ${path.basename(mdPath)} and ${path.basename(sarifPath)}.`
    );
  }
}
