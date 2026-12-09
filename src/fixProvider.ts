import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getResolvedConfig } from './config';
import { inferDataWeaveDefaultType } from './dataweaveChecker';
import {
  MULEGUARD_SOURCE,
  MuleFlow,
  RuleCode,
  analyzeDocument,
  extractFlows,
  findTagEnd,
  maskXmlComments,
} from './diagnostics';

export interface SecretPropertyEntry {
  key: string;
  value: string;
}

export interface FixAllResult {
  fixesApplied: number;
  secureYamlUpdated: boolean;
  abortedBecauseModified?: boolean;
  cancelled?: boolean;
  previewFiles?: string[];
}

const SECRET_ATTR_VALUE_REGEX = /^([a-zA-Z_][\w-]*)\s*=\s*(["'])([\s\S]*)\2$/;
const EVENT_SOURCE_TAG_REGEX =
  /^(?:http:listener|scheduler|jms:listener|vm:listener|file:listener|sftp:listener|ftp:listener|salesforce:subscribe-topic-listener)$/i;
const DEBUG_LEVEL_ATTR_REGEX = /\blevel\s*=\s*(["'])DEBUG\1/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolves the target src/main/resources/secure.yaml path for a given Mule document.
 */
export function resolveSecureYamlPath(document: vscode.TextDocument): string {
  const filePath = document.fileName;
  const muleMainMatch = /^(.*?)[/\\]src[/\\]main[/\\]mule(?:[/\\]|$)/i.exec(filePath);
  if (muleMainMatch?.[1]) {
    return path.resolve(muleMainMatch[1], 'src', 'main', 'resources', 'secure.yaml');
  }

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (workspaceFolder) {
    return path.resolve(
      workspaceFolder.uri.fsPath,
      'src',
      'main',
      'resources',
      'secure.yaml'
    );
  }

  return path.resolve(path.dirname(filePath), 'src', 'main', 'resources', 'secure.yaml');
}

/**
 * Normalizes XML attribute names (e.g. client_secret, client-secret) into canonical property keys.
 */
export function normalizeSecretKey(attrName: string): string {
  const normalized = attrName.trim().toLowerCase();
  if (normalized === 'password') {
    return 'password';
  }
  if (
    normalized === 'clientsecret' ||
    normalized === 'client_secret' ||
    normalized === 'client-secret'
  ) {
    return 'clientSecret';
  }
  if (
    normalized === 'clientid' ||
    normalized === 'client_id' ||
    normalized === 'client-id'
  ) {
    return 'clientId';
  }
  return attrName.trim();
}

function sanitizeKeySegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'config';
}

/**
 * Derives a unique connector-scoped property key (e.g. `db.orders_db.password`, `http.crm_api.clientSecret`)
 * so multiple connectors never collide on generic names like `password`.
 */
export function deriveConnectorSecretKey(
  maskedXmlText: string,
  matchOffset: number,
  attrName: string,
  usedKeys?: Set<string>
): string {
  const canonicalAttr = normalizeSecretKey(attrName);
  const before = maskedXmlText.slice(0, Math.max(0, matchOffset));

  // Find the innermost enclosing or immediately containing opening XML tag around matchOffset
  const lastOpenIdx = before.lastIndexOf('<');
  let connectorPrefix = 'mule';
  let connectorName = '';

  if (lastOpenIdx !== -1) {
    const tagEnd = findTagEnd(maskedXmlText, lastOpenIdx);
    const currentTag = maskedXmlText.slice(
      lastOpenIdx,
      tagEnd !== -1 ? tagEnd + 1 : Math.min(maskedXmlText.length, matchOffset + 120)
    );
    const tagMatch = /^<([a-zA-Z][\w-]*)(?::([a-zA-Z][\w-]*))?/.exec(currentTag);
    if (tagMatch?.[1]) {
      connectorPrefix = sanitizeKeySegment(tagMatch[1]);
    }
    const localNameMatch =
      /(?<![\w:-])(?:config-ref|name)\s*=\s*["']([^"']+)["']/i.exec(currentTag) ??
      /\bdoc:name\s*=\s*["']([^"']+)["']/i.exec(currentTag);
    if (localNameMatch?.[1]) {
      connectorName = sanitizeKeySegment(localNameMatch[1]);
    }
  }

  // If the inner connection tag did not carry a name (e.g. <db:my-sql-connection>), walk up to parent *-config
  if (!connectorName) {
    const configMatches = Array.from(
      before.matchAll(/<([a-zA-Z][\w-]*:[\w-]*config)\b[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["']/gi)
    );
    if (configMatches.length > 0) {
      const nearest = configMatches[configMatches.length - 1];
      const prefix = nearest[1].split(':')[0];
      connectorPrefix = sanitizeKeySegment(prefix);
      connectorName = sanitizeKeySegment(nearest[2]);
    }
  }

  const baseKey = connectorName
    ? `${connectorPrefix}.${connectorName}.${canonicalAttr}`
    : `${connectorPrefix}.${canonicalAttr}`;

  if (!usedKeys) {
    return baseKey;
  }

  let candidate = baseKey;
  let counter = 2;
  while (usedKeys.has(candidate)) {
    candidate = `${baseKey}_${counter}`;
    counter++;
  }
  usedKeys.add(candidate);
  return candidate;
}

/**
 * Checks whether the XML text (or sibling Mule XMLs in the same app) declares <secure-properties:config>.
 */
export function hasSecurePropertiesConfig(xmlText: string, appDir?: string): boolean {
  if (/<secure-properties:config\b/i.test(xmlText)) {
    return true;
  }
  if (appDir && fs.existsSync(appDir)) {
    try {
      for (const entry of fs.readdirSync(appDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
          const content = fs.readFileSync(path.join(appDir, entry.name), 'utf8');
          if (/<secure-properties:config\b/i.test(maskXmlComments(content))) {
            return true;
          }
        }
      }
    } catch {
      // ignore disk read errors
    }
  }
  return false;
}

function formatYamlDoubleQuotedValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Validates basic YAML structural sanity before editing so MuleGuard refuses
 * to rewrite malformed or tab-corrupted configuration files.
 */
export function validateYamlStructure(content: string): string | undefined {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') {
      continue;
    }
    if (/^\t+/.test(raw)) {
      return `Line ${i + 1}: tab indentation is not allowed in YAML.`;
    }
    // Check quote balance outside trailing comment
    let inSingle = false;
    let inDouble = false;
    for (let c = 0; c < raw.length; c++) {
      const ch = raw[c];
      if (ch === '\\' && inDouble) {
        c++;
        continue;
      }
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === '#' && !inSingle && !inDouble) break;
    }
    if (inSingle || inDouble) {
      return `Line ${i + 1}: unterminated quoted string in YAML.`;
    }
  }
  return undefined;
}

/**
 * Safely inserts placeholder entries into a YAML file while preserving existing YAML hierarchy
 * and never overwriting existing encrypted `![...]` values. Throws if input YAML is malformed.
 */
export function upsertSecureYamlContent(
  existingContent: string,
  entries: SecretPropertyEntry[]
): string {
  const syntaxErr = validateYamlStructure(existingContent);
  if (syntaxErr) {
    throw new Error(`Refusing to modify malformed YAML: ${syntaxErr}`);
  }
  const hasContent = existingContent.trim().length > 0;
  const lines = hasContent
    ? existingContent.replace(/\r\n/g, '\n').split('\n')
    : ['# MuleGuard Secure Properties (encrypt values locally using Mule Secure Properties Tool before committing)'];

  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  for (const entry of entries) {
    const segments = entry.key.split('.').filter(Boolean);
    if (segments.length === 0) {
      continue;
    }

    const placeholderValue = entry.value.trim()
      ? `"${formatYamlDoubleQuotedValue(entry.value)}"`
      : '""';

    if (segments.length === 1) {
      const leafKey = segments[0];
      const topRegex = new RegExp(`^${escapeRegExp(leafKey)}\\s*:(.*)$`);
      const idx = lines.findIndex((l) => topRegex.test(l));
      if (idx !== -1) {
        const valPart = topRegex.exec(lines[idx])?.[1] ?? '';
        // Preserve already encrypted values ![...]
        if (/!\[[^\]]*\]/.test(valPart)) {
          continue;
        }
        lines[idx] = `${leafKey}: ${placeholderValue} # TODO: replace with encrypted value ![...]`;
      } else {
        lines.push(`${leafKey}: ${placeholderValue} # TODO: replace with encrypted value ![...]`);
      }
      continue;
    }

    // Hierarchical dotted keys: preserve nested indentation cleanly
    let parentIndent = -2;
    let searchStart = 0;
    let searchEnd = lines.length;

    for (let s = 0; s < segments.length - 1; s++) {
      const seg = segments[s];
      const expectedIndent = parentIndent + 2;
      const segRegex = new RegExp(`^(\\s*)${escapeRegExp(seg)}\\s*:\\s*(?:#.*)?$`);
      let foundIdx = -1;

      for (let i = searchStart; i < searchEnd; i++) {
        const m = segRegex.exec(lines[i]);
        if (m && m[1].length >= expectedIndent) {
          foundIdx = i;
          parentIndent = m[1].length;
          break;
        }
      }

      if (foundIdx === -1) {
        const indentStr = ' '.repeat(Math.max(0, expectedIndent));
        lines.splice(searchEnd, 0, `${indentStr}${seg}:`);
        parentIndent = expectedIndent;
        searchStart = searchEnd + 1;
        searchEnd = lines.length;
      } else {
        searchStart = foundIdx + 1;
        // Bound child block until indent drops back to <= parentIndent
        let nextEnd = lines.length;
        for (let i = searchStart; i < lines.length; i++) {
          const ln = lines[i];
          if (!ln.trim() || ln.trim().startsWith('#')) {
            continue;
          }
          const indentLen = (/^(\s*)/.exec(ln)?.[1] ?? '').length;
          if (indentLen <= parentIndent) {
            nextEnd = i;
            break;
          }
        }
        searchEnd = nextEnd;
      }
    }

    const leaf = segments[segments.length - 1];
    const leafIndent = ' '.repeat(parentIndent + 2);
    const leafRegex = new RegExp(`^\\s*${escapeRegExp(leaf)}\\s*:(.*)$`);
    let existingLeafIdx = -1;
    for (let i = searchStart; i < searchEnd; i++) {
      const ln = lines[i];
      const indentLen = (/^(\s*)/.exec(ln)?.[1] ?? '').length;
      if (indentLen === parentIndent + 2 && leafRegex.test(ln)) {
        existingLeafIdx = i;
        break;
      }
    }

    if (existingLeafIdx !== -1) {
      const valPart = leafRegex.exec(lines[existingLeafIdx])?.[1] ?? '';
      if (/!\[[^\]]*\]/.test(valPart)) {
        continue; // Preserve existing encrypted value
      }
      lines[existingLeafIdx] = `${leafIndent}${leaf}: ${placeholderValue} # TODO: replace with encrypted value ![...]`;
    } else {
      lines.splice(
        searchEnd,
        0,
        `${leafIndent}${leaf}: ${placeholderValue} # TODO: replace with encrypted value ![...]`
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export function tryUpsertSecureYamlContent(
  existingContent: string,
  entries: SecretPropertyEntry[]
): { ok: boolean; content?: string; error?: string } {
  try {
    return { ok: true, content: upsertSecureYamlContent(existingContent, entries) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function getLineIndent(document: vscode.TextDocument, offset: number): string {
  const pos = document.positionAt(offset);
  const lineText = document.lineAt(pos.line).text;
  return /^(\s*)/.exec(lineText)?.[1] ?? '';
}

function findFlowForDiagnostic(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic,
  flows: MuleFlow[]
): MuleFlow | undefined {
  const diagStartOffset = document.offsetAt(diagnostic.range.start);
  return flows.find(
    (flow) =>
      diagStartOffset >= flow.openTagStart && diagStartOffset <= flow.openTagEnd + 1
  );
}

function buildErrorHandlerInsertion(
  document: vscode.TextDocument,
  flow: MuleFlow
): { position: vscode.Position; text: string } {
  const flowIndent = getLineIndent(document, flow.openTagStart);
  const childIndent = `${flowIndent}  `;
  const closePos = document.positionAt(flow.bodyEnd);
  const closeLinePrefix = document
    .lineAt(closePos.line)
    .text.slice(0, closePos.character);

  const blockLines = [
    `${childIndent}<error-handler>`,
    `${childIndent}  <on-error-propagate enableNotifications="true" logException="true">`,
    `${childIndent}    <logger level="ERROR" message='#["Error in flow: " ++ (error.description default "Unknown error")]' />`,
    `${childIndent}  </on-error-propagate>`,
    `${childIndent}</error-handler>`,
  ];

  if (/^\s*$/.test(closeLinePrefix)) {
    return {
      position: new vscode.Position(closePos.line, 0),
      text: `${blockLines.join('\n')}\n`,
    };
  }

  return {
    position: closePos,
    text: `\n${blockLines.join('\n')}\n${flowIndent}`,
  };
}

function buildLoggerInsertion(
  document: vscode.TextDocument,
  flow: MuleFlow,
  maskedText: string
): { position: vscode.Position; text: string } {
  const flowIndent = getLineIndent(document, flow.openTagStart);
  const childIndent = `${flowIndent}  `;
  const loggerSnippet = `\n${childIndent}<logger level="INFO" message="Flow started" />`;

  const firstTagMatch = /^\s*<([a-zA-Z_][\w:-]*)(?=[\s/>])/i.exec(flow.body);
  if (firstTagMatch && EVENT_SOURCE_TAG_REGEX.test(firstTagMatch[1])) {
    const tagName = firstTagMatch[1];
    const eventSourceStart = flow.bodyStart + flow.body.indexOf('<');
    const eventSourceTagEnd = findTagEnd(maskedText, eventSourceStart);

    if (eventSourceTagEnd !== -1) {
      let insertOffset = eventSourceTagEnd + 1;

      if (maskedText[eventSourceTagEnd - 1] !== '/') {
        const closeTagRegex = new RegExp(`</${escapeRegExp(tagName)}\\s*>`, 'i');
        const remainingBody = maskedText.slice(eventSourceTagEnd + 1, flow.bodyEnd);
        const closeMatch = closeTagRegex.exec(remainingBody);
        if (closeMatch) {
          insertOffset =
            eventSourceTagEnd + 1 + closeMatch.index + closeMatch[0].length;
        }
      }

      return {
        position: document.positionAt(insertOffset),
        text: loggerSnippet,
      };
    }
  }

  return {
    position: document.positionAt(flow.openTagEnd + 1),
    text: loggerSnippet,
  };
}

/**
 * Safe credential externalization Quick Fix:
 * Replaces the attribute with a unique connector-scoped `${secure::<key>}` placeholder
 * without copying plaintext secrets into YAML files automatically or calling it encryption.
 */
function createSecretFixAction(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic,
  maskedText: string,
  usedKeys: Set<string>
): vscode.CodeAction | undefined {
  const rawAttr = document.getText(diagnostic.range);
  const match = SECRET_ATTR_VALUE_REGEX.exec(rawAttr);
  if (!match) {
    return undefined;
  }

  const attrName = match[1];
  const quote = match[2];
  const offset = document.offsetAt(diagnostic.range.start);
  const key = deriveConnectorSecretKey(maskedText, offset, attrName, usedKeys);

  const action = new vscode.CodeAction(
    `MuleGuard: Externalize attribute to placeholder \${secure::${key}}`,
    vscode.CodeActionKind.QuickFix
  );
  action.isPreferred = true;
  action.diagnostics = [diagnostic];

  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    document.uri,
    diagnostic.range,
    `${attrName}=${quote}\${secure::${key}}${quote}`
  );
  action.edit = edit;

  const appDir = path.dirname(document.fileName);
  const hasProvider = hasSecurePropertiesConfig(maskedText, appDir);
  if (!hasProvider) {
    action.command = {
      command: 'muleguard.notifySecureProviderSetup',
      title: 'Remind to configure secure-properties provider',
      arguments: [key],
    };
  }
  return action;
}

function createDataWeaveNullSafetyActions(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic
): vscode.CodeAction[] {
  const expr = document.getText(diagnostic.range);
  const lineText = document.lineAt(diagnostic.range.start.line).text;
  const inferredType = inferDataWeaveDefaultType(expr, lineText);

  const stringAction = new vscode.CodeAction(
    'MuleGuard (Semantic Change): Add " default \'\'" (String) — verify business null semantics',
    vscode.CodeActionKind.QuickFix
  );
  stringAction.diagnostics = [diagnostic];
  const stringEdit = new vscode.WorkspaceEdit();
  stringEdit.insert(document.uri, diagnostic.range.end, " default ''");
  stringAction.edit = stringEdit;

  const numberAction = new vscode.CodeAction(
    'MuleGuard (Semantic Change): Add " default 0" (Number) — verify business null semantics',
    vscode.CodeActionKind.QuickFix
  );
  numberAction.diagnostics = [diagnostic];
  const numberEdit = new vscode.WorkspaceEdit();
  numberEdit.insert(document.uri, diagnostic.range.end, ' default 0');
  numberAction.edit = numberEdit;

  return inferredType === 'number'
    ? [numberAction, stringAction]
    : [stringAction, numberAction];
}

function createDebugLoggerActions(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic
): vscode.CodeAction[] {
  const actions: vscode.CodeAction[] = [];
  const tagText = document.getText(diagnostic.range);
  const levelMatch = DEBUG_LEVEL_ATTR_REGEX.exec(tagText);

  if (levelMatch) {
    const levelStartOffset =
      document.offsetAt(diagnostic.range.start) + levelMatch.index;
    const levelEndOffset = levelStartOffset + levelMatch[0].length;
    const quote = levelMatch[1];

    const changeAction = new vscode.CodeAction(
      'MuleGuard (Log Volume Change): Change logger level from DEBUG to INFO',
      vscode.CodeActionKind.QuickFix
    );
    changeAction.diagnostics = [diagnostic];
    const changeEdit = new vscode.WorkspaceEdit();
    changeEdit.replace(
      document.uri,
      new vscode.Range(
        document.positionAt(levelStartOffset),
        document.positionAt(levelEndOffset)
      ),
      `level=${quote}INFO${quote}`
    );
    changeAction.edit = changeEdit;
    actions.push(changeAction);
  }

  const removeAction = new vscode.CodeAction(
    'MuleGuard: Remove DEBUG logger',
    vscode.CodeActionKind.QuickFix
  );
  removeAction.diagnostics = [diagnostic];
  const removeEdit = new vscode.WorkspaceEdit();
  const startLine = document.lineAt(diagnostic.range.start.line);
  if (
    diagnostic.range.start.line === diagnostic.range.end.line &&
    startLine.text.trim() === tagText.trim()
  ) {
    removeEdit.delete(document.uri, startLine.rangeIncludingLineBreak);
  } else {
    removeEdit.delete(document.uri, diagnostic.range);
  }
  removeAction.edit = removeEdit;
  actions.push(removeAction);

  return actions;
}

/**
 * Provides Quick Fixes for MuleGuard security, reliability, and DataWeave diagnostics.
 */
export class MuleGuardFixProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
  ];

  public provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const muleGuardDiagnostics = context.diagnostics.filter(
      (diag) => diag.source === MULEGUARD_SOURCE
    );
    if (muleGuardDiagnostics.length === 0) {
      return [];
    }

    const rawText = document.getText();
    const maskedText = maskXmlComments(rawText);
    const needsFlowLookup = muleGuardDiagnostics.some(
      (diag) =>
        diag.code === RuleCode.MissingErrorHandler ||
        diag.code === RuleCode.MissingLogger
    );
    const flows = needsFlowLookup ? extractFlows(maskedText) : [];
    const actions: vscode.CodeAction[] = [];
    const usedSecretKeys = new Set<string>();

    for (const diagnostic of muleGuardDiagnostics) {
      switch (diagnostic.code) {
        case RuleCode.HardcodedSecret: {
          const action = createSecretFixAction(
            document,
            diagnostic,
            maskedText,
            usedSecretKeys
          );
          if (action) {
            actions.push(action);
          }
          break;
        }
        case RuleCode.MissingErrorHandler: {
          const flow = findFlowForDiagnostic(document, diagnostic, flows);
          if (flow) {
            const action = new vscode.CodeAction(
              'MuleGuard: Insert <error-handler> at end of flow',
              vscode.CodeActionKind.QuickFix
            );
            action.isPreferred = true;
            action.diagnostics = [diagnostic];
            const insertion = buildErrorHandlerInsertion(document, flow);
            const edit = new vscode.WorkspaceEdit();
            edit.insert(document.uri, insertion.position, insertion.text);
            action.edit = edit;
            actions.push(action);
          }
          break;
        }
        case RuleCode.MissingLogger: {
          const flow = findFlowForDiagnostic(document, diagnostic, flows);
          if (flow) {
            const action = new vscode.CodeAction(
              'MuleGuard: Insert <logger> at start of flow',
              vscode.CodeActionKind.QuickFix
            );
            action.isPreferred = true;
            action.diagnostics = [diagnostic];
            const insertion = buildLoggerInsertion(document, flow, maskedText);
            const edit = new vscode.WorkspaceEdit();
            edit.insert(document.uri, insertion.position, insertion.text);
            action.edit = edit;
            actions.push(action);
          }
          break;
        }
        case RuleCode.DataWeaveNullSafety: {
          actions.push(...createDataWeaveNullSafetyActions(document, diagnostic));
          break;
        }
        case RuleCode.DebugLogger: {
          actions.push(...createDebugLoggerActions(document, diagnostic));
          break;
        }
        default:
          break;
      }

      // Phase A: Opt-in AI explanation action for every MuleGuard diagnostic
      const explainAction = new vscode.CodeAction(
        `MuleGuard AI: Explain ${String(diagnostic.code ?? 'finding')} (Opt-In)`,
        vscode.CodeActionKind.QuickFix
      );
      explainAction.diagnostics = [diagnostic];
      explainAction.command = {
        command: 'muleguard.ai.explainFinding',
        title: 'Explain finding with MuleGuard AI',
        arguments: [{ document, diagnostic }],
      };
      actions.push(explainAction);
    }

    return actions;
  }
}

function isApikitRouteFlowName(flowName: string): boolean {
  return /^(get|post|put|patch|delete|head|options):\\/i.test(flowName);
}

interface PlannedDocumentFixes {
  document: vscode.TextDocument;
  initialVersion: number;
  fixesApplied: number;
  editDescriptions: string[];
  textEdits: vscode.TextEdit[];
  previewText: string;
  externalizedKeys: string[];
}

function planSafeDocumentFixes(document: vscode.TextDocument): PlannedDocumentFixes | null {
  const diagnostics = analyzeDocument(document);
  if (diagnostics.length === 0) {
    return null;
  }

  const rawText = document.getText();
  const maskedText = maskXmlComments(rawText);
  const flows = extractFlows(maskedText);
  const fixedErrorHandlerFlows = new Set<number>();
  const fixedLoggerFlows = new Set<number>();
  const usedSecretKeys = new Set<string>();
  const textEdits: vscode.TextEdit[] = [];
  const editDescriptions: string[] = [];
  const externalizedKeys: string[] = [];
  let fixesApplied = 0;

  for (const diagnostic of diagnostics) {
    switch (diagnostic.code) {
      case RuleCode.HardcodedSecret: {
        const rawAttr = document.getText(diagnostic.range);
        const match = SECRET_ATTR_VALUE_REGEX.exec(rawAttr);
        if (match) {
          const attrName = match[1];
          const quote = match[2];
          const offset = document.offsetAt(diagnostic.range.start);
          const key = deriveConnectorSecretKey(maskedText, offset, attrName, usedSecretKeys);
          const newText = `${attrName}=${quote}\${secure::${key}}${quote}`;
          textEdits.push(vscode.TextEdit.replace(diagnostic.range, newText));
          editDescriptions.push(
            `Line ${diagnostic.range.start.line + 1} [MG001]: Externalize ${attrName} -> \${secure::${key}}`
          );
          externalizedKeys.push(key);
          fixesApplied++;
        }
        break;
      }
      case RuleCode.MissingErrorHandler: {
        const flow = findFlowForDiagnostic(document, diagnostic, flows);
        if (flow && !isApikitRouteFlowName(flow.name) && !fixedErrorHandlerFlows.has(flow.openTagStart)) {
          fixedErrorHandlerFlows.add(flow.openTagStart);
          const insertion = buildErrorHandlerInsertion(document, flow);
          textEdits.push(vscode.TextEdit.insert(insertion.position, insertion.text));
          editDescriptions.push(
            `Line ${insertion.position.line + 1} [MG002]: Insert <error-handler> in flow '${flow.name}'`
          );
          fixesApplied++;
        }
        break;
      }
      case RuleCode.MissingLogger: {
        const flow = findFlowForDiagnostic(document, diagnostic, flows);
        if (flow && !isApikitRouteFlowName(flow.name) && !fixedLoggerFlows.has(flow.openTagStart)) {
          fixedLoggerFlows.add(flow.openTagStart);
          const insertion = buildLoggerInsertion(document, flow, maskedText);
          textEdits.push(vscode.TextEdit.insert(insertion.position, insertion.text));
          editDescriptions.push(
            `Line ${insertion.position.line + 1} [MG003]: Insert INFO <logger> in flow '${flow.name}'`
          );
          fixesApplied++;
        }
        break;
      }
      // P0.3: Do NOT auto-apply heuristic semantic changes (MG006 default or MG008 DEBUG -> INFO) in batch Fix All.
      default:
        break;
    }
  }

  if (fixesApplied === 0) {
    return null;
  }

  let previewText = rawText;
  const sorted = [...textEdits].sort(
    (a, b) => document.offsetAt(b.range.start) - document.offsetAt(a.range.start)
  );
  for (const te of sorted) {
    const s = document.offsetAt(te.range.start);
    const e = document.offsetAt(te.range.end);
    previewText = previewText.slice(0, s) + te.newText + previewText.slice(e);
  }

  return {
    document,
    initialVersion: document.version,
    fixesApplied,
    editDescriptions,
    textEdits,
    previewText,
    externalizedKeys,
  };
}

/**
 * Applies safe structural/placeholder fixes across a single document, always requiring
 * preview & confirmation by default and revalidating document.version before applying edits.
 */
export async function fixAllInDocument(
  document: vscode.TextDocument,
  previewAndConfirm = true
): Promise<FixAllResult> {
  const plan = planSafeDocumentFixes(document);
  if (!plan) {
    return { fixesApplied: 0, secureYamlUpdated: false };
  }

  if (previewAndConfirm) {
    const previewDoc = await vscode.workspace.openTextDocument({
      content: plan.previewText,
      language: document.languageId,
    });
    await vscode.commands.executeCommand(
      'vscode.diff',
      document.uri,
      previewDoc.uri,
      `MuleGuard Fix All Preview: ${path.basename(document.fileName)} (${plan.fixesApplied} fixes)`
    );
    const choice = await vscode.window.showInformationMessage(
      `Apply ${plan.fixesApplied} non-heuristic MuleGuard fix(es) to ${path.basename(document.fileName)}? (MG006 defaults and MG008 log promotions require manual review.)`,
      { modal: true },
      'Apply Fixes'
    );
    if (choice !== 'Apply Fixes') {
      return { fixesApplied: 0, secureYamlUpdated: false, cancelled: true };
    }
  }

  // Revalidate document version immediately before applying edit
  if (document.version !== plan.initialVersion) {
    void vscode.window.showWarningMessage(
      `MuleGuard Fix All aborted: ${path.basename(document.fileName)} was modified during preview.`
    );
    return { fixesApplied: 0, secureYamlUpdated: false, abortedBecauseModified: true };
  }

  const edit = new vscode.WorkspaceEdit();
  for (const te of plan.textEdits) {
    edit.replace(document.uri, te.range, te.newText);
  }

  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    return { fixesApplied: 0, secureYamlUpdated: false };
  }

  return {
    fixesApplied: plan.fixesApplied,
    secureYamlUpdated: false,
    previewFiles: [document.fileName],
  };
}

/**
 * Safe multi-file Fix All with complete preview summary, explicit confirmation,
 * cancellation handling, and strict document version validation before atomic apply.
 */
export async function fixAllAcrossDocuments(
  documents: vscode.TextDocument[],
  previewAndConfirm = true
): Promise<FixAllResult> {
  const plans: PlannedDocumentFixes[] = [];
  for (const doc of documents) {
    const plan = planSafeDocumentFixes(doc);
    if (plan) {
      plans.push(plan);
    }
  }

  if (plans.length === 0) {
    return { fixesApplied: 0, secureYamlUpdated: false, previewFiles: [] };
  }

  const totalFixes = plans.reduce((acc, p) => acc + p.fixesApplied, 0);
  const previewFiles = plans.map((p) => p.document.fileName);

  if (previewAndConfirm) {
    const previewMarkdown = [
      '# MuleGuard Multi-File Fix All Preview',
      '',
      `**Files Affected:** ${plans.length}  `,
      `**Total Safe Fixes:** ${totalFixes}  `,
      '',
      '> Heuristic semantic edits (`MG006` `default` values and `MG008` `DEBUG` level promotions) are intentionally excluded from batch Fix All. Secret attributes are externalized to unique `${secure::...}` placeholders without writing plaintext secrets into YAML files.',
      '',
      ...plans.flatMap((p) => [
        `## ${path.basename(p.document.fileName)} (\`${p.document.fileName}\`)`,
        ...p.editDescriptions.map((d) => `- ${d}`),
        '',
      ]),
    ].join('\n');

    const previewDoc = await vscode.workspace.openTextDocument({
      content: previewMarkdown,
      language: 'markdown',
    });
    await vscode.window.showTextDocument(previewDoc, { preview: true });

    if (plans.length === 1) {
      const p0 = plans[0];
      const diffDoc = await vscode.workspace.openTextDocument({
        content: p0.previewText,
        language: p0.document.languageId,
      });
      await vscode.commands.executeCommand(
        'vscode.diff',
        p0.document.uri,
        diffDoc.uri,
        `MuleGuard Fix All Preview: ${path.basename(p0.document.fileName)}`
      );
    }

    const choice = await vscode.window.showInformationMessage(
      `Apply ${totalFixes} safe MuleGuard fix(es) across ${plans.length} file(s)?`,
      { modal: true },
      'Apply All Fixes'
    );
    if (choice !== 'Apply All Fixes') {
      return { fixesApplied: 0, secureYamlUpdated: false, cancelled: true, previewFiles };
    }
  }

  // Revalidate ALL document versions before applying atomic workspace edit
  for (const plan of plans) {
    if (plan.document.version !== plan.initialVersion) {
      void vscode.window.showWarningMessage(
        `MuleGuard Fix All aborted: ${path.basename(plan.document.fileName)} changed during preview. No files were modified.`
      );
      return {
        fixesApplied: 0,
        secureYamlUpdated: false,
        abortedBecauseModified: true,
        previewFiles,
      };
    }
  }

  const cfg = getResolvedConfig(plans[0].document.uri);
  void cfg;

  const atomicEdit = new vscode.WorkspaceEdit();
  for (const plan of plans) {
    for (const te of plan.textEdits) {
      atomicEdit.replace(plan.document.uri, te.range, te.newText);
    }
  }

  const applied = await vscode.workspace.applyEdit(atomicEdit);
  if (!applied) {
    return { fixesApplied: 0, secureYamlUpdated: false, previewFiles };
  }

  return {
    fixesApplied: totalFixes,
    secureYamlUpdated: false,
    previewFiles,
  };
}
