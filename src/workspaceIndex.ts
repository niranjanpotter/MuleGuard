import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getResolvedConfig } from './config';
import {
  DependencyInspectionResult,
  extractMuleImports,
  inspectAppDependencies,
  resolveSymbolWithProvenance,
} from './dependencyResolver';
import { SymbolLocation, SymbolProvenance } from './types';

export interface FlowInfo {
  appRoot: string;
  name: string;
  kind: 'flow' | 'sub-flow';
  uri: vscode.Uri;
  line: number;
  hasFlowLevelErrorHandler: boolean;
  hasTryErrorHandler: boolean;
  hasEventSource: boolean;
  errorHandlerRef?: string;
  flowRefs: string[];
  hasLogger: boolean;
  isApikitRoute: boolean;
  apikitConfigRef?: string;
  isApikitMain: boolean;
  apikitRouterConfigRef?: string;
  listenerPaths: Array<{ method?: string; path: string }>;
}

export type MUnitEvidenceStatus =
  | 'measured'
  | 'direct-execution'
  | 'http-driven'
  | 'transitive-reachable'
  | 'mocked-only'
  | 'none';

export interface MUnitEvidenceResult {
  covered: boolean;
  status: MUnitEvidenceStatus;
  detail: string;
}

export interface MUnitIndexData {
  suiteCount: number;
  directExecutionTargets: Set<string>;
  mockedOnlyTargets: Set<string>;
  httpRequests: Array<{ method?: string; path: string; isDynamic: boolean; suiteFile: string }>;
  measuredCoveredFlows: Set<string>;
  measuredReportPath?: string;
}

export interface AppIndex {
  appRoot: string;
  flows: Map<string, FlowInfo[]>;
  globalErrorHandlers: Map<string, SymbolLocation[]>;
  munitEvidence: MUnitIndexData;
  callers: Map<string, Set<string>>;
  imports: string[];
  dependencies?: DependencyInspectionResult;
  scanErrors: string[];
  builtAt: number;
}

export interface WorkspaceIndex {
  apps: Map<string, AppIndex>;
  // Kept strictly when apps.size === 1 for single-root compatibility; empty when > 1 app to enforce isolation.
  flows: Map<string, FlowInfo>;
  globalErrorHandlers: Set<string>;
  builtAt: number;
}

const APIKIT_ROUTE_REGEX = /^(get|post|put|patch|delete|head|options):\\([^:]+)(?::([^:\s]+))?:([^:\s]+)$/i;

export interface ParsedApikitRoute {
  method: string;
  resourcePath: string;
  mediaType?: string;
  configRef: string;
}

/**
 * Parses Mule APIkit route flow names cleanly, supporting both standard routes
 * (`get:\orders:orders-config`) and media-type routes
 * (`post:\orders:application\json:orders-config`).
 */
export function parseApikitRouteName(flowName: string): ParsedApikitRoute | undefined {
  const m = APIKIT_ROUTE_REGEX.exec(flowName.trim());
  if (!m) {
    return undefined;
  }
  return {
    method: m[1].toUpperCase(),
    resourcePath: m[2].replace(/\\/g, '/'),
    mediaType: m[3] ? m[3].replace(/\\/g, '/') : undefined,
    configRef: m[4].trim(),
  };
}
const EVENT_SOURCE_REGEX =
  /<(?:http:listener|scheduler|jms:listener|vm:listener|file:listener|sftp:listener|ftp:listener|salesforce:subscribe-topic-listener|amqp:listener|kafka:message-listener)(?=[\s/>])/i;
const INDEX_EXCLUDE_GLOB =
  '{**/node_modules/**,**/target/**,**/.tooling-project/**,**/.mule/**,**/.git/**,**/out/**,**/dist/**}';

let cachedIndex: WorkspaceIndex | null = null;
let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
let activeBuildPromise: Promise<WorkspaceIndex> | null = null;

export function getCachedIndex(): WorkspaceIndex | null {
  return cachedIndex;
}

export function invalidateWorkspaceIndex(): void {
  cachedIndex = null;
}

export function scheduleIndexRebuild(onRebuilt?: (index: WorkspaceIndex) => void): void {
  if (rebuildTimer !== undefined) {
    clearTimeout(rebuildTimer);
  }
  rebuildTimer = setTimeout(() => {
    rebuildTimer = undefined;
    invalidateWorkspaceIndex();
    void buildIndex().then((idx) => {
      onRebuilt?.(idx);
    });
  }, 400);
}

function normalizeRoot(p: string): string {
  return path.resolve(p).toLowerCase();
}

export function findAppRootForFile(filePath: string, knownRoots?: string[]): string | undefined {
  const norm = path.resolve(filePath);
  if (knownRoots && knownRoots.length > 0) {
    const sorted = [...knownRoots].sort((a, b) => b.length - a.length);
    for (const r of sorted) {
      const rNorm = path.resolve(r);
      if (
        norm.toLowerCase() === rNorm.toLowerCase() ||
        norm.toLowerCase().startsWith((rNorm + path.sep).toLowerCase())
      ) {
        return rNorm;
      }
    }
  }
  const m = /^(.*?)[/\\]src[/\\](?:main|test)[/\\]/i.exec(norm);
  if (m?.[1]) {
    return path.resolve(m[1]);
  }
  return undefined;
}

export function getAppIndexForUri(
  index: WorkspaceIndex | undefined,
  uriOrPath: vscode.Uri | string
): AppIndex | undefined {
  if (!index) return undefined;
  const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
  const normFile = path.resolve(fsPath).toLowerCase();

  let bestRoot: string | undefined;
  let bestApp: AppIndex | undefined;
  for (const app of index.apps.values()) {
    const r = path.resolve(app.appRoot).toLowerCase();
    if (normFile === r || normFile.startsWith(r + path.sep.toLowerCase())) {
      if (!bestRoot || r.length > bestRoot.length) {
        bestRoot = r;
        bestApp = app;
      }
    }
  }
  return bestApp;
}

function maskXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, (c) => c.replace(/[^\r\n]/g, ' '));
}

function findTagEnd(text: string, tagStart: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = tagStart; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

function offsetToLine(text: string, offset: number): number {
  let line = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function stripTryBlocks(flowBody: string): { outsideTry: string; hasTryErrorHandler: boolean } {
  let hasTryErrorHandler = false;
  const tryBlockRegex = /<try\b[\s\S]*?<\/try\s*>/gi;
  const outsideTry = flowBody.replace(tryBlockRegex, (block) => {
    if (/<error-handler(?=[\s/>])|<on-error-(?:propagate|continue)(?=[\s/>])/i.test(block)) {
      hasTryErrorHandler = true;
    }
    return ' ';
  });
  return { outsideTry, hasTryErrorHandler };
}

function extractFlowRefs(body: string): string[] {
  const refs: string[] = [];
  const flowRefRegex = /<flow-ref\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = flowRefRegex.exec(body)) !== null) {
    const target = m[1].trim();
    if (target) {
      refs.push(target);
    }
  }
  return refs;
}

function extractListenerPaths(body: string): Array<{ method?: string; path: string }> {
  const out: Array<{ method?: string; path: string }> = [];
  const regex = /<http:listener\b([^>]*?)(?:\/>|>)/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(body)) !== null) {
    const attrs = m[1];
    const pMatch = /\bpath\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const mMatch = /\ballowedMethods\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (pMatch?.[1]) {
      out.push({ path: pMatch[1].trim(), method: mMatch?.[1]?.trim() });
    }
  }
  return out;
}

function extractMUnitEvidenceFromSuite(
  content: string,
  suiteFileName: string,
  evidence: MUnitIndexData
): void {
  const masked = maskXmlComments(content);

  // 1. Real execution flows: ONLY inside <munit:execution>...</munit:execution> (or outside mock-when)
  const execBlocks = Array.from(
    masked.matchAll(/<munit:execution\b[^>]*>([\s\S]*?)<\/munit:execution\s*>/gi)
  );
  for (const blockMatch of execBlocks) {
    const execBody = blockMatch[1];
    const flowRefRegex = /<flow-ref\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = flowRefRegex.exec(execBody)) !== null) {
      const target = m[1].trim();
      if (target && !target.startsWith('#[')) {
        evidence.directExecutionTargets.add(target);
      }
    }

    // HTTP-driven tests (<http:request method="..." path="..."/>)
    const httpReqRegex = /<http:request\b([^>]*?)(?:\/>|>)/gi;
    let hm: RegExpExecArray | null;
    while ((hm = httpReqRegex.exec(execBody)) !== null) {
      const attrs = hm[1];
      const pathVal = /\bpath\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.trim();
      const methodVal = /\bmethod\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.trim();
      if (pathVal) {
        evidence.httpRequests.push({
          method: methodVal,
          path: pathVal,
          isDynamic: pathVal.includes('#[') || /\$\{[^}]+\}/.test(pathVal),
          suiteFile: suiteFileName,
        });
      }
    }
  }

  // 2. Mock declarations are tracked SEPARATELY and do NOT count as tested coverage (P1.2)
  const mockWhenRegex = /<munit-tools:mock-when\b[^>]*processor\s*=\s*["']flow-ref["'][^>]*>([\s\S]*?)<\/munit-tools:mock-when>/gi;
  let mm: RegExpExecArray | null;
  while ((mm = mockWhenRegex.exec(masked)) !== null) {
    const body = mm[1];
    const withAttrRegex =
      /<munit-tools:with-attribute\b[^>]*attributeName\s*=\s*["']name["'][^>]*whereValue\s*=\s*["']([^"']+)["']/gi;
    let wm: RegExpExecArray | null;
    while ((wm = withAttrRegex.exec(body)) !== null) {
      const mocked = wm[1].trim();
      if (mocked) {
        evidence.mockedOnlyTargets.add(mocked);
      }
    }
  }
}

export function indexXmlTextIntoApp(
  text: string,
  uri: vscode.Uri,
  app: AppIndex
): void {
  const masked = maskXmlComments(text);
  const fileRel = path.relative(app.appRoot, uri.fsPath).replace(/\\/g, '/');

  // Record imports declared in this XML
  for (const imp of extractMuleImports(masked)) {
    if (!app.imports.includes(imp)) {
      app.imports.push(imp);
    }
  }

  // Top-level global error handlers: <error-handler name="..."> (outside <flow> and <try> or with name=)
  const globalEhRegex = /<error-handler\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["']/gi;
  let ehMatch: RegExpExecArray | null;
  while ((ehMatch = globalEhRegex.exec(masked)) !== null) {
    const ehName = ehMatch[1].trim();
    const list = app.globalErrorHandlers.get(ehName) ?? [];
    list.push({ file: fileRel, line: offsetToLine(masked, ehMatch.index) + 1 });
    app.globalErrorHandlers.set(ehName, list);
  }

  // Extract <flow> and <sub-flow>
  const openRegex = /<(flow|sub-flow)(?=[\s>])/gi;
  let match: RegExpExecArray | null;
  while ((match = openRegex.exec(masked)) !== null) {
    const kind = match[1].toLowerCase() as 'flow' | 'sub-flow';
    const openStart = match.index;
    const openEnd = findTagEnd(masked, openStart);
    if (openEnd === -1) break;
    if (masked[openEnd - 1] === '/') {
      openRegex.lastIndex = openEnd + 1;
      continue;
    }

    const openTag = masked.slice(openStart, openEnd + 1);
    const nameMatch = /(?<![\w:-])name\s*=\s*["']([^"']+)["']/i.exec(openTag);
    const name = (nameMatch?.[1] ?? '').trim();

    const closeRegex = new RegExp(`</${kind}\\s*>`, 'gi');
    closeRegex.lastIndex = openEnd + 1;
    const closeMatch = closeRegex.exec(masked);
    if (!closeMatch) {
      openRegex.lastIndex = openEnd + 1;
      continue;
    }

    const body = masked.slice(openEnd + 1, closeMatch.index);
    openRegex.lastIndex = closeMatch.index + closeMatch[0].length;
    if (!name) continue;

    // Scope-aware handler detection (P1.3): strip <try> blocks before checking flow-level error handler!
    const { outsideTry, hasTryErrorHandler } = stripTryBlocks(body);
    const ehRefMatch = /<error-handler\s+[^>]*?(?<![\w:-])ref\s*=\s*["']([^"']+)["']/i.exec(outsideTry);
    const hasInlineEh =
      /<error-handler(?=[\s>])(?![^>]*\/>)/i.test(outsideTry) ||
      /<on-error-(?:propagate|continue)(?=[\s/>])/i.test(outsideTry);

    const apikitRoute = parseApikitRouteName(name);
    const apikitRouterMatch = /<apikit:router\b[^>]*?(?<![\w:-])config-ref\s*=\s*["']([^"']+)["']/i.exec(outsideTry);

    const flowRefs = extractFlowRefs(body);
    const lineNum = offsetToLine(masked, openStart) + 1;

    const info: FlowInfo = {
      appRoot: app.appRoot,
      name,
      kind,
      uri,
      line: lineNum,
      hasFlowLevelErrorHandler: hasInlineEh || Boolean(ehRefMatch),
      hasTryErrorHandler,
      hasEventSource: kind === 'flow' && EVENT_SOURCE_REGEX.test(outsideTry),
      errorHandlerRef: ehRefMatch?.[1]?.trim(),
      flowRefs,
      hasLogger: /<(?:[\w-]+:)?logger(?=[\s/>])/i.test(outsideTry),
      isApikitRoute: Boolean(apikitRoute),
      apikitConfigRef: apikitRoute?.configRef,
      isApikitMain: /<apikit:router(?=[\s/>])/i.test(outsideTry) || /-main$/i.test(name),
      apikitRouterConfigRef: apikitRouterMatch?.[1]?.trim(),
      listenerPaths: extractListenerPaths(outsideTry),
    };

    const existingList = app.flows.get(name) ?? [];
    existingList.push(info);
    app.flows.set(name, existingList);

    for (const ref of flowRefs) {
      if (ref.startsWith('#[')) continue;
      let callersSet = app.callers.get(ref);
      if (!callersSet) {
        callersSet = new Set<string>();
        app.callers.set(ref, callersSet);
      }
      callersSet.add(name);
    }
  }
}

function collectFilesFromDisk(dirPath: string, suffix: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(dirPath)) return;
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'target' ||
      entry.name === '.tooling-project' ||
      entry.name === '.mule' ||
      entry.name === '.git'
    ) {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFilesFromDisk(full, suffix, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(suffix)) {
      out.push(full);
    }
  }
}

function getLiveOpenText(fsPath: string): string | undefined {
  const norm = path.resolve(fsPath).toLowerCase();
  const doc = vscode.workspace.textDocuments?.find(
    (d) => path.resolve(d.uri.fsPath).toLowerCase() === norm
  );
  return doc ? doc.getText() : undefined;
}

function loadMeasuredMUnitCoverage(appRoot: string, reportRelPath: string, evidence: MUnitIndexData): void {
  const full = path.resolve(appRoot, reportRelPath);
  if (!fs.existsSync(full)) {
    return;
  }
  try {
    const raw = fs.readFileSync(full, 'utf8');
    const parsed = JSON.parse(raw) as {
      files?: Array<{ name?: string; coverage?: number; flows?: Array<{ name?: string; coverage?: number }> }>;
      flows?: Record<string, number>;
    };
    evidence.measuredReportPath = reportRelPath;
    if (parsed.flows && typeof parsed.flows === 'object') {
      for (const [flowName, pct] of Object.entries(parsed.flows)) {
        if (typeof pct === 'number' && pct > 0) {
          evidence.measuredCoveredFlows.add(flowName);
        }
      }
    }
    if (Array.isArray(parsed.files)) {
      for (const fileEntry of parsed.files) {
        if (Array.isArray(fileEntry.flows)) {
          for (const fl of fileEntry.flows) {
            if (fl.name && typeof fl.coverage === 'number' && fl.coverage > 0) {
              evidence.measuredCoveredFlows.add(fl.name);
            }
          }
        }
      }
    }
  } catch {
    // Ignore malformed optional MUnit coverage report without guessing coverage
  }
}

/**
 * Discovers all MuleSoft application roots across open workspaceFolders (including nested sub-modules).
 */
export async function discoverMuleAppRoots(): Promise<string[]> {
  const roots = new Map<string, string>();
  const addRoot = (r: string) => {
    const abs = path.resolve(r);
    if (fs.existsSync(path.join(abs, 'src', 'main', 'mule')) || fs.existsSync(path.join(abs, 'mule-artifact.json'))) {
      roots.set(normalizeRoot(abs), abs);
    }
  };

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    addRoot(folder.uri.fsPath);
  }

  try {
    const muleXmls = await vscode.workspace.findFiles('**/src/main/mule/**/*.xml', INDEX_EXCLUDE_GLOB);
    for (const u of muleXmls) {
      const m = /^(.*?)[/\\]src[/\\]main[/\\]mule/i.exec(u.fsPath);
      if (m?.[1]) addRoot(m[1]);
    }
  } catch {
    // Headless fallback
  }

  return Array.from(roots.values());
}

/**
 * Builds an isolated, application-scoped index for all open MuleSoft applications.
 */
export async function buildIndexForRoots(roots: string[]): Promise<WorkspaceIndex> {
  const apps = new Map<string, AppIndex>();

  for (const appRoot of roots) {
    const absRoot = path.resolve(appRoot);
    const cfg = getResolvedConfig(vscode.Uri.file(absRoot));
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

    if (cfg.configError) {
      appIndex.scanErrors.push(cfg.configError);
    }

    // 1. Index Mule XML files strictly inside this appRoot (preferring open unsaved buffers)
    const muleDir = path.join(absRoot, 'src', 'main', 'mule');
    const muleFiles: string[] = [];
    collectFilesFromDisk(muleDir, '.xml', muleFiles);
    const indexedMule = new Set<string>();

    for (const fsPath of muleFiles) {
      indexedMule.add(path.resolve(fsPath).toLowerCase());
      try {
        const text = getLiveOpenText(fsPath) ?? fs.readFileSync(fsPath, 'utf8');
        indexXmlTextIntoApp(text, vscode.Uri.file(fsPath), appIndex);
      } catch (err) {
        appIndex.scanErrors.push(`Failed reading ${fsPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Also include unsaved in-memory XML documents under this app's src/main/mule
    for (const doc of vscode.workspace.textDocuments ?? []) {
      const docPath = path.resolve(doc.uri.fsPath);
      if (
        docPath.toLowerCase().startsWith(muleDir.toLowerCase() + path.sep.toLowerCase()) &&
        docPath.toLowerCase().endsWith('.xml') &&
        !indexedMule.has(docPath.toLowerCase())
      ) {
        indexXmlTextIntoApp(doc.getText(), doc.uri, appIndex);
      }
    }

    // 2. Index MUnit suites strictly inside this appRoot (kept available even if src/test is excluded from linting)
    const munitDir = path.join(absRoot, 'src', 'test', 'munit');
    const munitFiles: string[] = [];
    collectFilesFromDisk(munitDir, '.xml', munitFiles);
    for (const fsPath of munitFiles) {
      try {
        const content = getLiveOpenText(fsPath) ?? fs.readFileSync(fsPath, 'utf8');
        appIndex.munitEvidence.suiteCount++;
        extractMUnitEvidenceFromSuite(content, path.basename(fsPath), appIndex.munitEvidence);
      } catch (err) {
        appIndex.scanErrors.push(`Failed reading MUnit suite ${fsPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    loadMeasuredMUnitCoverage(absRoot, cfg.munitCoverageReport, appIndex.munitEvidence);

    // 3. Inspect Maven dependencies and local JAR symbols for this appRoot
    appIndex.dependencies = inspectAppDependencies(absRoot, appIndex.imports, cfg.mavenRepository);
    if (appIndex.dependencies.pom?.parseError) {
      appIndex.scanErrors.push(`pom.xml parse warning: ${appIndex.dependencies.pom.parseError}`);
    }

    apps.set(normalizeRoot(absRoot), appIndex);
  }

  // Populate compatibility views ONLY when there is a single app root.
  const singleFlows = new Map<string, FlowInfo>();
  const singleHandlers = new Set<string>();
  if (apps.size === 1) {
    const onlyApp = Array.from(apps.values())[0];
    for (const [k, list] of onlyApp.flows.entries()) {
      if (list.length > 0) singleFlows.set(k, list[0]);
    }
    for (const ehName of onlyApp.globalErrorHandlers.keys()) {
      singleHandlers.add(ehName);
    }
  }

  return {
    apps,
    flows: singleFlows,
    globalErrorHandlers: singleHandlers,
    builtAt: Date.now(),
  };
}

export async function buildIndex(): Promise<WorkspaceIndex> {
  if (activeBuildPromise) {
    return activeBuildPromise;
  }

  activeBuildPromise = (async () => {
    try {
      const roots = await discoverMuleAppRoots();
      const idx = await buildIndexForRoots(roots);
      cachedIndex = idx;
      return idx;
    } finally {
      activeBuildPromise = null;
    }
  })();

  return activeBuildPromise;
}

/**
 * Resolves a `<flow-ref name="...">` within the given AppIndex with full provenance.
 */
export function resolveAppFlowRef(
  appIndex: AppIndex,
  refName: string,
  externalSymbols = getResolvedConfig(vscode.Uri.file(appIndex.appRoot)).externalSymbols
): SymbolProvenance {
  const localInfos = appIndex.flows.get(refName) ?? [];
  const localCandidates = localInfos.map((f) => ({
    file: path.relative(appIndex.appRoot, f.uri.fsPath).replace(/\\/g, '/'),
    line: f.line,
    container: f.kind,
  }));

  return resolveSymbolWithProvenance({
    kind: 'flow',
    name: refName,
    localCandidates,
    depResult: appIndex.dependencies,
    externalSymbols,
  });
}

/**
 * Resolves `<error-handler ref="...">` within the given AppIndex with full provenance.
 * Never validates empty handler indexes silently.
 */
export function resolveAppErrorHandlerRef(
  appIndex: AppIndex,
  handlerRefName: string,
  externalSymbols = getResolvedConfig(vscode.Uri.file(appIndex.appRoot)).externalSymbols
): SymbolProvenance {
  const localCandidates = appIndex.globalErrorHandlers.get(handlerRefName) ?? [];
  return resolveSymbolWithProvenance({
    kind: 'error-handler',
    name: handlerRefName,
    localCandidates,
    depResult: appIndex.dependencies,
    externalSymbols,
  });
}

function matchesHttpTestToFlow(
  flowInfo: FlowInfo,
  httpRequests: MUnitIndexData['httpRequests']
): { matched: boolean; hasDynamic: boolean } {
  let hasDynamic = false;

  if (flowInfo.isApikitRoute) {
    const routeMatch = APIKIT_ROUTE_REGEX.exec(flowInfo.name);
    const routeMethod = routeMatch?.[1]?.toUpperCase();
    const routeSuffix = flowInfo.name.split(':')[1]?.replace(/\\/g, '/').replace(/\(([^)]+)\)/g, '{$1}').toLowerCase() ?? '';
    for (const req of httpRequests) {
      if (req.isDynamic) {
        hasDynamic = true;
        continue;
      }
      const methodOk = !req.method || !routeMethod || req.method.toUpperCase() === routeMethod;
      const reqNorm = req.path.toLowerCase();
      if (methodOk && routeSuffix && (reqNorm === routeSuffix || reqNorm.endsWith(routeSuffix))) {
        return { matched: true, hasDynamic };
      }
    }
  }

  for (const listener of flowInfo.listenerPaths) {
    for (const req of httpRequests) {
      if (req.isDynamic) {
        hasDynamic = true;
        continue;
      }
      const listenerBase = listener.path.replace(/\*+$/, '').toLowerCase();
      if (listenerBase && req.path.toLowerCase().startsWith(listenerBase)) {
        return { matched: true, hasDynamic };
      }
    }
  }

  return { matched: false, hasDynamic };
}

/**
 * Honest MUnit evidence evaluation (P1.2):
 * Separates measured coverage, direct `<munit:execution>` invocation, HTTP-driven route tests,
 * transitive execution callers, and mocked-only (`<munit-tools:mock-when>`) references.
 * Mocks NEVER count as test coverage of the mocked target!
 */
export function evaluateFlowMUnitCoverage(
  flowName: string,
  appIndex: AppIndex
): MUnitEvidenceResult {
  const ev = appIndex.munitEvidence;
  if (!flowName) {
    return { covered: false, status: 'none', detail: 'Unnamed flow cannot be verified against MUnit suites.' };
  }

  if (ev.measuredCoveredFlows.has(flowName)) {
    return {
      covered: true,
      status: 'measured',
      detail: `Measured MUnit coverage report includes '${flowName}' (${ev.measuredReportPath}).`,
    };
  }

  if (ev.directExecutionTargets.has(flowName)) {
    return {
      covered: true,
      status: 'direct-execution',
      detail: `Directly invoked via <flow-ref> inside <munit:execution>.`,
    };
  }

  const flowInfos = appIndex.flows.get(flowName) ?? [];
  for (const fi of flowInfos) {
    const httpMatch = matchesHttpTestToFlow(fi, ev.httpRequests);
    if (httpMatch.matched) {
      return {
        covered: true,
        status: 'http-driven',
        detail: `Matched HTTP test request inside <munit:execution>.`,
      };
    }

    // If this is an APIkit main router flow, mark it reachable only if a route belonging to its own router config has verified execution/measured/http coverage (never mocked-only).
    if (fi.isApikitMain) {
      for (const candidateList of appIndex.flows.values()) {
        for (const candidate of candidateList) {
          if (
            candidate.isApikitRoute &&
            candidate.uri.fsPath === fi.uri.fsPath &&
            (!fi.apikitRouterConfigRef || !candidate.apikitConfigRef || candidate.apikitConfigRef === fi.apikitRouterConfigRef)
          ) {
            if (
              ev.measuredCoveredFlows.has(candidate.name) ||
              ev.directExecutionTargets.has(candidate.name) ||
              matchesHttpTestToFlow(candidate, ev.httpRequests).matched
            ) {
              return {
                covered: true,
                status: 'transitive-reachable',
                detail: `APIkit main dispatcher exercised via tested route '${candidate.name}'.`,
              };
            }
          }
        }
      }
    }
  }

  // BFS upward through callers within THIS application to find if any caller is directly executed or HTTP-tested
  const visited = new Set<string>();
  const queue: string[] = [flowName];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (visited.has(curr)) continue;
    visited.add(curr);

    if (curr !== flowName) {
      if (ev.measuredCoveredFlows.has(curr) || ev.directExecutionTargets.has(curr)) {
        return {
          covered: true,
          status: 'transitive-reachable',
          detail: `Statically reachable from tested caller '${curr}' (runtime execution depends on branching).`,
        };
      }
      const callerInfos = appIndex.flows.get(curr) ?? [];
      if (callerInfos.some((ci) => matchesHttpTestToFlow(ci, ev.httpRequests).matched)) {
        return {
          covered: true,
          status: 'transitive-reachable',
          detail: `Statically reachable from HTTP-tested caller '${curr}'.`,
        };
      }
    }

    for (const parent of appIndex.callers.get(curr) ?? []) {
      if (!visited.has(parent)) queue.push(parent);
    }
  }

  if (ev.mockedOnlyTargets.has(flowName)) {
    return {
      covered: false,
      status: 'mocked-only',
      detail: `'${flowName}' is mocked via <munit-tools:mock-when>, not executed directly — mocked targets do not verify implementation behavior.`,
    };
  }

  return {
    covered: false,
    status: 'none',
    detail:
      ev.suiteCount === 0
        ? 'No MUnit suite XML files found in src/test/munit.'
        : 'No direct <munit:execution> reference, HTTP-matched test, or executed caller found.',
  };
}

/**
 * Scope-aware, cycle-safe flow error handling check (P1.3 & Section 4).
 */
export function evaluateFlowErrorHandling(
  flowInfo: FlowInfo,
  sameFileFlows: FlowInfo[],
  appIndex: AppIndex
): {
  handled: boolean;
  reason?: string;
  unresolvedProvenance?: SymbolProvenance;
} {
  if (flowInfo.kind === 'sub-flow') {
    return { handled: true, reason: 'Sub-flow propagates errors to caller scope.' };
  }

  if (flowInfo.errorHandlerRef) {
    const prov = resolveAppErrorHandlerRef(appIndex, flowInfo.errorHandlerRef);
    if (prov.state === 'local' || prov.state === 'dependency' || prov.state === 'declared-external') {
      return {
        handled: true,
        reason:
          prov.state === 'dependency'
            ? `Handled by ${prov.artifact}:${prov.version} (${prov.resource})`
            : prov.state === 'declared-external'
            ? `Declared external contract (${prov.artifact ?? 'external'})`
            : `Handled by local global handler '${flowInfo.errorHandlerRef}'`,
      };
    }
    return { handled: false, unresolvedProvenance: prov };
  }

  if (flowInfo.hasFlowLevelErrorHandler) {
    return { handled: true, reason: 'Flow-level <error-handler> defined.' };
  }

  // APIkit route flows inherit the parent APIkit router main flow handler matching configRef
  if (flowInfo.isApikitRoute) {
    const parentMain = sameFileFlows.find(
      (f) =>
        f.isApikitMain &&
        (!flowInfo.apikitConfigRef ||
          !f.apikitRouterConfigRef ||
          f.apikitRouterConfigRef === flowInfo.apikitConfigRef)
    );
    if (parentMain && (parentMain.hasFlowLevelErrorHandler || parentMain.errorHandlerRef)) {
      if (parentMain.errorHandlerRef) {
        const prov = resolveAppErrorHandlerRef(appIndex, parentMain.errorHandlerRef);
        if (prov.state === 'local' || prov.state === 'dependency' || prov.state === 'declared-external') {
          return { handled: true, reason: `Handled via APIkit router flow '${parentMain.name}'.` };
        }
      } else {
        return { handled: true, reason: `Handled via APIkit router flow '${parentMain.name}'.` };
      }
    }
  }

  // P1.3: A flow with its own independent event source (<http:listener>, <scheduler>, etc.)
  // CANNOT rely on callers because Mule runtime invokes it directly from its event source!
  if (flowInfo.hasEventSource) {
    return {
      handled: false,
      reason: flowInfo.hasTryErrorHandler
        ? 'Flow has an independent event source; its <try> error handler only protects the <try> scope, not the flow.'
        : 'Flow has an independent event source and lacks a flow-level error handler.',
    };
  }

  // Transitive caller analysis with strict cycle guard: cycles NEVER prove error protection!
  const visiting = new Set<string>();
  const verifiedMemo = new Map<string, boolean>();

  const isVerifiedFlowHandled = (targetName: string): boolean => {
    if (verifiedMemo.has(targetName)) {
      return verifiedMemo.get(targetName)!;
    }
    if (visiting.has(targetName)) {
      return false; // Cycle cannot establish that errors are handled!
    }
    visiting.add(targetName);

    const callers = appIndex.callers.get(targetName);
    if (!callers || callers.size === 0) {
      visiting.delete(targetName);
      verifiedMemo.set(targetName, false);
      return false;
    }

    let allOk = true;
    for (const callerName of callers) {
      const callerInfos = appIndex.flows.get(callerName) ?? [];
      if (callerInfos.length !== 1) {
        allOk = false;
        break;
      }
      const caller = callerInfos[0];
      if (caller.hasFlowLevelErrorHandler) {
        continue;
      }
      if (caller.errorHandlerRef) {
        const prov = resolveAppErrorHandlerRef(appIndex, caller.errorHandlerRef);
        if (prov.state === 'local' || prov.state === 'dependency' || prov.state === 'declared-external') {
          continue;
        }
        allOk = false;
        break;
      }
      if (caller.hasEventSource || !isVerifiedFlowHandled(callerName)) {
        allOk = false;
        break;
      }
    }

    visiting.delete(targetName);
    verifiedMemo.set(targetName, allOk);
    return allOk;
  };

  if (isVerifiedFlowHandled(flowInfo.name)) {
    return { handled: true, reason: 'All non-cyclic callers define verified error handlers.' };
  }

  return {
    handled: false,
    reason: flowInfo.hasTryErrorHandler
      ? 'Only <try> contains an error handler; flow-level processors remain unprotected.'
      : undefined,
  };
}
