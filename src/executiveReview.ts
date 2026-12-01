import * as path from 'path';
import * as vscode from 'vscode';
import { CodeReviewResult, detectMuleAppRoot, runCodeReview } from './codeReviewEngine';
import { escapeHtml } from './types';

export class ExecutiveReviewPanel {
  public static currentPanel: ExecutiveReviewPanel | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private _disposables: vscode.Disposable[] = [];

  public static async createOrShow(_extensionUri: vscode.Uri): Promise<void> {
    const root = await detectMuleAppRoot(true);
    if (!root) {
      void vscode.window.showErrorMessage('MuleGuard: Could not locate Mule application root for Executive Dashboard.');
      return;
    }

    const column = vscode.window.activeTextEditor ? vscode.window.activeTextEditor.viewColumn : undefined;

    if (ExecutiveReviewPanel.currentPanel) {
      ExecutiveReviewPanel.currentPanel._panel.reveal(column);
      await ExecutiveReviewPanel.currentPanel.refresh(root);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'muleguardExecutiveReview',
      'MuleGuard: Architecture & Delivery Review Dashboard',
      column || vscode.ViewColumn.One,
      { enableScripts: false, retainContextWhenHidden: true }
    );

    ExecutiveReviewPanel.currentPanel = new ExecutiveReviewPanel(panel);
    await ExecutiveReviewPanel.currentPanel.refresh(root);
  }

  private constructor(panel: vscode.WebviewPanel) {
    this._panel = panel;
    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
  }

  public async refresh(root: string): Promise<void> {
    const result = await runCodeReview(root);
    this._panel.webview.html = renderExecutiveDashboardHtml(result);
  }

  public dispose(): void {
    ExecutiveReviewPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) x.dispose();
    }
  }
}

export function renderExecutiveDashboardHtml(result: CodeReviewResult): string {
  const projectName = escapeHtml(path.basename(result.muleRoot));
  const insufficient = result.insufficientEvidence || result.score === null;
  const numericScore = result.score ?? 0;

  const scoreColor = insufficient
    ? '#94a3b8'
    : numericScore >= 85 && result.highCount === 0
    ? '#4caf50'
    : numericScore >= 65
    ? '#ff9800'
    : '#f44336';

  const statusLabel = insufficient
    ? 'Insufficient Evidence'
    : result.highCount > 0 || numericScore < 70
    ? 'Fixes Required Before Release'
    : 'Automated Checks Passing (Manual Review Pending)';

  const scoreText = insufficient ? 'N/A' : `${numericScore}%`;
  const failedRows = result.findings.filter((f) => f.verdict === 'FAILED');
  const secFailed = failedRows.some((f) => f.section === 'Security');
  const munitRow = result.findings.find((f) => f.rowId === 10);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <title>MuleGuard Review: ${projectName}</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background, #1e1e1e);
      --fg: var(--vscode-editor-foreground, #d4d4d4);
      --card: var(--vscode-editorWidget-background, #252526);
      --border: var(--vscode-widget-border, #3c3c3c);
      --accent: var(--vscode-textLink-foreground, #3794ff);
    }
    body {
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif);
      padding: 28px;
      color: var(--fg);
      background-color: var(--bg);
      line-height: 1.5;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 2px solid var(--border);
      padding-bottom: 16px;
      margin-bottom: 24px;
      gap: 12px;
      flex-wrap: wrap;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }
    .stat-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 18px;
      text-align: center;
    }
    .stat-number {
      font-size: 2.2em;
      font-weight: bold;
      margin: 8px 0;
    }
    .score-circle {
      display: inline-block;
      width: 110px;
      height: 110px;
      line-height: 110px;
      border-radius: 50%;
      border: 8px solid ${scoreColor};
      font-size: 1.65em;
      font-weight: bold;
      color: ${scoreColor};
      margin: 10px auto;
    }
    .persona-section {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 20px;
      margin-bottom: 20px;
    }
    .persona-title {
      font-size: 1.15em;
      font-weight: bold;
      color: var(--accent);
      margin-bottom: 10px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 10px;
      font-size: 0.9em;
    }
    th, td {
      padding: 10px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th { color: var(--accent); }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 4px;
      font-size: 0.8em;
      font-weight: bold;
    }
    .badge-high { background: #d32f2f; color: #fff; }
    .badge-med { background: #f57c00; color: #fff; }
    .badge-low { background: #0288d1; color: #fff; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1 style="margin:0; font-size:1.6em;">MuleGuard Architecture &amp; Delivery Review</h1>
      <span style="color:var(--vscode-descriptionForeground);">Project: <strong>${projectName}</strong> • Evaluated ${escapeHtml(result.evaluatedCount)} of ${escapeHtml(result.totalAutomated)} automated checks</span>
    </div>
    <div>
      <span class="badge" style="background:${scoreColor}; color:#fff; font-size:0.9em; padding:4px 10px;">${escapeHtml(statusLabel)}</span>
    </div>
  </div>

  <div class="grid">
    <div class="stat-card">
      <div style="color:var(--vscode-descriptionForeground);">Evaluated Pass Rate</div>
      <div class="score-circle">${escapeHtml(scoreText)}</div>
      <div style="font-size:0.85em;">${escapeHtml(result.evaluatedCount)}/${escapeHtml(result.totalAutomated)} automated checks (${escapeHtml(result.coveragePercent)}% coverage)</div>
    </div>
    <div class="stat-card">
      <div style="color:var(--vscode-descriptionForeground);">Failed High Risks</div>
      <div class="stat-number" style="color:#d32f2f;">${escapeHtml(result.highCount)}</div>
      <div style="font-size:0.85em;">Requires remediation</div>
    </div>
    <div class="stat-card">
      <div style="color:var(--vscode-descriptionForeground);">Failed Medium Risks</div>
      <div class="stat-number" style="color:#f57c00;">${escapeHtml(result.mediumCount)}</div>
      <div style="font-size:0.85em;">Reliability &amp; maintainability</div>
    </div>
    <div class="stat-card">
      <div style="color:var(--vscode-descriptionForeground);">Not Evaluated / Manual</div>
      <div class="stat-number" style="color:#94a3b8;">${escapeHtml(result.notEvaluatedCount + result.manualCount)}</div>
      <div style="font-size:0.85em;">${escapeHtml(result.notEvaluatedCount)} unautomated • ${escapeHtml(result.manualCount)} manual</div>
    </div>
  </div>

  <div class="persona-section">
    <div class="persona-title">🏛️ Evaluated Checklist Failures</div>
    <p style="font-size:0.9em; color:var(--vscode-descriptionForeground);">Only failing evaluated checks are listed below; unimplemented checks remain NOT_EVALUATED and are excluded from the score denominator.</p>
    ${
      failedRows.length === 0
        ? `<p style="font-size:0.9em;">${insufficient ? 'Insufficient evidence: no automated checks could be evaluated.' : 'No failed automated checklist rows in the evaluated subset.'}</p>`
        : `<table>
      <thead>
        <tr>
          <th>Section</th>
          <th>Check &amp; Evidence</th>
          <th>Severity</th>
          <th>Action Required</th>
        </tr>
      </thead>
      <tbody>
        ${failedRows
          .slice(0, 15)
          .map(
            (f) => `<tr>
            <td>${escapeHtml(f.section)}</td>
            <td><strong>${escapeHtml(f.title)}</strong><br><span style="font-size:0.85em; color:var(--vscode-descriptionForeground);">${escapeHtml(f.evidence)}${f.file ? ` (${escapeHtml(f.file)}${f.line ? `:${escapeHtml(f.line)}` : ''})` : ''}</span></td>
            <td><span class="badge ${f.severity === 'HIGH' ? 'badge-high' : f.severity === 'MEDIUM' ? 'badge-med' : 'badge-low'}">${escapeHtml(f.severity)}</span></td>
            <td>${escapeHtml(f.fixRecommendation || 'Inspect source and resolve')}</td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>`
    }
  </div>

  <div class="persona-section">
    <div class="persona-title">📊 Delivery &amp; Evidence Posture</div>
    <div style="display:flex; gap:20px; flex-wrap:wrap; margin-top:12px;">
      <div style="flex:1; min-width:240px; background:rgba(255,255,255,0.03); padding:14px; border-radius:6px;">
        <strong>📋 Automation Coverage:</strong> ${escapeHtml(result.coveragePercent)}% (${escapeHtml(result.evaluatedCount)}/${escapeHtml(result.totalAutomated)} evaluated; ${escapeHtml(result.notApplicableCount)} N/A)
      </div>
      <div style="flex:1; min-width:240px; background:rgba(255,255,255,0.03); padding:14px; border-radius:6px;">
        <strong>🛡️ Static Secret Check:</strong> ${secFailed ? '❌ Secret or TLS check failed' : insufficient ? '⚪ Insufficient evidence' : 'ℹ️ Evaluated XML secret rules passed (runtime vault & git history require separate review)'}
      </div>
      <div style="flex:1; min-width:240px; background:rgba(255,255,255,0.03); padding:14px; border-radius:6px;">
        <strong>📦 MUnit Directory Evidence:</strong> ${munitRow?.verdict === 'PASSED' ? escapeHtml(munitRow.evidence) : munitRow ? escapeHtml(munitRow.evidence) : 'Not evaluated'}
      </div>
    </div>
  </div>
</body>
</html>`;
}
