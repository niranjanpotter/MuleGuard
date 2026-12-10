import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { filterBaselinedDiagnostics } from './baseline';
import { analyzeBestPractices } from './bestPracticeRules';
import {
  applyRuleOverrides,
  buildWorkspaceExcludeGlob,
  getResolvedConfig,
  getWorkspaceRootForUri,
  isExcludedFilePath,
  isSafeSecretExpression,
  matchesAnyGlob,
} from './config';
import { analyzeCostIssues } from './costAnalyzer';
import {
  analyzeDataWeaveDocument,
  analyzeDataWeaveInXml,
} from './dataweaveChecker';
import { filterSuppressedDiagnostics } from './suppressions';
import {
  AppIndex,
  buildIndex,
  evaluateFlowErrorHandling,
  evaluateFlowMUnitCoverage,
  FlowInfo,
  getAppIndexForUri,
  getCachedIndex,
  parseApikitRouteName,
  resolveAppFlowRef,
  WorkspaceIndex,
} from './workspaceIndex';

export const MULEGUARD_SOURCE = 'MuleGuard';

export enum RuleCode {
  HardcodedSecret = 'MG001',
  MissingErrorHandler = 'MG002',
  UnresolvedErrorHandler = 'MG002b',
  MissingLogger = 'MG003',
  MissingValidation = 'MG004',
  MissingMUnit = 'MG005',
  DataWeaveNullSafety = 'MG006',
  ForeachRemoteCall = 'MG007',
  DebugLogger = 'MG008',
}

export interface MuleFlow {
  name: string;
  openTagStart: number;
  openTagEnd: number;
  bodyStart: number;
  bodyEnd: number;
  body: string;
}

interface MUnitTestFile {
  fileName: string;
  content: string;
}

const IGNORED_PATH_SEGMENTS =
  /(?:^|[/\\])(node_modules|target|out|dist|\.git|\.mule|\.tooling-project)(?:[/\\]|$)/i;
const WORKSPACE_EXCLUDE_GLOB =
  '{**/src/test/**,**/node_modules/**,**/target/**,**/out/**,**/dist/**,**/.git/**,**/.mule/**,**/.tooling-project/**}';

const SECRET_ATTRIBUTE_REGEX =
  /\b(password|clientSecret|clientId|client_secret|client_id|client-secret|client-id)\s*=\s*(["'])([^"']*)\2/gi;

const PROPERTY_PLACEHOLDER_REGEX = /^\$\{[^}]+\}$/;
const DATAWEAVE_EXPRESSION_REGEX = /^#\[[\s\S]+\]$/;

const MUNIT_PATH_REGEX = /[/\\]src[/\\]test[/\\]munit[/\\]/i;
const MUNIT_TAG_REGEX = /<munit:(?:config|test)(?=[\s/>])/i;

const ERROR_HANDLER_REGEX =
  /<error-handler(?=[\s/>])|<on-error-propagate(?=[\s/>])|<on-error-continue(?=[\s/>])/i;
const LOGGER_REGEX = /<(?:[\w-]+:)?logger(?=[\s/>])/i;
const HTTP_LISTENER_REGEX = /<http:listener(?=[\s/>])/i;
const VALIDATION_REGEX =
  /<(?:validation:[\w-]+|json:validate-schema|xml-module:validate-schema|apikit:router)(?=[\s/>])/i;
const EVENT_SOURCE_REGEX =
  /<(?:http:listener|scheduler|jms:listener|vm:listener|file:listener|sftp:listener|ftp:listener|salesforce:subscribe-topic-listener|amqp:listener|kafka:message-listener)(?=[\s/>])/i;

export function isEnabled(): boolean {
  return vscode.workspace.getConfiguration('muleguard').get<boolean>('enable', true);
}

export function isScannableXmlDocument(document: vscode.TextDocument): boolean {
  const isXml =
    document.languageId === 'xml' ||
    document.languageId === 'mule-xml' ||
    document.fileName.toLowerCase().endsWith('.xml');
  if (!isXml) {
    return false;
  }

  const cfg = getResolvedConfig(document.uri);
  return (
    !IGNORED_PATH_SEGMENTS.test(document.fileName) &&
    !isExcludedFilePath(document.fileName, cfg.exclude, cfg.rootPath)
  );
}

export function isScannableDwlDocument(document: vscode.TextDocument): boolean {
  const isDwl =
    document.languageId === 'dataweave' ||
    document.languageId === 'data-weave' ||
    document.languageId === 'dwl' ||
    document.fileName.toLowerCase().endsWith('.dwl');
  if (!isDwl) {
    return false;
  }

  const cfg = getResolvedConfig(document.uri);
  return (
    !IGNORED_PATH_SEGMENTS.test(document.fileName) &&
    !isExcludedFilePath(document.fileName, cfg.exclude, cfg.rootPath)
  );
}

export function isScannableDocument(document: vscode.TextDocument): boolean {
  return isScannableXmlDocument(document) || isScannableDwlDocument(document);
}

export function maskXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) =>
    comment.replace(/[^\r\n]/g, ' ')
  );
}

export function findTagEnd(text: string, tagStart: number): number {
  let activeQuote: '"' | "'" | null = null;

  for (let i = tagStart; i < text.length; i++) {
    const ch = text[i];
    if (activeQuote) {
      if (ch === activeQuote) {
        activeQuote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      activeQuote = ch;
    } else if (ch === '>') {
      return i;
    }
  }

  return -1;
}

export function extractFlows(maskedText: string): MuleFlow[] {
  const flows: MuleFlow[] = [];
  const openTagRegex = /<flow(?=[\s>])/gi;

  let match: RegExpExecArray | null;
  while ((match = openTagRegex.exec(maskedText)) !== null) {
    const openTagStart = match.index;
    const openTagEnd = findTagEnd(maskedText, openTagStart);
    if (openTagEnd === -1) {
      break;
    }

    if (maskedText[openTagEnd - 1] === '/') {
      openTagRegex.lastIndex = openTagEnd + 1;
      continue;
    }

    const openTagText = maskedText.slice(openTagStart, openTagEnd + 1);
    const nameMatch = /(?<![\w:-])name\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(openTagText);
    const flowName = (nameMatch?.[1] ?? nameMatch?.[2] ?? '').trim();

    const bodyStart = openTagEnd + 1;
    const closeTagRegex = /<\/flow\s*>/gi;
    closeTagRegex.lastIndex = bodyStart;
    const closeMatch = closeTagRegex.exec(maskedText);
    if (!closeMatch) {
      openTagRegex.lastIndex = bodyStart;
      continue;
    }

    const bodyEnd = closeMatch.index;
    flows.push({
      name: flowName,
      openTagStart,
      openTagEnd,
      bodyStart,
      bodyEnd,
      body: maskedText.slice(bodyStart, bodyEnd),
    });

    openTagRegex.lastIndex = closeMatch.index + closeMatch[0].length;
  }

  return flows;
}

function createDiagnostic(
  range: vscode.Range,
  message: string,
  severity: vscode.DiagnosticSeverity,
  code: RuleCode | string
): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(range, message, severity);
  diagnostic.source = MULEGUARD_SOURCE;
  diagnostic.code = code;
  return diagnostic;
}

function isDynamicExpression(value: string, secretProviders: string[] = []): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return (
    PROPERTY_PLACEHOLDER_REGEX.test(trimmed) ||
    DATAWEAVE_EXPRESSION_REGEX.test(trimmed) ||
    isSafeSecretExpression(trimmed, secretProviders)
  );
}

function checkHardcodedSecrets(
  document: vscode.TextDocument,
  maskedText: string,
  secretProviders: string[] = []
): vscode.Diagnostic[] {
  const diagnostics: vscode.Diagnostic[] = [];
  SECRET_ATTRIBUTE_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = SECRET_ATTRIBUTE_REGEX.exec(maskedText)) !== null) {
    const rawValue = match[3] ?? '';
    if (isDynamicExpression(rawValue, secretProviders)) {
      continue;
    }

    const start = document.positionAt(match.index);
    const end = document.positionAt(match.index + match[0].length);
    diagnostics.push(
      createDiagnostic(
        new vscode.Range(start, end),
        'MuleGuard: Hardcoded secret found - externalize using a secure property placeholder ${...}',
        vscode.DiagnosticSeverity.Error,
        RuleCode.HardcodedSecret
      )
    );
  }

  return diagnostics;
}

function isMUnitDocument(document: vscode.TextDocument, maskedText: string): boolean {
  return MUNIT_PATH_REGEX.test(document.fileName) || MUNIT_TAG_REGEX.test(maskedText);
}

function isMuleConfigurationXml(document: vscode.TextDocument, maskedText: string): boolean {
  return /<mule\b/i.test(maskedText) || /[/\\]src[/\\]main[/\\]mule[/\\]/i.test(document.fileName);
}

/**
 * Dedicated checks for Maven `pom.xml` (unpinned LATEST/RELEASE versions).
 */
function checkPomXml(document: vscode.TextDocument, maskedText: string): vscode.Diagnostic[] {
  const diagnostics: vscode.Diagnostic[] = [];
  const unpinnedRegex = /<version>\s*(LATEST|RELEASE)\s*<\/version>/gi;
  let m: RegExpExecArray | null;
  while ((m = unpinnedRegex.exec(maskedText)) !== null) {
    diagnostics.push(
      createDiagnostic(
        new vscode.Range(document.positionAt(m.index), document.positionAt(m.index + m[0].length)),
        `MuleGuard: Unpinned Maven version "${m[1]}" in pom.xml — pin explicit dependency/plugin versions`,
        vscode.DiagnosticSeverity.Warning,
        'MG-POM01'
      )
    );
  }
  return diagnostics;
}

/**
 * Dedicated checks for `log4j2.xml` (excessive DEBUG/TRACE verbosity on root or org.mule loggers).
 */
function checkLog4jXml(document: vscode.TextDocument, maskedText: string): vscode.Diagnostic[] {
  const diagnostics: vscode.Diagnostic[] = [];
  const rootRegex = /<(?:AsyncRoot|Root)\b[^>]*\blevel\s*=\s*(["'])(DEBUG|TRACE)\1/gi;
  let m: RegExpExecArray | null;
  while ((m = rootRegex.exec(maskedText)) !== null) {
    const level = m[2].toUpperCase();
    diagnostics.push(
      createDiagnostic(
        new vscode.Range(document.positionAt(m.index), document.positionAt(m.index + m[0].length)),
        `MuleGuard: log4j2 root logger defaults to ${level} — consider INFO or externalized property`,
        level === 'TRACE' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information,
        level === 'TRACE' ? 'S-07' : RuleCode.DebugLogger
      )
    );
  }
  return diagnostics;
}

function getCandidateMUnitDirs(document: vscode.TextDocument): string[] {
  const candidates = new Set<string>();
  const filePath = document.fileName;

  const muleMainMatch = /^(.*?)[/\\]src[/\\]main[/\\]mule(?:[/\\]|$)/i.exec(filePath);
  if (muleMainMatch?.[1]) {
    candidates.add(path.resolve(muleMainMatch[1], 'src', 'test', 'munit'));
  }

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (workspaceFolder) {
    candidates.add(path.resolve(workspaceFolder.uri.fsPath, 'src', 'test', 'munit'));
  }

  return Array.from(candidates);
}

function collectXmlFilesRecursively(dirPath: string, results: MUnitTestFile[]): void {
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(dirPath)) return;
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectXmlFilesRecursively(fullPath, results);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
      try {
        results.push({ fileName: entry.name, content: fs.readFileSync(fullPath, 'utf8') });
      } catch {
        // Ignore unreadable test files
      }
    }
  }
}

function loadMUnitTestFiles(document: vscode.TextDocument): MUnitTestFile[] {
  const files: MUnitTestFile[] = [];
  for (const dir of getCandidateMUnitDirs(document)) {
    collectXmlFilesRecursively(dir, files);
  }
  return files;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasMUnitExecutionInFiles(flowName: string, munitFiles: MUnitTestFile[]): boolean {
  if (!flowName || munitFiles.length === 0) {
    return false;
  }
  const refRegex = new RegExp(
    `<flow-ref\\s+[^>]*?(?<![\\w:-])name\\s*=\\s*["']${escapeRegExp(flowName)}["']`,
    'i'
  );
  return munitFiles.some((file) => {
    const execBlocks = Array.from(
      file.content.matchAll(/<munit:execution\b[^>]*>([\s\S]*?)<\/munit:execution\s*>/gi)
    );
    return execBlocks.some((b) => refRegex.test(b[1]));
  });
}

function isSingleFlowRefApikitRoute(flowName: string, flowBody: string): boolean {
  if (!/^(get|post|put|patch|delete|head|options):\\/i.test(flowName)) {
    return false;
  }
  const tags = flowBody.match(/<[a-zA-Z][\w:-]*/g) ?? [];
  return tags.length > 0 && tags.every((t) => /^<flow-ref$/i.test(t));
}

function hasAcceptedLogging(
  flowBody: string,
  acceptedFlows: string[],
  appIndex: AppIndex | undefined,
  externalSymbols: ReturnType<typeof getResolvedConfig>['externalSymbols']
): boolean {
  if (LOGGER_REGEX.test(flowBody)) {
    return true;
  }
  const flowRefRegex = /<flow-ref\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = flowRefRegex.exec(flowBody)) !== null) {
    const target = m[1].trim();
    if (acceptedFlows.length > 0 && matchesAnyGlob(target, acceptedFlows)) {
      return true;
    }
    if (appIndex) {
      const localTargets = appIndex.flows.get(target) ?? [];
      if (localTargets.some((t) => t.hasLogger)) {
        return true;
      }
      const depTargets = appIndex.dependencies?.flows.get(target) ?? [];
      if (depTargets.some((d) => d.hasLogger)) {
        return true;
      }
      const prov = resolveAppFlowRef(appIndex, target, externalSymbols);
      if (prov.state === 'declared-external' && /log/i.test(target)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Analyzes a single TextDocument (.xml or .dwl) with strict application isolation and scoped resolution.
 */
export function analyzeDocument(
  document: vscode.TextDocument,
  providedIndex?: WorkspaceIndex
): vscode.Diagnostic[] {
  const cfg = getResolvedConfig(document.uri);
  const index = providedIndex ?? getCachedIndex() ?? undefined;
  const appIndex = getAppIndexForUri(index, document.uri);
  const relPath = cfg.rootPath
    ? path.relative(cfg.rootPath, document.fileName).replace(/\\/g, '/')
    : path.basename(document.fileName);

  if (isScannableDwlDocument(document)) {
    const isApikitWorkspace = appIndex
      ? Array.from(appIndex.flows.values()).some((list) => list.some((f) => f.isApikitMain || f.isApikitRoute))
      : false;
    const rawDiagnostics = analyzeDataWeaveDocument(document, isApikitWorkspace);
    const unsuppressed = filterSuppressedDiagnostics(rawDiagnostics, document.getText(), true);
    return filterBaselinedDiagnostics(document, applyRuleOverrides(unsuppressed, cfg, relPath));
  }

  const rawText = document.getText();
  const maskedText = maskXmlComments(rawText);
  const baseLower = path.basename(document.fileName).toLowerCase();

  // P1.5: Dedicated checks for non-Mule XML files (pom.xml, log4j2.xml)
  if (baseLower === 'pom.xml') {
    const pomDiags = [
      ...checkHardcodedSecrets(document, maskedText, cfg.secretProviders),
      ...checkPomXml(document, maskedText),
    ];
    return filterBaselinedDiagnostics(
      document,
      applyRuleOverrides(filterSuppressedDiagnostics(pomDiags, rawText, false), cfg, relPath)
    );
  }

  if (baseLower === 'log4j2.xml') {
    const logDiags = [
      ...checkHardcodedSecrets(document, maskedText, cfg.secretProviders),
      ...checkLog4jXml(document, maskedText),
    ];
    return filterBaselinedDiagnostics(
      document,
      applyRuleOverrides(filterSuppressedDiagnostics(logDiags, rawText, false), cfg, relPath)
    );
  }

  const diagnostics: vscode.Diagnostic[] = [];
  diagnostics.push(...checkHardcodedSecrets(document, maskedText, cfg.secretProviders));

  // Do not run Mule flow/connector rules on unrelated arbitrary XML documents or MUnit suites
  if (isMUnitDocument(document, maskedText) || !isMuleConfigurationXml(document, maskedText)) {
    const unsuppressed = filterSuppressedDiagnostics(diagnostics, rawText, false);
    return filterBaselinedDiagnostics(document, applyRuleOverrides(unsuppressed, cfg, relPath));
  }

  const flows = extractFlows(maskedText);
  if (flows.length > 0) {
    const munitFiles = appIndex ? [] : loadMUnitTestFiles(document);

    const sameFileFlowInfos: FlowInfo[] = flows.map((f) => {
      const existingList = appIndex?.flows.get(f.name) ?? [];
      const exactExisting = existingList.find(
        (item) => path.resolve(item.uri.fsPath).toLowerCase() === path.resolve(document.fileName).toLowerCase()
      );
      if (exactExisting) {
        return exactExisting;
      }

      const outsideTry = f.body.replace(/<try\b[\s\S]*?<\/try\s*>/gi, ' ');
      const ehRefMatch = /<error-handler\s+[^>]*?(?<![\w:-])ref\s*=\s*["']([^"']+)["']/i.exec(outsideTry);
      const apikitRouterMatch = /<apikit:router\b[^>]*?(?<![\w:-])config-ref\s*=\s*["']([^"']+)["']/i.exec(outsideTry);
      const parsedRoute = parseApikitRouteName(f.name);

      return {
        appRoot: cfg.rootPath ?? '',
        name: f.name,
        kind: 'flow',
        uri: document.uri,
        line: document.positionAt(f.openTagStart).line + 1,
        hasFlowLevelErrorHandler: ERROR_HANDLER_REGEX.test(outsideTry),
        hasTryErrorHandler: /<try\b[\s\S]*?<error-handler/i.test(f.body),
        hasEventSource: EVENT_SOURCE_REGEX.test(outsideTry),
        errorHandlerRef: ehRefMatch?.[1]?.trim(),
        flowRefs: [],
        hasLogger: LOGGER_REGEX.test(outsideTry),
        isApikitRoute: Boolean(parsedRoute),
        apikitConfigRef: parsedRoute?.configRef,
        isApikitMain: /<apikit:router(?=[\s/>])/i.test(outsideTry) || /-main$/i.test(f.name),
        apikitRouterConfigRef: apikitRouterMatch?.[1]?.trim(),
        listenerPaths: [],
      };
    });

    for (let i = 0; i < flows.length; i++) {
      const flow = flows[i];
      const flowInfo = sameFileFlowInfos[i];
      const flowHeaderRange = new vscode.Range(
        document.positionAt(flow.openTagStart),
        document.positionAt(flow.openTagEnd + 1)
      );

      // Rule 2 (MG002 / MG002b): Scope-aware + dependency provenance error handler check
      if (appIndex) {
        const ehResult = evaluateFlowErrorHandling(flowInfo, sameFileFlowInfos, appIndex);
        if (!ehResult.handled) {
          if (ehResult.unresolvedProvenance) {
            const p = ehResult.unresolvedProvenance;
            if (p.state === 'ambiguous') {
              diagnostics.push(
                createDiagnostic(
                  flowHeaderRange,
                  `MuleGuard: Ambiguous error-handler ref "${p.name}" defined in multiple locations`,
                  vscode.DiagnosticSeverity.Warning,
                  RuleCode.UnresolvedErrorHandler
                )
              );
            } else if (p.state === 'unknown') {
              diagnostics.push(
                createDiagnostic(
                  flowHeaderRange,
                  `MuleGuard: error-handler ref "${p.name}" is unresolved (${p.reason ?? 'dependency unavailable'})`,
                  vscode.DiagnosticSeverity.Information,
                  RuleCode.UnresolvedErrorHandler
                )
              );
            } else {
              diagnostics.push(
                createDiagnostic(
                  flowHeaderRange,
                  `MuleGuard: error-handler ref "${p.name}" is not defined in application sources or inspected dependencies`,
                  vscode.DiagnosticSeverity.Warning,
                  RuleCode.UnresolvedErrorHandler
                )
              );
            }
          } else {
            diagnostics.push(
              createDiagnostic(
                flowHeaderRange,
                ehResult.reason
                  ? `MuleGuard: ${ehResult.reason}`
                  : 'MuleGuard: Flow has no flow-level error handler',
                vscode.DiagnosticSeverity.Warning,
                RuleCode.MissingErrorHandler
              )
            );
          }
        }
      } else if (!flowInfo.hasFlowLevelErrorHandler) {
        const isApikitRouteHandled =
          flowInfo.isApikitRoute &&
          sameFileFlowInfos.some((f) => f.isApikitMain && f.hasFlowLevelErrorHandler);
        if (!isApikitRouteHandled) {
          diagnostics.push(
            createDiagnostic(
              flowHeaderRange,
              flowInfo.hasTryErrorHandler
                ? 'MuleGuard: Only <try> contains an error handler; add a flow-level <error-handler>'
                : 'MuleGuard: Flow has no flow-level error handler',
              vscode.DiagnosticSeverity.Warning,
              RuleCode.MissingErrorHandler
            )
          );
        }
      }

      // Rule 3 (MG003): Missing logger
      if (
        !isSingleFlowRefApikitRoute(flow.name, flow.body) &&
        !hasAcceptedLogging(flow.body, cfg.acceptedLoggingFlows, appIndex, cfg.externalSymbols)
      ) {
        diagnostics.push(
          createDiagnostic(
            flowHeaderRange,
            'MuleGuard: Add logger at start of flow',
            vscode.DiagnosticSeverity.Warning,
            RuleCode.MissingLogger
          )
        );
      }

      // Rule 4 (MG004): HTTP listener without payload validation
      const listenerMatch = HTTP_LISTENER_REGEX.exec(flow.body);
      if (listenerMatch && !VALIDATION_REGEX.test(flow.body)) {
        const listenerStart = flow.bodyStart + listenerMatch.index;
        const listenerTagEnd = findTagEnd(maskedText, listenerStart);
        const listenerEnd =
          listenerTagEnd !== -1
            ? listenerTagEnd + 1
            : listenerStart + listenerMatch[0].length;

        diagnostics.push(
          createDiagnostic(
            new vscode.Range(
              document.positionAt(listenerStart),
              document.positionAt(listenerEnd)
            ),
            'MuleGuard: Add validation for incoming payload',
            vscode.DiagnosticSeverity.Information,
            RuleCode.MissingValidation
          )
        );
      }

      // Rule 5 (MG005): Honest MUnit evidence (mocked-only NEVER counts as coverage)
      if (appIndex) {
        const munitEv = evaluateFlowMUnitCoverage(flow.name, appIndex);
        if (!munitEv.covered) {
          const msg =
            munitEv.status === 'mocked-only'
              ? `MuleGuard: Flow '${flow.name}' is only mocked via mock-when, not executed in an MUnit test`
              : 'MuleGuard: No MUnit execution coverage found';
          diagnostics.push(
            createDiagnostic(
              flowHeaderRange,
              msg,
              vscode.DiagnosticSeverity.Warning,
              RuleCode.MissingMUnit
            )
          );
        }
      } else if (!hasMUnitExecutionInFiles(flow.name, munitFiles)) {
        diagnostics.push(
          createDiagnostic(
            flowHeaderRange,
            'MuleGuard: No MUnit execution coverage found',
            vscode.DiagnosticSeverity.Warning,
            RuleCode.MissingMUnit
          )
        );
      }
    }
  }

  const isApikitFile =
    /<apikit:router(?=[\s/>])/i.test(maskedText) ||
    flows.some((f) => /^(get|post|put|patch|delete|head|options):\\/i.test(f.name));
  diagnostics.push(...analyzeDataWeaveInXml(document, maskedText, isApikitFile));
  diagnostics.push(...analyzeCostIssues(document, maskedText));
  diagnostics.push(...analyzeBestPractices(document, maskedText, flows, index, cfg));

  const unsuppressed = filterSuppressedDiagnostics(diagnostics, rawText, false);
  return filterBaselinedDiagnostics(document, applyRuleOverrides(unsuppressed, cfg, relPath));
}

export function scanDocument(
  document: vscode.TextDocument,
  collection: vscode.DiagnosticCollection,
  index?: WorkspaceIndex
): void {
  if (!isEnabled()) {
    collection.delete(document.uri);
    return;
  }

  if (!isScannableDocument(document)) {
    collection.delete(document.uri);
    return;
  }

  const diagnostics = analyzeDocument(document, index);
  collection.set(document.uri, diagnostics);
}

export function countTotalIssues(collection: vscode.DiagnosticCollection): number {
  let total = 0;
  collection.forEach((_uri, diagnostics) => {
    total += diagnostics.length;
  });
  return total;
}

export interface WorkspaceScanSummary {
  filesScanned: number;
  totalIssues: number;
  cancelled?: boolean;
  errors: string[];
}

/**
 * Scans eligible XML and DWL files across MuleSoft application roots with cancellation support.
 */
export async function scanWorkspace(
  collection: vscode.DiagnosticCollection,
  token?: vscode.CancellationToken
): Promise<WorkspaceScanSummary> {
  if (!isEnabled()) {
    collection.clear();
    return { filesScanned: 0, totalIssues: 0, errors: [] };
  }

  collection.clear();
  const index = await buildIndex();
  const errors: string[] = [];
  for (const app of index.apps.values()) {
    errors.push(...app.scanErrors);
  }

  const cfg = getResolvedConfig();
  const excludeGlob = buildWorkspaceExcludeGlob(cfg.exclude) || WORKSPACE_EXCLUDE_GLOB;
  const uris = await vscode.workspace.findFiles('**/*.{xml,dwl}', excludeGlob);

  let filesScanned = 0;
  for (const uri of uris) {
    if (token?.isCancellationRequested) {
      return {
        filesScanned,
        totalIssues: countTotalIssues(collection),
        cancelled: true,
        errors,
      };
    }

    try {
      const document = await vscode.workspace.openTextDocument(uri);
      if (isScannableDocument(document)) {
        const diagnostics = analyzeDocument(document, index);
        collection.set(document.uri, diagnostics);
        filesScanned++;
      }
    } catch (err) {
      errors.push(`Scan failed for ${uri.fsPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    filesScanned,
    totalIssues: countTotalIssues(collection),
    errors,
  };
}
