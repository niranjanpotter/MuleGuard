import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getResolvedConfig, getWorkspaceRootForUri } from './config';

export interface BaselineEntry {
  file: string;
  rule: string;
  line: number;
  hash: string;
}

interface BaselineCacheItem {
  counts: Map<string, number>;
  error?: string;
  mtimeMs: number;
}

const BASELINE_FILENAME = '.muleguard-baseline.json';
const baselineCache = new Map<string, BaselineCacheItem>();
const warnedBaselines = new Set<string>();

export function invalidateBaselineCache(): void {
  baselineCache.clear();
  warnedBaselines.clear();
}

export function getBaselineErrors(): Array<{ rootPath: string; error: string }> {
  const out: Array<{ rootPath: string; error: string }> = [];
  for (const [rootPath, entry] of baselineCache.entries()) {
    if (entry.error) {
      out.push({ rootPath, error: entry.error });
    }
  }
  return out;
}

export function hashLineText(lineText: string): string {
  return crypto.createHash('sha1').update(lineText.trim()).digest('hex');
}

function makeKey(relFile: string, rule: string, hash: string): string {
  return `${relFile.replace(/\\/g, '/')}::${rule}::${hash}`;
}

/**
 * Loads `.muleguard-baseline.json` using occurrence-count bags so duplicate identical lines
 * are counted accurately rather than suppressed globally via a Set.
 */
export function loadBaselineCounts(rootPath: string): Map<string, number> {
  const baselinePath = path.join(rootPath, BASELINE_FILENAME);
  if (!fs.existsSync(baselinePath)) {
    const empty = new Map<string, number>();
    baselineCache.set(rootPath, { counts: empty, mtimeMs: 0 });
    return empty;
  }

  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(baselinePath).mtimeMs;
  } catch {
    mtimeMs = 0;
  }

  const cached = baselineCache.get(rootPath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return new Map(cached.counts);
  }

  const counts = new Map<string, number>();
  try {
    const raw = fs.readFileSync(baselinePath, 'utf8');
    const entries = JSON.parse(raw) as BaselineEntry[];
    if (!Array.isArray(entries)) {
      const err = `Invalid ${BASELINE_FILENAME} in ${rootPath}: expected a JSON array.`;
      baselineCache.set(rootPath, { counts, error: err, mtimeMs });
      return new Map(counts);
    }
    for (const entry of entries) {
      if (entry.file && entry.rule && entry.hash) {
        const key = makeKey(entry.file, entry.rule, entry.hash);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    baselineCache.set(rootPath, { counts, mtimeMs });
  } catch (err) {
    const msg = `Malformed ${BASELINE_FILENAME} in ${rootPath}: ${err instanceof Error ? err.message : String(err)}`;
    baselineCache.set(rootPath, { counts, error: msg, mtimeMs });
    if (!warnedBaselines.has(msg)) {
      warnedBaselines.add(msg);
      try {
        void vscode.window.showWarningMessage(`MuleGuard: ${msg}`);
      } catch {
        // Ignore in headless environment
      }
    }
  }

  return new Map(counts);
}

export function filterBaselinedDiagnostics(
  document: vscode.TextDocument,
  diagnostics: vscode.Diagnostic[]
): vscode.Diagnostic[] {
  const cfg = getResolvedConfig(document.uri);
  if (!cfg.baselineEnabled || diagnostics.length === 0) {
    return diagnostics;
  }

  const rootPath = getWorkspaceRootForUri(document.uri);
  if (!rootPath) {
    return diagnostics;
  }

  const remainingBudget = loadBaselineCounts(rootPath);
  if (remainingBudget.size === 0) {
    return diagnostics;
  }

  const relFile = path.relative(rootPath, document.fileName).replace(/\\/g, '/');
  return diagnostics.filter((diag) => {
    const rule = String(diag.code ?? '');
    const lineIdx = Math.min(diag.range.start.line, Math.max(0, document.lineCount - 1));
    const lineText = document.lineAt(lineIdx).text;
    const hash = hashLineText(lineText);
    const key = makeKey(relFile, rule, hash);
    const available = remainingBudget.get(key) ?? 0;
    if (available > 0) {
      remainingBudget.set(key, available - 1);
      return false; // suppressed by baseline
    }
    return true; // newly introduced duplicate or new finding
  });
}

export async function createBaseline(
  collection: vscode.DiagnosticCollection
): Promise<{ entriesCount: number; filePath: string | null }> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return { entriesCount: 0, filePath: null };
  }

  const entriesByRoot = new Map<string, BaselineEntry[]>();
  for (const folder of folders) {
    entriesByRoot.set(folder.uri.fsPath, []);
  }

  const docsToRead: Array<{ uri: vscode.Uri; diags: readonly vscode.Diagnostic[] }> = [];
  collection.forEach((uri, diags) => {
    if (diags.length > 0) {
      docsToRead.push({ uri, diags });
    }
  });

  for (const { uri, diags } of docsToRead) {
    const rootPath = getWorkspaceRootForUri(uri);
    if (!rootPath) {
      continue;
    }
    const list = entriesByRoot.get(rootPath) ?? [];
    entriesByRoot.set(rootPath, list);

    let lines: string[] = [];
    try {
      const openDoc = vscode.workspace.textDocuments?.find(
        (d) => d.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase()
      );
      const content = openDoc ? openDoc.getText() : fs.readFileSync(uri.fsPath, 'utf8');
      lines = content.split(/\r?\n/);
    } catch {
      continue;
    }

    const relFile = path.relative(rootPath, uri.fsPath).replace(/\\/g, '/');
    for (const diag of diags) {
      const lineIdx = Math.min(diag.range.start.line, Math.max(0, lines.length - 1));
      const lineText = lines[lineIdx] ?? '';
      list.push({
        file: relFile,
        rule: String(diag.code ?? ''),
        line: diag.range.start.line + 1,
        hash: hashLineText(lineText),
      });
    }
  }

  let totalEntries = 0;
  let lastPath: string | null = null;
  for (const [rootPath, entries] of entriesByRoot.entries()) {
    entries.sort((a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule)
    );
    const baselinePath = path.join(rootPath, BASELINE_FILENAME);
    fs.writeFileSync(baselinePath, JSON.stringify(entries, null, 2), 'utf8');
    totalEntries += entries.length;
    lastPath = baselinePath;
  }

  invalidateBaselineCache();
  return { entriesCount: totalEntries, filePath: lastPath };
}
