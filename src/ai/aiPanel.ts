import * as path from 'path';
import * as vscode from 'vscode';
import { escapeHtml } from '../types';

export interface AiPanelViewState {
  title: string;
  actionKind: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  model: string;
  cacheHit: boolean;
  stale: boolean;
  loading?: boolean;
  summary: string;
  verifiedFacts: string[];
  advisoryObservations: Array<{
    title: string;
    detail: string;
    assumptions?: string;
    suggestedTest?: string;
    line?: number;
  }>;
  unresolvedDependencies: string[];
}

export class AiExplanationPanel {
  public static currentPanel: AiExplanationPanel | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private _state?: AiPanelViewState;
  private _onCancel?: () => void;
  private _onClearCache?: () => void;
  private _disposables: vscode.Disposable[] = [];

  public static createOrShow(
    state: AiPanelViewState,
    callbacks: { onCancel?: () => void; onClearCache?: () => void } = {}
  ): AiExplanationPanel {
    if (AiExplanationPanel.currentPanel) {
      AiExplanationPanel.currentPanel._onCancel = callbacks.onCancel;
      AiExplanationPanel.currentPanel._onClearCache = callbacks.onClearCache;
      AiExplanationPanel.currentPanel.update(state);
      AiExplanationPanel.currentPanel._panel.reveal(vscode.ViewColumn.Beside);
      return AiExplanationPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      'muleguardAiAssistant',
      `MuleGuard AI: ${state.title}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    const instance = new AiExplanationPanel(panel, callbacks);
    instance.update(state);
    AiExplanationPanel.currentPanel = instance;
    return instance;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    callbacks: { onCancel?: () => void; onClearCache?: () => void }
  ) {
    this._panel = panel;
    this._onCancel = callbacks.onCancel;
    this._onClearCache = callbacks.onClearCache;
    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    this._panel.webview.onDidReceiveMessage(
      async (msg) => {
        if (msg?.type === 'cancel') {
          this._onCancel?.();
        } else if (msg?.type === 'clearCache') {
          this._onClearCache?.();
        } else if (msg?.type === 'openSource' && this._state?.filePath) {
          try {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(this._state.filePath));
            const ln = Math.max(0, Number(msg.line ?? this._state.startLine ?? 1) - 1);
            await vscode.window.showTextDocument(doc, {
              selection: new vscode.Range(ln, 0, ln, 0),
              viewColumn: vscode.ViewColumn.One,
            });
          } catch {
            // ignore missing file
          }
        }
      },
      null,
      this._disposables
    );
  }

  public update(state: AiPanelViewState): void {
    this._state = state;
    this._panel.title = `MuleGuard AI: ${state.title}`;
    this._panel.webview.html = renderAiPanelHtml(state);
  }

  public markStaleIfMatching(filePath: string): void {
    if (!this._state || !this._state.filePath) return;
    if (path.resolve(this._state.filePath).toLowerCase() === path.resolve(filePath).toLowerCase()) {
      this._state = { ...this._state, stale: true };
      this._panel.webview.html = renderAiPanelHtml(this._state);
    }
  }

  public dispose(): void {
    AiExplanationPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      this._disposables.pop()?.dispose();
    }
  }
}

export function renderAiPanelHtml(state: AiPanelViewState): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
  <title>MuleGuard AI Review</title>
  <style>
    body { font-family: var(--vscode-font-family, sans-serif); color: var(--vscode-editor-foreground, #e2e8f0); background: var(--vscode-editor-background, #0f172a); padding: 18px; line-height: 1.5; }
    .banner { padding: 8px 12px; border-radius: 6px; margin-bottom: 12px; font-size: 0.85rem; }
    .banner-advisory { background: rgba(56, 189, 248, 0.14); border: 1px solid rgba(56, 189, 248, 0.35); }
    .banner-stale { background: rgba(245, 158, 11, 0.18); border: 1px solid #f59e0b; color: #fbbf24; }
    .card { background: var(--vscode-editorWidget-background, #1e293b); border: 1px solid var(--vscode-widget-border, #334155); border-radius: 8px; padding: 14px; margin-bottom: 12px; }
    h1 { margin: 0 0 6px; font-size: 1.25rem; }
    h2 { margin: 0 0 8px; font-size: 1rem; color: var(--vscode-textLink-foreground, #38bdf8); }
    button { background: var(--vscode-button-background, #0284c7); color: var(--vscode-button-foreground, #fff); border: none; padding: 6px 11px; border-radius: 5px; cursor: pointer; font-size: 0.82rem; margin-right: 6px; }
    button.secondary { background: transparent; border: 1px solid var(--vscode-widget-border, #475569); color: inherit; }
    a.src-link { color: var(--vscode-textLink-foreground, #38bdf8); cursor: pointer; text-decoration: underline; }
  </style>
</head>
<body>
  <div class="banner banner-advisory">
    <strong>AI ADVISORY:</strong> Model output is advisory only and does not replace deterministic verdicts or runtime MUnit execution.
    (${escapeHtml(state.model)} • ${state.cacheHit ? 'Cached' : 'Fresh'})
  </div>
  ${
    state.stale
      ? '<div class="banner banner-stale"><strong>STALE RESULT:</strong> Source file changed after this AI response was generated. Re-run the action to refresh.</div>'
      : ''
  }

  <div style="margin-bottom:14px;">
    <h1>${escapeHtml(state.title)}</h1>
    ${
      state.filePath
        ? `<a class="src-link" onclick="vscodeApi.postMessage({type:'openSource',line:${state.startLine ?? 1}})">${escapeHtml(path.basename(state.filePath))}:${escapeHtml(state.startLine ?? 1)}</a>`
        : ''
    }
    <div style="margin-top:10px;">
      ${state.loading ? '<button type="button" onclick="vscodeApi.postMessage({type:\'cancel\'})">Cancel Request</button>' : ''}
      <button type="button" class="secondary" onclick="vscodeApi.postMessage({type:'clearCache'})">Clear AI Cache</button>
    </div>
  </div>

  <div class="card">
    <h2>Summary</h2>
    <p>${escapeHtml(state.summary)}</p>
  </div>

  ${
    state.verifiedFacts.length > 0
      ? `<div class="card"><h2>Verified Source Facts</h2><ul>${state.verifiedFacts.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul></div>`
      : ''
  }

  <div class="card">
    <h2>AI Observations &amp; Suggestions (${state.advisoryObservations.length})</h2>
    ${
      state.advisoryObservations.length === 0
        ? '<p>No additional AI advisory issues reported for the inspected snippet.</p>'
        : state.advisoryObservations
            .map(
              (o) => `<div style="margin-bottom:10px; border-bottom:1px solid rgba(127,127,127,0.2); padding-bottom:8px;">
                <strong>[ADVISORY] ${escapeHtml(o.title)}</strong>
                ${o.line ? ` <a class="src-link" onclick="vscodeApi.postMessage({type:'openSource',line:${o.line}})">(Line ${escapeHtml(o.line)})</a>` : ''}<br>
                <span>${escapeHtml(o.detail)}</span>
                ${o.assumptions ? `<br><em>Assumptions: ${escapeHtml(o.assumptions)}</em>` : ''}
                ${o.suggestedTest ? `<br><em>Suggested test: ${escapeHtml(o.suggestedTest)}</em>` : ''}
              </div>`
            )
            .join('')
    }
  </div>

  ${
    state.unresolvedDependencies.length > 0
      ? `<div class="card"><h2>Unresolved Definitions / Unknowns</h2><ul>${state.unresolvedDependencies.map((u) => `<li>${escapeHtml(u)}</li>`).join('')}</ul></div>`
      : ''
  }

  <script>
    var vscodeApi = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: function(){} };
  </script>
</body>
</html>`;
}
