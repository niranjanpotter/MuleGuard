import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  AiRuntimeConfig,
  clearStoredAiApiKey,
  getAiConfig,
  getStoredAiApiKey,
  storeAiApiKey,
  validateAiEndpointUrl,
} from './aiConfig';
import { AiExplanationPanel, AiPanelViewState } from './aiPanel';
import { AiTransportFn, defaultHttpAiTransport } from './aiProvider';
import { buildUntrustedRepoSystemPrompt, prepareSanitizedAiContext } from './aiRedactor';
import { runCodeReview } from '../codeReviewEngine';
import { analyzeDocument } from '../diagnostics';
import { redactSecretText } from '../types';
import {
  evaluateFlowMUnitCoverage,
  getAppIndexForUri,
  getCachedIndex,
} from '../workspaceIndex';

export interface AiAdvisoryObservation {
  title: string;
  detail: string;
  ruleId?: string;
  assumptions?: string;
  suggestedTest?: string;
  line?: number;
  severity: 'ADVISORY';
}

export interface AiStructuredResponse {
  summary: string;
  verifiedFacts: string[];
  advisoryObservations: AiAdvisoryObservation[];
  unresolvedDependencies: string[];
  proposedReplacement?: string;
  testSkeletonXml?: string;
  model: string;
  cacheHit: boolean;
  redactionsApplied: number;
  truncated: boolean;
}

export interface AiRequestPreview {
  actionKind: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  providerType: string;
  endpointUrl: string;
  model: string;
  sanitizedContext: string;
  redactionsApplied: number;
  truncated: boolean;
}

export interface AiServiceOptions {
  secrets?: vscode.SecretStorage;
  transport?: AiTransportFn;
  confirmRequest?: (preview: AiRequestPreview) => Promise<boolean>;
  confirmApplyFix?: (diffSummary: {
    filePath: string;
    originalSnippet: string;
    proposedSnippet: string;
    validationWarnings: string[];
  }) => Promise<boolean>;
  apiKeyOverride?: string;
  bypassCache?: boolean;
  cancellationToken?: vscode.CancellationToken;
  existingFindings?: Array<{ ruleId?: string; message: string; line: number }>;
}

export interface ExtractedCodeContext {
  resolved: boolean;
  reason?: string;
  text: string;
  startLine: number;
  endLine: number;
  range?: vscode.Range;
  kind: 'selection' | 'dwl-expression' | 'dataweave-cdata' | 'xml-snippet';
}

const AI_PROMPT_VERSION = 'v1.2.1';
const aiResultCache = new Map<string, AiStructuredResponse>();

/**
 * Extracts same-file DataWeave header declarations (`%dw`, `output`, `input`, `var`, `fun`, `type`, `ns`, `import`)
 * and lists unresolved `import` module references so selection reviews and explanations retain local definitions.
 */
function extractDwlHeaderAndImports(fullText: string): {
  headerText: string;
  unresolvedImports: string[];
} {
  const lines = fullText.split(/\r?\n/);
  const sepIdx = lines.findIndex((l) => l.trim() === '---');
  const headerLines = sepIdx >= 0 ? lines.slice(0, sepIdx) : lines.filter((l) => /^\s*(%dw|output|input|var|fun|type|ns|import)\b/.test(l));
  const unresolvedImports: string[] = [];
  for (const line of headerLines) {
    const imp = /^\s*import\s+(.+)$/.exec(line.trim());
    if (imp) {
      const target = imp[1].trim();
      if (!/\bdw::/i.test(target)) {
        unresolvedImports.push(`Unresolved DataWeave import: ${target}`);
      }
    }
  }
  return {
    headerText: headerLines.join('\n').trim(),
    unresolvedImports,
  };
}

/**
 * Extracts the COMPLETE DataWeave transformation (never truncating to a single selected field):
 * - For `.dwl` files: returns the entire file including all header declarations (`fun`, `var`, `type`, `import`) and body.
 * - For XML files: returns the complete enclosing `<ee:transform>` or `<ee:set-payload|set-variable|set-attributes>` block.
 */
export function extractFullTransformationContext(
  document: vscode.TextDocument,
  position: vscode.Position
): ExtractedCodeContext {
  const fullText = document.getText();
  const ext = path.extname(document.fileName).toLowerCase();
  const isDwl = document.languageId === 'dataweave' || document.languageId === 'data-weave' || document.languageId === 'dwl' || ext === '.dwl';
  const isXml = document.languageId === 'xml' || document.languageId === 'mule-xml' || ext === '.xml';

  if (isDwl) {
    const lastLineIdx = Math.max(0, document.lineCount - 1);
    const range = new vscode.Range(0, 0, lastLineIdx, document.lineAt(lastLineIdx).text.length);
    return {
      resolved: true,
      text: fullText,
      startLine: 1,
      endLine: document.lineCount,
      range,
      kind: 'dwl-expression',
    };
  }

  if (isXml) {
    const cursorOffset = document.offsetAt(position);
    const transformRx = /<(ee:(?:transform|set-payload|set-variable|set-attributes))\b[^>]*>[\s\S]*?<\/\1>/g;
    let m: RegExpExecArray | null;
    while ((m = transformRx.exec(fullText)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (cursorOffset >= start && cursorOffset <= end) {
        const startPos = document.positionAt(start);
        const endPos = document.positionAt(end);
        return {
          resolved: true,
          text: m[0],
          startLine: startPos.line + 1,
          endLine: endPos.line + 1,
          range: new vscode.Range(startPos, endPos),
          kind: 'dataweave-cdata',
        };
      }
    }
    return {
      resolved: false,
      reason: 'Place the cursor inside an <ee:transform> or DataWeave block to explain the full transformation.',
      text: '',
      startLine: position.line + 1,
      endLine: position.line + 1,
      kind: 'dataweave-cdata',
    };
  }

  return {
    resolved: false,
    reason: 'Open a .dwl file or place the cursor inside an XML DataWeave transformation.',
    text: '',
    startLine: position.line + 1,
    endLine: position.line + 1,
    kind: 'selection',
  };
}

export function clearAiCache(): void {
  aiResultCache.clear();
}

export function getAiCacheSize(): number {
  return aiResultCache.size;
}

/**
 * Extracts either the explicit user selection or the minimal enclosing DataWeave/XML
 * expression around the cursor. Never silently falls back to sending an entire large file.
 */
export function extractDataWeaveContextAtCursor(
  document: vscode.TextDocument,
  position: vscode.Position,
  selection?: vscode.Selection
): ExtractedCodeContext {
  if (selection && !selection.isEmpty) {
    const selectedText = document.getText(selection);
    return {
      resolved: true,
      text: selectedText,
      startLine: selection.start.line + 1,
      endLine: selection.end.line + 1,
      range: new vscode.Range(selection.start, selection.end),
      kind: 'selection',
    };
  }

  const fullText = document.getText();
  const ext = path.extname(document.fileName).toLowerCase();
  const isDwl = document.languageId === 'dataweave' || document.languageId === 'data-weave' || document.languageId === 'dwl' || ext === '.dwl';
  const isXml = document.languageId === 'xml' || document.languageId === 'mule-xml' || ext === '.xml';

  if (isXml) {
    const cursorOffset = document.offsetAt(position);
    // Find enclosing DataWeave tag (<ee:set-payload>, <ee:set-variable>, <ee:set-attributes>, <ee:transform>)
    const eeTagRx = /<(ee:(?:set-payload|set-variable|set-attributes|transform))\b[^>]*>[\s\S]*?<\/\1>/g;
    let match: RegExpExecArray | null;
    while ((match = eeTagRx.exec(fullText)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (cursorOffset >= start && cursorOffset <= end) {
        // Prefer inner CDATA block if cursor is inside it
        const cdataRx = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
        let cdataMatch: RegExpExecArray | null;
        while ((cdataMatch = cdataRx.exec(match[0])) !== null) {
          const cStart = start + cdataMatch.index + '<![CDATA['.length;
          const cEnd = start + cdataMatch.index + cdataMatch[0].length - ']]>'.length;
          if (cursorOffset >= start + cdataMatch.index && cursorOffset <= start + cdataMatch.index + cdataMatch[0].length) {
            const startPos = document.positionAt(cStart);
            const endPos = document.positionAt(cEnd);
            return {
              resolved: true,
              text: cdataMatch[1].trim(),
              startLine: startPos.line + 1,
              endLine: endPos.line + 1,
              range: new vscode.Range(startPos, endPos),
              kind: 'dataweave-cdata',
            };
          }
        }
        const startPos = document.positionAt(start);
        const endPos = document.positionAt(end);
        return {
          resolved: true,
          text: match[0],
          startLine: startPos.line + 1,
          endLine: endPos.line + 1,
          range: new vscode.Range(startPos, endPos),
          kind: 'dataweave-cdata',
        };
      }
    }

    // Fallback for XML: enclosing processor element (<flow-ref .../>, <http:request ...>...</http:request>, etc.)
    const lines = fullText.split(/\r?\n/);
    const lineIdx = Math.min(position.line, Math.max(0, lines.length - 1));
    const currentLine = lines[lineIdx] ?? '';
    const trimmed = currentLine.trim();
    if (trimmed.startsWith('<') && !trimmed.startsWith('</')) {
      const tagMatch = /^<([A-Za-z0-9_:-]+)/.exec(trimmed);
      if (tagMatch) {
        const tag = tagMatch[1];
        if (trimmed.endsWith('/>')) {
          const range = new vscode.Range(lineIdx, 0, lineIdx, currentLine.length);
          return {
            resolved: true,
            text: currentLine,
            startLine: lineIdx + 1,
            endLine: lineIdx + 1,
            range,
            kind: 'xml-snippet',
          };
        }
        const closeTag = `</${tag}>`;
        let endIdx = lineIdx;
        while (endIdx < Math.min(lines.length - 1, lineIdx + 40)) {
          if (lines[endIdx].includes(closeTag)) break;
          endIdx++;
        }
        if (lines[endIdx]?.includes(closeTag)) {
          const range = new vscode.Range(lineIdx, 0, endIdx, lines[endIdx].length);
          return {
            resolved: true,
            text: lines.slice(lineIdx, endIdx + 1).join('\n'),
            startLine: lineIdx + 1,
            endLine: endIdx + 1,
            range,
            kind: 'xml-snippet',
          };
        }
      }
    }

    return {
      resolved: false,
      reason: 'Could not identify an enclosing DataWeave or XML block at the cursor. Select the exact snippet you want to inspect.',
      text: '',
      startLine: position.line + 1,
      endLine: position.line + 1,
      kind: 'xml-snippet',
    };
  }

  if (isDwl) {
    const lines = fullText.split(/\r?\n/);
    const sepLine = lines.findIndex((l) => l.trim() === '---');
    const cursorLine = position.line;

    if (sepLine >= 0 && cursorLine <= sepLine) {
      // Header section: extract contiguous directive/function declaration around cursor
      let start = cursorLine;
      while (start > 0 && !/^(%dw|output|input|var|fun|type|ns|import)\b/.test(lines[start].trim())) {
        start--;
      }
      let end = cursorLine;
      while (
        end + 1 < sepLine &&
        !/^(%dw|output|input|var|fun|type|ns|import)\b/.test(lines[end + 1].trim())
      ) {
        end++;
      }
      const range = new vscode.Range(start, 0, end, lines[end].length);
      return {
        resolved: true,
        text: lines.slice(start, end + 1).join('\n'),
        startLine: start + 1,
        endLine: end + 1,
        range,
        kind: 'dwl-expression',
      };
    }

    const bodyStart = sepLine >= 0 ? sepLine + 1 : 0;
    const bodyLines = lines.slice(bodyStart);
    if (bodyLines.length <= 60) {
      const start = Math.min(bodyStart, Math.max(0, lines.length - 1));
      const end = Math.max(start, lines.length - 1);
      const range = new vscode.Range(start, 0, end, lines[end].length);
      return {
        resolved: true,
        text: lines.slice(start, end + 1).join('\n'),
        startLine: start + 1,
        endLine: end + 1,
        range,
        kind: 'dwl-expression',
      };
    }

    // Large .dwl: take a bounded local expression block around balanced braces or +-15 lines
    const start = Math.max(bodyStart, cursorLine - 12);
    const end = Math.min(lines.length - 1, cursorLine + 12);
    const range = new vscode.Range(start, 0, end, lines[end].length);
    return {
      resolved: true,
      text: lines.slice(start, end + 1).join('\n'),
      startLine: start + 1,
      endLine: end + 1,
      range,
      kind: 'dwl-expression',
    };
  }

  return {
    resolved: false,
    reason: 'Select a code snippet to analyze with MuleGuard AI.',
    text: '',
    startLine: position.line + 1,
    endLine: position.line + 1,
    kind: 'selection',
  };
}

function parseJsonFromModelText(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function deduplicateAiObservations(
  observations: AiAdvisoryObservation[],
  existingFindings: Array<{ ruleId?: string; message: string; line: number }>
): AiAdvisoryObservation[] {
  return observations.filter((obs) => {
    const obsLine = obs.line ?? -1;
    const obsTitle = obs.title.toLowerCase();
    for (const det of existingFindings) {
      if (obs.ruleId && det.ruleId && obs.ruleId === det.ruleId && (obsLine < 0 || obsLine === det.line)) {
        return false;
      }
      if (det.line === obsLine && det.message.toLowerCase().includes(obsTitle.slice(0, 24))) {
        return false;
      }
    }
    return true;
  });
}

function makeVirtualDocumentForSnippet(
  filePath: string,
  languageId: string,
  content: string
): vscode.TextDocument {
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

function diagnosticListToSummaries(
  diags: vscode.Diagnostic[]
): Array<{ ruleId: string; message: string; line: number }> {
  return diags.map((d) => ({
    ruleId: String(d.code ?? 'MG'),
    message: d.message,
    line: d.range.start.line + 1,
  }));
}

function validateProposedSnippet(
  document: vscode.TextDocument,
  range: vscode.Range,
  proposedSnippet: string
): string[] {
  const warnings: string[] = [];
  const trimmed = proposedSnippet.trim();
  if (!trimmed) {
    warnings.push('Proposed replacement is empty.');
    return warnings;
  }

  const ext = path.extname(document.fileName).toLowerCase();
  if (ext === '.xml') {
    const opens = (trimmed.match(/<([A-Za-z0-9_:-]+)(?:\s|>)/g) ?? []).length;
    const selfCloses = (trimmed.match(/\/>/g) ?? []).length;
    const closes = (trimmed.match(/<\/[A-Za-z0-9_:-]+>/g) ?? []).length;
    if (opens - selfCloses !== closes) {
      warnings.push(
        `XML tag balance check flagged potential mismatch (open=${opens - selfCloses}, close=${closes}). Review diff carefully before applying.`
      );
    }
  }

  // Re-run deterministic diagnostics against full document with replacement spliced in
  const before = document.getText(new vscode.Range(new vscode.Position(0, 0), range.start));
  const after = document.getText(
    new vscode.Range(range.end, new vscode.Position(document.lineCount, 0))
  );
  const candidateFull = `${before}${proposedSnippet}${after}`;
  const virtualDoc = makeVirtualDocumentForSnippet(document.uri.fsPath, document.languageId, candidateFull);
  const candidateFindings = diagnosticListToSummaries(analyzeDocument(virtualDoc));
  if (candidateFindings.length > 0) {
    warnings.push(
      `Deterministic scan on proposed edit still flags ${candidateFindings.length} finding(s), e.g. ${candidateFindings[0].ruleId}: ${candidateFindings[0].message}`
    );
  }
  return warnings;
}

async function defaultConfirmDialog(preview: AiRequestPreview, fullUserPrompt: string): Promise<boolean> {
  // Open full redacted request preview document so the user can inspect destination and complete outbound content
  try {
    const previewDoc = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: [
        '# MuleGuard AI Outbound Request Preview (Review Before Sending)',
        '',
        `> Automated credential redaction applied (${preview.redactionsApplied} match group(s)), but always review the text below before approving transmission.`,
        '',
        `- **Action:** ${preview.actionKind}`,
        `- **Provider:** ${preview.providerType}`,
        `- **Destination Endpoint:** \`${preview.endpointUrl}\``,
        `- **Model:** \`${preview.model}\``,
        `- **Characters:** ${fullUserPrompt.length}${preview.truncated ? ' (truncated to context budget)' : ''}`,
        '',
        '## Complete Outbound Payload',
        '```text',
        fullUserPrompt,
        '```',
      ].join('\n'),
    });
    await vscode.window.showTextDocument(previewDoc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
  } catch {
    // Non-fatal in headless test environments
  }

  const choice = await vscode.window.showInformationMessage(
    `MuleGuard AI (${preview.actionKind}) will send ${fullUserPrompt.length} characters (${preview.redactionsApplied} redaction(s)${preview.truncated ? ', truncated' : ''}) to ${preview.endpointUrl} (${preview.model}). Review the opened preview before sending.`,
    { modal: true },
    'Send Request',
    'Cancel'
  );
  return choice === 'Send Request';
}

async function ensureAiReady(
  config: AiRuntimeConfig,
  options: AiServiceOptions
): Promise<{ apiKey?: string } | null> {
  if (!config.enabled) {
    const action = await vscode.window.showWarningMessage(
      'MuleGuard AI assistance is disabled by default (`muleguard.ai.enabled = false`). Enable and configure a provider first?',
      'Configure AI Provider',
      'Cancel'
    );
    if (action === 'Configure AI Provider' && options.secrets) {
      await configureAiProvider(options.secrets);
      const updated = getAiConfig();
      if (!updated.enabled) return null;
    } else {
      return null;
    }
  }

  const endpointErr = validateAiEndpointUrl(config.endpointUrl, config.providerType);
  if (endpointErr) {
    void vscode.window.showErrorMessage(`MuleGuard AI blocked request: ${endpointErr}`);
    return null;
  }

  let apiKey = options.apiKeyOverride;
  if (!apiKey && options.secrets) {
    apiKey = await getStoredAiApiKey(options.secrets, config);
  }
  if (!apiKey && config.providerType !== 'ollama') {
    const action = await vscode.window.showWarningMessage(
      `No API key stored in VS Code SecretStorage for ${config.providerType} (${config.endpointUrl}).`,
      'Set API Key',
      'Cancel'
    );
    if (action === 'Set API Key' && options.secrets) {
      const entered = await vscode.window.showInputBox({
        prompt: `Enter API key for ${config.endpointUrl} (stored per endpoint in VS Code SecretStorage)`,
        password: true,
        ignoreFocusOut: true,
      });
      if (!entered) return null;
      await storeAiApiKey(options.secrets, entered, config);
      apiKey = entered.trim();
    } else {
      return null;
    }
  }

  return { apiKey };
}

async function executeSanitizedAiAction(params: {
  actionKind: string;
  title: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  rawSnippet: string;
  verifiedFacts: string[];
  unresolvedDependencies: string[];
  taskInstruction: string;
  scopeUri?: vscode.Uri;
  options?: AiServiceOptions;
}): Promise<AiStructuredResponse | null> {
  const options = params.options ?? {};
  const config = getAiConfig(params.scopeUri);
  const ready = await ensureAiReady(config, options);
  if (!ready) return null;

  const redacted = prepareSanitizedAiContext(params.rawSnippet, config.maxContextChars);
  const preview: AiRequestPreview = {
    actionKind: params.actionKind,
    filePath: params.filePath,
    startLine: params.startLine,
    endLine: params.endLine,
    providerType: config.providerType,
    endpointUrl: config.endpointUrl,
    model: config.model,
    sanitizedContext: redacted.sanitizedContext,
    redactionsApplied: redacted.redactionsApplied,
    truncated: redacted.truncated,
  };

  // Assemble complete outbound userPrompt BEFORE preview so preview matches exact transmitted text
  const userPrompt = redactSecretText(
    [
      `Action: ${params.actionKind}`,
      `VerifiedDeterministicFacts:\n${params.verifiedFacts.map((f) => `- ${redactSecretText(f)}`).join('\n') || '- None'}`,
      `UnresolvedOrUnknownDependencies:\n${params.unresolvedDependencies.map((u) => `- ${redactSecretText(u)}`).join('\n') || '- None'}`,
      `<UNTRUSTED_REPO_CONTENT>\n${redacted.sanitizedContext}\n</UNTRUSTED_REPO_CONTENT>`,
    ].join('\n\n')
  );

  const cacheKey = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        promptVersion: AI_PROMPT_VERSION,
        actionKind: params.actionKind,
        provider: config.providerType,
        endpointUrl: config.endpointUrl,
        model: config.model,
        filePath: params.filePath ?? '',
        startLine: params.startLine ?? 0,
        endLine: params.endLine ?? 0,
        userPrompt,
      })
    )
    .digest('hex');

  if (!options.bypassCache && aiResultCache.has(cacheKey)) {
    const cached = { ...aiResultCache.get(cacheKey)!, cacheHit: true };
    renderAiResultToPanel(params, cached);
    return cached;
  }

  const confirmed = options.confirmRequest
    ? await options.confirmRequest({ ...preview, sanitizedContext: userPrompt })
    : await defaultConfirmDialog(preview, userPrompt);

  if (!confirmed) {
    return null;
  }

  const cts = new vscode.CancellationTokenSource();
  if (options.cancellationToken?.isCancellationRequested) {
    cts.cancel();
    cts.dispose();
    throw new Error('Aborted: AI request cancelled before dispatch.');
  }
  const externalCancel = options.cancellationToken?.onCancellationRequested(() => cts.cancel());
  const transport = options.transport ?? defaultHttpAiTransport;

  renderAiResultToPanel(params, {
    summary: 'Waiting for AI response...',
    verifiedFacts: params.verifiedFacts,
    advisoryObservations: [],
    unresolvedDependencies: params.unresolvedDependencies,
    model: config.model,
    cacheHit: false,
    redactionsApplied: redacted.redactionsApplied,
    truncated: redacted.truncated,
  }, true, () => cts.cancel());

  const systemPrompt = buildUntrustedRepoSystemPrompt(
    [
      params.taskInstruction,
      'Return valid JSON matching this schema:',
      '{',
      '  "summary": "short factual explanation",',
      '  "advisoryObservations": [',
      '    { "title": "string", "detail": "string", "ruleId": "optional", "assumptions": "optional", "suggestedTest": "optional", "line": 12 }',
      '  ],',
      '  "proposedReplacement": "optional code string only when explicitly asked to propose a fix",',
      '  "testSkeletonXml": "optional MUnit XML skeleton string only when explicitly asked for tests"',
      '}',
      'If there are no new observations beyond VerifiedDeterministicFacts, set advisoryObservations to [].',
    ].join('\n')
  );

  try {
    const completion = await transport({
      systemPrompt,
      userPrompt,
      config,
      apiKey: ready.apiKey,
      cancellationToken: cts.token,
    });

    if (cts.token.isCancellationRequested) {
      throw new Error('AI request cancelled.');
    }

    const parsed = parseJsonFromModelText(completion.text);
    const rawObservations: AiAdvisoryObservation[] = Array.isArray(parsed?.advisoryObservations)
      ? (parsed!.advisoryObservations as Array<Record<string, unknown>>).map((item) => ({
          title: redactSecretText(String(item.title ?? 'Advisory Observation')),
          detail: redactSecretText(String(item.detail ?? '')),
          ruleId: item.ruleId ? String(item.ruleId) : undefined,
          assumptions: item.assumptions ? redactSecretText(String(item.assumptions)) : undefined,
          suggestedTest: item.suggestedTest ? redactSecretText(String(item.suggestedTest)) : undefined,
          line: typeof item.line === 'number' ? item.line : undefined,
          severity: 'ADVISORY',
        }))
      : [];

    const deduped = deduplicateAiObservations(rawObservations, options.existingFindings ?? []);
    const result: AiStructuredResponse = {
      summary: redactSecretText(
        parsed?.summary ? String(parsed.summary) : completion.text.slice(0, 1200)
      ),
      verifiedFacts: params.verifiedFacts.map((f) => redactSecretText(f)),
      advisoryObservations: deduped,
      unresolvedDependencies: params.unresolvedDependencies,
      proposedReplacement:
        typeof parsed?.proposedReplacement === 'string' ? parsed.proposedReplacement : undefined,
      testSkeletonXml:
        typeof parsed?.testSkeletonXml === 'string' ? parsed.testSkeletonXml : undefined,
      model: completion.model,
      cacheHit: false,
      redactionsApplied: redacted.redactionsApplied,
      truncated: redacted.truncated,
    };

    aiResultCache.set(cacheKey, result);
    renderAiResultToPanel(params, result, false, () => cts.cancel());
    return result;
  } finally {
    externalCancel?.dispose();
    cts.dispose();
  }
}

function renderAiResultToPanel(
  params: {
    actionKind: string;
    title: string;
    filePath?: string;
    startLine?: number;
    endLine?: number;
  },
  result: AiStructuredResponse,
  loading = false,
  onCancel?: () => void
): void {
  if (typeof vscode.window.createWebviewPanel !== 'function') {
    return;
  }
  const viewState: AiPanelViewState = {
    title: params.title,
    actionKind: params.actionKind,
    filePath: params.filePath,
    startLine: params.startLine,
    endLine: params.endLine,
    model: result.model,
    cacheHit: result.cacheHit,
    stale: false,
    loading,
    summary: result.summary,
    verifiedFacts: result.verifiedFacts,
    advisoryObservations: result.advisoryObservations,
    unresolvedDependencies: result.unresolvedDependencies,
  };

  AiExplanationPanel.createOrShow(viewState, {
    onCancel,
    onClearCache: () => {
      clearAiCache();
      vscode.window.showInformationMessage('MuleGuard AI session cache cleared.');
    },
  });
}

export async function configureAiProvider(secrets: vscode.SecretStorage): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('muleguard');
  const current = getAiConfig();

  const choice = await vscode.window.showQuickPick(
    [
      {
        label: current.enabled ? '$(check) Disable MuleGuard AI' : '$(sparkle) Enable MuleGuard AI',
        description: `Currently ${current.enabled ? 'enabled' : 'disabled'}`,
        action: 'toggle',
      },
      {
        label: '$(cloud) Select Provider Type',
        description: `Current: ${current.providerType}`,
        action: 'provider',
      },
      {
        label: '$(globe) Set Endpoint URL & Model',
        description: `${current.endpointUrl} (${current.model})`,
        action: 'endpoint',
      },
      {
        label: '$(key) Store API Key in SecretStorage',
        description: 'Encrypted OS keychain storage scoped per provider & endpoint',
        action: 'setKey',
      },
      {
        label: '$(trash) Clear Stored API Key',
        description: 'Remove API key from SecretStorage',
        action: 'clearKey',
      },
      {
        label: '$(beaker) Test AI Connection (Synthetic Prompt)',
        description: 'Send a fixed non-project synthetic health-check prompt',
        action: 'testConnection',
      },
    ],
    { placeHolder: 'Configure MuleGuard AI Assistance (Opt-In)' }
  );

  if (!choice) return;
  if (choice.action === 'toggle') {
    await cfg.update('ai.enabled', !current.enabled, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(
      `MuleGuard AI is now ${!current.enabled ? 'enabled' : 'disabled'}.`
    );
  } else if (choice.action === 'provider') {
    const p = await vscode.window.showQuickPick(['openai-compatible', 'ollama', 'custom'], {
      placeHolder: 'Select AI provider protocol',
    });
    if (p) {
      await cfg.update('ai.provider', p, vscode.ConfigurationTarget.Global);
    }
  } else if (choice.action === 'endpoint') {
    const endpoint = await vscode.window.showInputBox({
      prompt: 'Enter AI endpoint URL',
      value: current.endpointUrl,
    });
    if (endpoint) {
      await cfg.update('ai.endpointUrl', endpoint.trim(), vscode.ConfigurationTarget.Global);
    }
    const model = await vscode.window.showInputBox({
      prompt: 'Enter AI model identifier',
      value: current.model,
    });
    if (model) {
      await cfg.update('ai.model', model.trim(), vscode.ConfigurationTarget.Global);
    }
  } else if (choice.action === 'setKey') {
    const key = await vscode.window.showInputBox({
      prompt: 'Enter AI provider API key (stored per endpoint in SecretStorage, never settings.json)',
      password: true,
      ignoreFocusOut: true,
    });
    if (key) {
      await storeAiApiKey(secrets, key, current);
      vscode.window.showInformationMessage(`MuleGuard AI API key stored securely for ${current.providerType} (${current.endpointUrl}).`);
    }
  } else if (choice.action === 'clearKey') {
    await clearStoredAiApiKey(secrets, current);
    vscode.window.showInformationMessage(`MuleGuard AI API key removed from SecretStorage for ${current.endpointUrl}.`);
  } else if (choice.action === 'testConnection') {
    const res = await testAiConnection(secrets);
    if (res.ok) {
      vscode.window.showInformationMessage(res.message);
    } else {
      vscode.window.showErrorMessage(res.message);
    }
  }
}

/**
 * Tests the configured AI provider with a fixed synthetic prompt containing zero project source.
 */
export async function testAiConnection(
  secrets: vscode.SecretStorage,
  options: AiServiceOptions = {}
): Promise<{ ok: boolean; model?: string; message: string }> {
  const config = getAiConfig();
  const endpointErr = validateAiEndpointUrl(config.endpointUrl, config.providerType);
  if (endpointErr) {
    return { ok: false, message: `MuleGuard AI connection test blocked: ${endpointErr}` };
  }

  let apiKey = options.apiKeyOverride;
  if (!apiKey) {
    apiKey = await getStoredAiApiKey(secrets, config);
  }
  if (!apiKey && config.providerType !== 'ollama') {
    return {
      ok: false,
      message: `No API key stored in VS Code SecretStorage for ${config.providerType} (${config.endpointUrl}).`,
    };
  }

  const transport = options.transport ?? defaultHttpAiTransport;
  try {
    const resp = await transport({
      systemPrompt: 'You are a connectivity health-check responder. Reply concisely.',
      userPrompt: 'Synthetic MuleGuard connection test (no project code): reply with OK.',
      config,
      apiKey,
      cancellationToken: options.cancellationToken,
    });
    return {
      ok: true,
      model: resp.model,
      message: `MuleGuard AI connection succeeded: ${config.providerType} (${resp.model}) at ${config.endpointUrl}.`,
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const safe = redactSecretText(apiKey ? raw.split(apiKey).join('[REDACTED]') : raw);
    return {
      ok: false,
      message: `MuleGuard AI connection test failed: ${safe}`,
    };
  }
}

export async function explainFindingWithAi(
  document: vscode.TextDocument,
  diagnostic: { message: string; code?: string | number; range: vscode.Range },
  options: AiServiceOptions = {}
): Promise<AiStructuredResponse | null> {
  const startLine = Math.max(0, diagnostic.range.start.line - 8);
  const endLine = Math.min(document.lineCount - 1, diagnostic.range.end.line + 8);
  const snippetRange = new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).text.length);
  const snippet = document.getText(snippetRange);
  const ruleCode = String(diagnostic.code ?? 'MG');

  const appIndex = getAppIndexForUri(getCachedIndex() ?? undefined, document.uri);
  const unresolvedDeps = appIndex?.dependencies
    ? appIndex.dependencies.unavailableDependencies.map(
        (d) => `${d.artifact}:${d.version} (${d.reason})`
      )
    : [];

  return executeSanitizedAiAction({
    actionKind: 'Explain Finding',
    title: `${ruleCode} Explanation`,
    filePath: document.uri.fsPath,
    startLine: startLine + 1,
    endLine: endLine + 1,
    rawSnippet: snippet,
    verifiedFacts: [
      `Deterministic rule ${ruleCode} triggered at line ${diagnostic.range.start.line + 1}: ${diagnostic.message}`,
    ],
    unresolvedDependencies: unresolvedDeps,
    taskInstruction:
      'Explain why this MuleGuard finding matters for Mule runtime behavior, common pitfalls, and manual verification steps.',
    scopeUri: document.uri,
    options: {
      ...options,
      existingFindings: [
        ...(options.existingFindings ?? []),
        { ruleId: ruleCode, message: diagnostic.message, line: diagnostic.range.start.line + 1 },
      ],
    },
  });
}

export async function explainSelectionWithAi(
  document: vscode.TextDocument,
  selection: vscode.Selection,
  options: AiServiceOptions = {}
): Promise<AiStructuredResponse | null> {
  if (selection.isEmpty) {
    vscode.window.showInformationMessage('Select a Mule XML or DataWeave snippet before running AI Explain Selection.');
    return null;
  }

  const text = document.getText(selection);
  const fullText = document.getText();
  const isDwl =
    document.languageId === 'dataweave' ||
    document.languageId === 'data-weave' ||
    document.languageId === 'dwl' ||
    document.fileName.toLowerCase().endsWith('.dwl');
  const dwlMeta = isDwl ? extractDwlHeaderAndImports(fullText) : { headerText: '', unresolvedImports: [] };
  const snippetWithDefs =
    dwlMeta.headerText && !text.includes(dwlMeta.headerText)
      ? `// Same-file declarations:\n${dwlMeta.headerText}\n---\n// Selected snippet:\n${text}`
      : text;

  return executeSanitizedAiAction({
    actionKind: 'Explain Selection',
    title: `${path.basename(document.fileName)}:${selection.start.line + 1}`,
    filePath: document.uri.fsPath,
    startLine: selection.start.line + 1,
    endLine: selection.end.line + 1,
    rawSnippet: snippetWithDefs,
    verifiedFacts: [
      `Action: Explain Selection`,
      `Selected span: lines ${selection.start.line + 1}-${selection.end.line + 1}`,
    ],
    unresolvedDependencies: dwlMeta.unresolvedImports,
    taskInstruction:
      'Explain clearly what this selected Mule XML or DataWeave snippet does, its inputs/outputs, assumptions, and potential edge cases.',
    scopeUri: document.uri,
    options,
  });
}

export async function reviewSelectionWithAi(
  document: vscode.TextDocument,
  selection: vscode.Selection,
  options: AiServiceOptions = {}
): Promise<AiStructuredResponse | null> {
  if (selection.isEmpty) {
    vscode.window.showInformationMessage('Select a Mule XML flow or DataWeave block before running AI Review Selection.');
    return null;
  }

  const text = document.getText(selection);
  const fullText = document.getText();
  const isDwl = document.languageId === 'dataweave' || document.languageId === 'data-weave' || document.languageId === 'dwl' || document.fileName.toLowerCase().endsWith('.dwl');
  const dwlMeta = isDwl ? extractDwlHeaderAndImports(fullText) : { headerText: '', unresolvedImports: [] };
  const snippetWithDefs =
    dwlMeta.headerText && !text.includes(dwlMeta.headerText)
      ? `// Same-file declarations:\n${dwlMeta.headerText}\n---\n// Selected expression:\n${text}`
      : text;
  const detFindings = diagnosticListToSummaries(analyzeDocument(document)).filter(
    (f) => f.line >= selection.start.line + 1 && f.line <= selection.end.line + 1
  );

  return executeSanitizedAiAction({
    actionKind: 'Review Selection',
    title: path.basename(document.fileName),
    filePath: document.uri.fsPath,
    startLine: selection.start.line + 1,
    endLine: selection.end.line + 1,
    rawSnippet: snippetWithDefs,
    verifiedFacts: detFindings.map((f) => `[${f.ruleId}] line ${f.line}: ${f.message}`),
    unresolvedDependencies: dwlMeta.unresolvedImports,
    taskInstruction:
      'Review this selected Mule/DataWeave snippet strictly for issues NOT already listed in VerifiedDeterministicFacts. If none exist, return advisoryObservations: []. Never repeat deterministic findings.',
    scopeUri: document.uri,
    options: {
      ...options,
      existingFindings: [
        ...(options.existingFindings ?? []),
        ...detFindings.map((f) => ({ ruleId: f.ruleId, message: f.message, line: f.line })),
      ],
    },
  });
}

export async function explainContextWithAi(
  document: vscode.TextDocument,
  position: vscode.Position,
  selection?: vscode.Selection,
  options: AiServiceOptions = {}
): Promise<AiStructuredResponse | null> {
  const ctx = extractDataWeaveContextAtCursor(document, position, selection);
  if (!ctx.resolved) {
    vscode.window.showInformationMessage(
      ctx.reason ?? 'Select a DataWeave or XML block to explain with AI.'
    );
    return null;
  }

  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.uri.toString() === document.uri.toString() && ctx.range) {
    editor.selection = new vscode.Selection(ctx.range.start, ctx.range.end);
  }

  return executeSanitizedAiAction({
    actionKind: 'Explain Context At Cursor',
    title: `${path.basename(document.fileName)}:${ctx.startLine}`,
    filePath: document.uri.fsPath,
    startLine: ctx.startLine,
    endLine: ctx.endLine,
    rawSnippet: ctx.text,
    verifiedFacts: [
      `Context type: ${ctx.kind}`,
      `Resolved span: lines ${ctx.startLine}-${ctx.endLine}`,
    ],
    unresolvedDependencies: [],
    taskInstruction:
      'Explain clearly what this expression or processor does, input assumptions, edge cases (null/empty/array coercion), and failure modes.',
    scopeUri: document.uri,
    options,
  });
}

export async function explainTransformationWithAi(
  document: vscode.TextDocument,
  position: vscode.Position,
  _selection?: vscode.Selection,
  options: AiServiceOptions = {}
): Promise<AiStructuredResponse | null> {
  const ctx = extractFullTransformationContext(document, position);
  if (!ctx.resolved) {
    vscode.window.showInformationMessage(
      ctx.reason ?? 'Open a DataWeave file or place the cursor inside an XML transformation block.'
    );
    return null;
  }

  const dwlMeta = extractDwlHeaderAndImports(ctx.text);

  return executeSanitizedAiAction({
    actionKind: 'Explain Full DataWeave Transformation',
    title: `Full DW Transform (${path.basename(document.fileName)}:${ctx.startLine}-${ctx.endLine})`,
    filePath: document.uri.fsPath,
    startLine: ctx.startLine,
    endLine: ctx.endLine,
    rawSnippet: ctx.text,
    verifiedFacts: [
      `Full transformation lines ${ctx.startLine}-${ctx.endLine} (${ctx.kind})`,
      'Static analysis only — DataWeave runtime was not executed.',
    ],
    unresolvedDependencies: dwlMeta.unresolvedImports,
    taskInstruction:
      'Explain all field mappings, helper functions, type coercions, null-safety hazards, and suggest concrete edge-case payload tests for the complete transformation.',
    scopeUri: document.uri,
    options,
  });
}

export async function proposeAiFixWithPreview(
  document: vscode.TextDocument,
  range: vscode.Range,
  options: AiServiceOptions = {}
): Promise<{
  applied: boolean;
  abortedBecauseModified?: boolean;
  proposedSnippet?: string;
  validationWarnings: string[];
}> {
  const initialVersion = document.version;
  const originalSnippet = document.getText(range);
  const detFindings = diagnosticListToSummaries(analyzeDocument(document)).filter(
    (f) => f.line >= range.start.line + 1 && f.line <= range.end.line + 1
  );

  const response = await executeSanitizedAiAction({
    actionKind: 'Propose Fix (Preview Only)',
    title: `Proposed Fix (${path.basename(document.fileName)})`,
    filePath: document.uri.fsPath,
    startLine: range.start.line + 1,
    endLine: range.end.line + 1,
    rawSnippet: originalSnippet,
    verifiedFacts: detFindings.map((f) => `[${f.ruleId}] line ${f.line}: ${f.message}`),
    unresolvedDependencies: [],
    taskInstruction:
      'Propose a minimal safe fix in `proposedReplacement` matching the exact snippet boundaries. Never invent hardcoded secrets or disable rules.',
    scopeUri: document.uri,
    options,
  });

  if (!response?.proposedReplacement) {
    return { applied: false, validationWarnings: ['No proposed replacement returned by AI.'] };
  }

  // Reject stale proposal if document changed while awaiting AI completion
  if (document.version !== initialVersion || document.getText(range) !== originalSnippet) {
    void vscode.window.showWarningMessage(
      `MuleGuard AI proposal aborted: ${path.basename(document.fileName)} changed while generating the fix. No edits were applied.`
    );
    return {
      applied: false,
      abortedBecauseModified: true,
      proposedSnippet: response.proposedReplacement,
      validationWarnings: ['Source document changed during AI request; proposal rejected to preserve concurrent edits.'],
    };
  }

  const proposedSnippet = response.proposedReplacement;
  const validationWarnings = validateProposedSnippet(document, range, proposedSnippet);

  let confirmed = false;
  if (options.confirmApplyFix) {
    confirmed = await options.confirmApplyFix({
      filePath: document.uri.fsPath,
      originalSnippet,
      proposedSnippet,
      validationWarnings,
    });
  } else {
    // Open complete side-by-side diff before requesting user confirmation
    try {
      const before = document.getText(new vscode.Range(new vscode.Position(0, 0), range.start));
      const after = document.getText(
        new vscode.Range(range.end, new vscode.Position(document.lineCount, 0))
      );
      const proposedFullDoc = await vscode.workspace.openTextDocument({
        content: `${before}${proposedSnippet}${after}`,
        language: document.languageId,
      });
      await vscode.commands.executeCommand(
        'vscode.diff',
        document.uri,
        proposedFullDoc.uri,
        `MuleGuard AI Proposed Fix: ${path.basename(document.fileName)}`
      );
    } catch {
      // ignore diff open error in headless tests
    }

    const choice = await vscode.window.showInformationMessage(
      `Apply AI-proposed edit to ${path.basename(document.fileName)}? (Automated tests were NOT executed.)${validationWarnings.length > 0 ? `\n\nValidation Notes:\n- ${validationWarnings.join('\n- ')}` : ''}`,
      { modal: true },
      'Apply Edit',
      'Discard'
    );
    confirmed = choice === 'Apply Edit';
  }

  if (!confirmed) {
    return { applied: false, proposedSnippet, validationWarnings };
  }

  // Re-verify immediately before applyEdit to guard against edits during user confirmation
  if (document.version !== initialVersion || document.getText(range) !== originalSnippet) {
    void vscode.window.showWarningMessage(
      `MuleGuard AI proposal aborted: ${path.basename(document.fileName)} changed during review. No edits were applied.`
    );
    return {
      applied: false,
      abortedBecauseModified: true,
      proposedSnippet,
      validationWarnings: [
        ...validationWarnings,
        'Source document changed during confirmation; proposal rejected to preserve concurrent edits.',
      ],
    };
  }

  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, range, proposedSnippet);
  const applied = await vscode.workspace.applyEdit(edit);
  return { applied, proposedSnippet, validationWarnings };
}

export async function suggestMissingTestsWithAi(
  document: vscode.TextDocument,
  selection: vscode.Selection,
  options: AiServiceOptions = {}
): Promise<AiStructuredResponse | null> {
  const ctx = extractDataWeaveContextAtCursor(document, selection.active, selection);
  const snippet = ctx.resolved ? ctx.text : document.getText().slice(0, 4000);
  const appIndex = getAppIndexForUri(getCachedIndex() ?? undefined, document.uri);
  const verifiedFacts: string[] = [];
  if (appIndex) {
    const docNorm = path.resolve(document.uri.fsPath).toLowerCase();
    for (const [flowName, flowInfos] of appIndex.flows.entries()) {
      if (flowInfos.some((fi) => path.resolve(fi.uri.fsPath).toLowerCase() === docNorm)) {
        const munit = evaluateFlowMUnitCoverage(flowName, appIndex);
        verifiedFacts.push(`Flow '${flowName}' MUnit status: ${munit.status} (${munit.detail})`);
      }
    }
  }

  return executeSanitizedAiAction({
    actionKind: 'Suggest Missing MUnit Tests',
    title: `MUnit Suggestions (${path.basename(document.fileName)})`,
    filePath: document.uri.fsPath,
    startLine: ctx.startLine,
    endLine: ctx.endLine,
    rawSnippet: snippet,
    verifiedFacts: verifiedFacts.length > 0 ? verifiedFacts : ['Deterministic MUnit scan requires human verification'],
    unresolvedDependencies: [],
    taskInstruction:
      'List untested error/edge scenarios and generate a draft MUnit skeleton in `testSkeletonXml` marked with <!-- TODO: verify assertions and mocks -->. Never claim tests already pass.',
    scopeUri: document.uri,
    options,
  });
}

export async function summarizeReviewWithAi(
  rootPath: string,
  options: AiServiceOptions = {}
): Promise<AiStructuredResponse | null> {
  const report = await runCodeReview(rootPath);
  const appName = path.basename(report.muleRoot);
  const summaryJson = JSON.stringify(
    {
      appName,
      score: report.score,
      insufficientEvidence: report.insufficientEvidence,
      evaluatedCount: report.evaluatedCount,
      notEvaluatedCount: report.notEvaluatedCount,
      failedChecks: report.findings
        .filter((f) => f.verdict === 'FAILED')
        .slice(0, 20)
        .map((f) => ({ rowId: f.rowId, title: f.title, evidence: redactSecretText(f.evidence) })),
    },
    null,
    2
  );

  return executeSanitizedAiAction({
    actionKind: 'Summarize Code Review',
    title: `${appName} Review Summary`,
    rawSnippet: summaryJson,
    verifiedFacts: [
      `Deterministic Score: ${report.score === null ? 'Insufficient Evidence' : `${report.score}%`}`,
      `Evaluated rules: ${report.evaluatedCount}, Not evaluated: ${report.notEvaluatedCount}, Manual: ${report.manualCount}`,
    ],
    unresolvedDependencies:
      report.notEvaluatedCount > 0
        ? [`${report.notEvaluatedCount} automated checklist rows are NOT_EVALUATED`]
        : [],
    taskInstruction:
      'Summarize the top verified blockers and prioritized remediation order without inventing any pass claims for un-evaluated rules.',
    scopeUri: vscode.Uri.file(rootPath),
    options,
  });
}
