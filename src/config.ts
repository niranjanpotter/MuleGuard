import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

export type RuleSeveritySetting = 'off' | 'info' | 'warning' | 'error';

export interface RuleOverride {
  severity?: RuleSeveritySetting;
  [key: string]: unknown;
}

export interface ExternalSymbolContract {
  kind: 'flow' | 'sub-flow' | 'error-handler';
  name: string;
  artifact?: string;
  reason?: string;
}

export interface RuleExceptionEntry {
  ruleId: string;
  owner: string;
  reason: string;
  scope?: string; // relative path or flow name
  expires?: string; // YYYY-MM-DD
}

export interface MuleGuardJsonConfig {
  rules?: Record<string, RuleSeveritySetting | RuleOverride>;
  exclude?: string[];
  secretProviders?: string[];
  namingIgnorePatterns?: string[];
  acceptedLoggingFlows?: string[];
  referenceEnvironment?: string;
  mavenRepository?: string;
  munitCoverageReport?: string;
  externalSymbols?: ExternalSymbolContract[];
  exceptions?: RuleExceptionEntry[];
  rulePacks?: string[];
  attributionLink?: boolean;
}

export interface ResolvedMuleGuardConfig {
  rootPath?: string;
  enable: boolean;
  exclude: string[];
  secretProviders: string[];
  namingIgnorePatterns: string[];
  acceptedLoggingFlows: string[];
  nullSafetyMinDepth: number;
  nullSafetyMaxPerFile: number;
  environments: string[];
  referenceEnvironment: string;
  lintFixtures: boolean;
  baselineEnabled: boolean;
  mavenRepository: string;
  munitCoverageReport: string;
  externalSymbols: ExternalSymbolContract[];
  exceptions: RuleExceptionEntry[];
  attributionLink: boolean;
  configError?: string;
  rules: Record<string, RuleOverride>;
}

export const DEFAULT_EXCLUDES = [
  '**/src/test/**',
  '**/target/**',
  '**/.mule/**',
  '**/.tooling-project/**',
  '**/node_modules/**',
  '**/out/**',
  '**/dist/**',
  '**/.git/**',
];

export const DEFAULT_SECRET_PROVIDERS = ['secure::', 'aws-secrets::', 'aws-s3::'];
export const DEFAULT_NAMING_IGNORE_PATTERNS = [
  '^(get|post|put|patch|delete|head|options):\\\\',
  '-main$',
];
// No broad wildcards or company-specific names in public defaults.
export const DEFAULT_ACCEPTED_LOGGING_FLOWS: string[] = [];
export const DEFAULT_ENVIRONMENTS = [
  'dev',
  'development',
  'test',
  'qa',
  'sit',
  'uat',
  'sandbox',
  'stage',
  'staging',
  'prod',
  'production',
  'local',
];

interface CachedJsonEntry {
  config: MuleGuardJsonConfig | null;
  error?: string;
  mtimeMs: number;
}

const jsonConfigCache = new Map<string, CachedJsonEntry>();
const notifiedErrors = new Set<string>();

export function invalidateConfigCache(): void {
  jsonConfigCache.clear();
  notifiedErrors.clear();
}

export function getConfigErrors(): Array<{ rootPath: string; error: string }> {
  const out: Array<{ rootPath: string; error: string }> = [];
  for (const [rootPath, entry] of jsonConfigCache.entries()) {
    if (entry.error) {
      out.push({ rootPath, error: entry.error });
    }
  }
  return out;
}

function mergeRulePack(base: MuleGuardJsonConfig, pack: MuleGuardJsonConfig): MuleGuardJsonConfig {
  return {
    ...pack,
    ...base,
    rules: { ...(pack.rules ?? {}), ...(base.rules ?? {}) },
    secretProviders: base.secretProviders ?? pack.secretProviders,
    exclude: base.exclude ?? pack.exclude,
    externalSymbols: [...(pack.externalSymbols ?? []), ...(base.externalSymbols ?? [])],
    exceptions: [...(pack.exceptions ?? []), ...(base.exceptions ?? [])],
  };
}

function loadMuleGuardJson(rootPath: string): { config: MuleGuardJsonConfig | null; error?: string } {
  const configPath = path.join(rootPath, '.muleguard.json');
  if (!fs.existsSync(configPath)) {
    jsonConfigCache.set(rootPath, { config: null, mtimeMs: 0 });
    return { config: null };
  }

  let statMtime = 0;
  try {
    statMtime = fs.statSync(configPath).mtimeMs;
  } catch {
    statMtime = 0;
  }

  const cached = jsonConfigCache.get(rootPath);
  if (cached && cached.mtimeMs === statMtime) {
    return { config: cached.config, error: cached.error };
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    let parsed = JSON.parse(raw) as MuleGuardJsonConfig;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = `Invalid .muleguard.json in ${rootPath}: root value must be a JSON object.`;
      jsonConfigCache.set(rootPath, { config: null, error: err, mtimeMs: statMtime });
      return { config: null, error: err };
    }

    // Load optional explicit local team rulePacks (without path traversal outside root)
    if (Array.isArray(parsed.rulePacks)) {
      for (const packRel of parsed.rulePacks) {
        if (typeof packRel !== 'string' || !packRel.trim()) {
          continue;
        }
        const resolvedPack = path.resolve(rootPath, packRel);
        if (!resolvedPack.startsWith(path.resolve(rootPath))) {
          continue;
        }
        if (fs.existsSync(resolvedPack)) {
          const packRaw = fs.readFileSync(resolvedPack, 'utf8');
          const packObj = JSON.parse(packRaw) as MuleGuardJsonConfig;
          if (packObj && typeof packObj === 'object' && !Array.isArray(packObj)) {
            parsed = mergeRulePack(parsed, packObj);
          }
        }
      }
    }

    jsonConfigCache.set(rootPath, { config: parsed, mtimeMs: statMtime });
    return { config: parsed };
  } catch (err) {
    const msg = `Malformed .muleguard.json in ${rootPath}: ${err instanceof Error ? err.message : String(err)}`;
    jsonConfigCache.set(rootPath, { config: null, error: msg, mtimeMs: statMtime });
    if (!notifiedErrors.has(msg)) {
      notifiedErrors.add(msg);
      try {
        void vscode.window.showWarningMessage(`MuleGuard: ${msg}`);
      } catch {
        // Ignore in headless tests without full window API
      }
    }
    return { config: null, error: msg };
  }
}

export function getWorkspaceRootForUri(uri?: vscode.Uri): string | undefined {
  if (uri) {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder) {
      return folder.uri.fsPath;
    }
    // Check if inside a nested app root on disk
    const normalized = uri.fsPath;
    const match = /^(.*?)[/\\]src[/\\](?:main|test)[/\\]/i.exec(normalized);
    if (match?.[1]) {
      return match[1];
    }
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export function getResolvedConfig(uriOrRoot?: vscode.Uri | string): ResolvedMuleGuardConfig {
  const uri = typeof uriOrRoot === 'string' ? vscode.Uri.file(uriOrRoot) : uriOrRoot;
  const rootPath = typeof uriOrRoot === 'string' ? uriOrRoot : getWorkspaceRootForUri(uri);
  const vsCfg = vscode.workspace.getConfiguration('muleguard', uri);
  const loaded = rootPath ? loadMuleGuardJson(rootPath) : { config: null };
  const fileCfg = loaded.config;

  const rules: Record<string, RuleOverride> = {};
  if (fileCfg?.rules) {
    for (const [ruleId, val] of Object.entries(fileCfg.rules)) {
      if (typeof val === 'string') {
        rules[ruleId.toUpperCase()] = { severity: val };
      } else if (val && typeof val === 'object') {
        rules[ruleId.toUpperCase()] = { ...val };
      }
    }
  }

  const mg006Rule = rules['MG006'];
  const mg003Rule = rules['MG003'];

  const configExternalSymbols = Array.isArray(fileCfg?.externalSymbols)
    ? fileCfg!.externalSymbols
    : vsCfg.get<ExternalSymbolContract[]>('externalSymbols', []);

  return {
    rootPath,
    enable: vsCfg.get<boolean>('enable', true),
    exclude:
      fileCfg?.exclude && Array.isArray(fileCfg.exclude)
        ? fileCfg.exclude
        : vsCfg.get<string[]>('exclude', DEFAULT_EXCLUDES),
    secretProviders:
      fileCfg?.secretProviders && Array.isArray(fileCfg.secretProviders)
        ? fileCfg.secretProviders
        : vsCfg.get<string[]>('secretProviders', DEFAULT_SECRET_PROVIDERS),
    namingIgnorePatterns:
      fileCfg?.namingIgnorePatterns && Array.isArray(fileCfg.namingIgnorePatterns)
        ? fileCfg.namingIgnorePatterns
        : vsCfg.get<string[]>('naming.ignorePatterns', DEFAULT_NAMING_IGNORE_PATTERNS),
    acceptedLoggingFlows: Array.isArray(mg003Rule?.acceptedFlows)
      ? (mg003Rule.acceptedFlows as string[])
      : Array.isArray(fileCfg?.acceptedLoggingFlows)
      ? fileCfg!.acceptedLoggingFlows!
      : vsCfg.get<string[]>('logging.acceptedFlows', DEFAULT_ACCEPTED_LOGGING_FLOWS),
    nullSafetyMinDepth:
      typeof mg006Rule?.minDepth === 'number'
        ? mg006Rule.minDepth
        : vsCfg.get<number>('dataweave.nullSafety.minDepth', 3),
    nullSafetyMaxPerFile:
      typeof mg006Rule?.maxPerFile === 'number'
        ? mg006Rule.maxPerFile
        : vsCfg.get<number>('dataweave.nullSafety.maxPerFile', 20),
    environments: vsCfg.get<string[]>('environments', DEFAULT_ENVIRONMENTS),
    referenceEnvironment:
      typeof fileCfg?.referenceEnvironment === 'string'
        ? fileCfg.referenceEnvironment
        : vsCfg.get<string>('referenceEnvironment', 'production'),
    lintFixtures: vsCfg.get<boolean>('lint.fixtures', false),
    baselineEnabled: vsCfg.get<boolean>('baseline.enabled', true),
    mavenRepository:
      typeof fileCfg?.mavenRepository === 'string'
        ? fileCfg.mavenRepository
        : vsCfg.get<string>('mavenRepository', ''),
    munitCoverageReport:
      typeof fileCfg?.munitCoverageReport === 'string'
        ? fileCfg.munitCoverageReport
        : vsCfg.get<string>('munitCoverageReport', 'target/site/munit/coverage/summary.json'),
    externalSymbols: Array.isArray(configExternalSymbols) ? configExternalSymbols : [],
    exceptions: Array.isArray(fileCfg?.exceptions) ? fileCfg!.exceptions! : [],
    attributionLink:
      typeof fileCfg?.attributionLink === 'boolean'
        ? fileCfg.attributionLink
        : vsCfg.get<boolean>('attributionLink', false),
    configError: loaded.error,
    rules,
  };
}

/**
 * Single-pass tokenizer glob compiler: never re-processes already emitted regex tokens
 * (fixes the P1.4 sequential `.replace()` corruption bug).
 */
export function globToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, '/').trim();
  let regexStr = '^';
  let i = 0;

  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          // `**/` matches zero or more directories
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        // `**` matches anything including `/`
        regexStr += '.*';
        i += 2;
        continue;
      }
      // Single `*` matches anything except `/`
      regexStr += '[^/]*';
      i += 1;
      continue;
    }

    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }

    if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }

  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

export function matchesAnyGlob(value: string, patterns: string[], rootPath?: string): boolean {
  const normalized = value.replace(/\\/g, '/');
  const relNormalized = rootPath
    ? path.relative(rootPath, value).replace(/\\/g, '/')
    : undefined;

  for (const pat of patterns) {
    if (!pat) continue;
    const rx = globToRegExp(pat);
    if (rx.test(normalized) || (relNormalized && rx.test(relNormalized))) {
      return true;
    }
    if (pat.startsWith('**/')) {
      const subRx = globToRegExp(pat.slice(3));
      if (subRx.test(normalized) || (relNormalized && subRx.test(relNormalized))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether a file path is excluded by default cache/build dirs or `muleguard.exclude`.
 * Keeps `src/test/munit` clearly handled by callers when indexing test evidence.
 */
export function isExcludedFilePath(
  filePath: string,
  excludeGlobs: string[],
  rootPath?: string
): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  if (
    /(?:^|\/)(node_modules|target|out|dist|\.git|\.mule|\.tooling-project)(?:\/|$)/i.test(
      normalized
    )
  ) {
    return true;
  }

  return matchesAnyGlob(normalized, excludeGlobs, rootPath);
}

export function buildWorkspaceExcludeGlob(excludeGlobs: string[]): string {
  const combined = Array.from(new Set([...DEFAULT_EXCLUDES, ...excludeGlobs]));
  return `{${combined.join(',')}}`;
}

/**
 * Checks whether a rule finding is actively covered by a non-expired exception in `.muleguard.json`.
 */
export function findActiveRuleException(
  ruleId: string,
  fileRelPath: string,
  config: ResolvedMuleGuardConfig,
  nowDate: Date = new Date()
): { active: boolean; expired?: RuleExceptionEntry } {
  const normalizedFile = fileRelPath.replace(/\\/g, '/').toLowerCase();
  for (const ex of config.exceptions) {
    if (ex.ruleId.toUpperCase() !== ruleId.toUpperCase()) {
      continue;
    }
    if (ex.scope && !normalizedFile.includes(ex.scope.replace(/\\/g, '/').toLowerCase())) {
      continue;
    }
    if (ex.expires) {
      const expiry = new Date(ex.expires);
      if (!Number.isNaN(expiry.getTime()) && expiry.getTime() < nowDate.getTime()) {
        return { active: false, expired: ex };
      }
    }
    return { active: true };
  }
  return { active: false };
}

/**
 * Applies `.muleguard.json` rule severity overrides (`off`, `info`, `warning`, `error`) and non-expired exceptions.
 */
export function applyRuleOverrides(
  diagnostics: vscode.Diagnostic[],
  config: ResolvedMuleGuardConfig,
  fileRelPath = ''
): vscode.Diagnostic[] {
  const out: vscode.Diagnostic[] = [];
  for (const diag of diagnostics) {
    const code = String(diag.code ?? '').toUpperCase();
    const override = config.rules[code];
    if (override?.severity === 'off') {
      continue;
    }

    if (fileRelPath && config.exceptions.length > 0) {
      const exCheck = findActiveRuleException(code, fileRelPath, config);
      if (exCheck.active) {
        continue;
      }
      if (exCheck.expired) {
        diag.message = `[Exception expired ${exCheck.expired.expires}] ${diag.message}`;
      }
    }

    if (override?.severity) {
      const sevMap: Record<Exclude<RuleSeveritySetting, 'off'>, vscode.DiagnosticSeverity> = {
        info: vscode.DiagnosticSeverity.Information,
        warning: vscode.DiagnosticSeverity.Warning,
        error: vscode.DiagnosticSeverity.Error,
      };
      diag.severity = sevMap[override.severity];
    }

    out.push(diag);
  }
  return out;
}

/**
 * Checks if a credential attribute value uses a known-safe secret provider expression.
 */
export function isSafeSecretExpression(value: string, secretProviders: string[]): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return true;
  }
  if (/^\$\{[^}]+\}$/.test(trimmed) || /^#\[[\s\S]+\]$/.test(trimmed)) {
    return true;
  }
  for (const provider of secretProviders) {
    const esc = provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (
      new RegExp(`^\\$\\{${esc}`, 'i').test(trimmed) ||
      new RegExp(`^#\\[\\s*p\\(\\s*['"]${esc}`, 'i').test(trimmed)
    ) {
      return true;
    }
  }
  return false;
}
