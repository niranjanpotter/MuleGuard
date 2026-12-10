import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AiExplanationPanel } from './ai/aiPanel';
import {
  configureAiProvider,
  explainContextWithAi,
  explainFindingWithAi,
  explainSelectionWithAi,
  explainTransformationWithAi,
  extractDataWeaveContextAtCursor,
  proposeAiFixWithPreview,
  reviewSelectionWithAi,
  summarizeReviewWithAi,
  suggestMissingTestsWithAi,
  testAiConnection,
} from './ai/aiReviewService';
import { runGenerateBadgeCommand } from './badgeGenerator';
import { createBaseline, invalidateBaselineCache } from './baseline';
import { detectMuleAppRoot, executeCodeReviewWorkflow } from './codeReviewEngine';
import {
  buildWorkspaceExcludeGlob,
  getResolvedConfig,
  invalidateConfigCache,
} from './config';
import { DataWeaveHoverProvider, DATAWEAVE_SELECTOR } from './dataweaveHoverProvider';
import { explainDataWeaveFile } from './dataweaveExplainer';
import {
  isEnabled,
  isScannableDocument,
  scanDocument,
  scanWorkspace,
  WorkspaceScanSummary,
} from './diagnostics';
import { ExecutiveReviewPanel } from './executiveReview';
import {
  fixAllAcrossDocuments,
  fixAllInDocument,
  MuleGuardFixProvider,
} from './fixProvider';
import { executeGenerateFlowDiagramCommand } from './flowDiagramGenerator';
import { runGenerateFlowDocsCommand } from './flowDocGenerator';
import { compareDwlAcrossEnvironments, FlowExplorerProvider } from './flowExplorer';
import { FlowVisualizerPanel } from './flowVisualizer';
import { MuleGuardHoverProvider, MULE_XML_SELECTOR } from './hoverProvider';
import { executeReviewRamlCommand } from './raml/ramlCommand';
import { executeReviewChangesCommand } from './reviewChanges';
import { calculateComplexityMetrics, compareEnvConfigs, runSecretScanner } from './tooling';
import {
  discoverMuleAppRoots,
  invalidateWorkspaceIndex,
  scheduleIndexRebuild,
} from './workspaceIndex';

const CHANGE_DEBOUNCE_MS = 250;
const WORKSPACE_EXCLUDE_GLOB =
  '{**/src/test/**,**/node_modules/**,**/target/**,**/out/**,**/dist/**,**/.git/**}';

interface IssueSummary {
  total: number;
  errors: number;
  warnings: number;
  infos: number;
}

function summarizeIssues(collection: vscode.DiagnosticCollection): IssueSummary {
  const summary: IssueSummary = {
    total: 0,
    errors: 0,
    warnings: 0,
    infos: 0,
  };

  collection.forEach((_uri, diagnostics) => {
    for (const diag of diagnostics) {
      summary.total++;
      if (diag.severity === vscode.DiagnosticSeverity.Error) {
        summary.errors++;
      } else if (diag.severity === vscode.DiagnosticSeverity.Warning) {
        summary.warnings++;
      } else if (diag.severity === vscode.DiagnosticSeverity.Information) {
        summary.infos++;
      }
    }
  });

  return summary;
}

export function activate(context: vscode.ExtensionContext): void {
  const diagnosticCollection =
    vscode.languages.createDiagnosticCollection('muleguard');
  const ramlDiagnosticCollection =
    vscode.languages.createDiagnosticCollection('muleguard-raml');

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBarItem.command = 'muleguard.scanWorkspace';

  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearPendingTimer = (uri: vscode.Uri): void => {
    const key = uri.toString();
    const existing = debounceTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      debounceTimers.delete(key);
    }
  };

  const clearAllTimers = (): void => {
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();
  };

  const updateStatusBar = (): void => {
    if (!isEnabled()) {
      statusBarItem.text = '$(shield) MuleGuard Pro: Disabled';
      statusBarItem.tooltip =
        'MuleGuard Pro is disabled. Enable "muleguard.enable" in settings to scan.';
      return;
    }

    const summary = summarizeIssues(diagnosticCollection);
    statusBarItem.text = `$(shield) MuleGuard: ${summary.errors}E / ${summary.warnings}W / ${summary.infos}I`;
    statusBarItem.tooltip = [
      `MuleGuard Static Analysis (${summary.total} issues)`,
      `Errors: ${summary.errors} | Warnings: ${summary.warnings} | Info: ${summary.infos}`,
      'Click to scan workspace',
    ].join('\n');
  };

  const scanAndRefresh = (document: vscode.TextDocument): void => {
    scanDocument(document, diagnosticCollection);
    updateStatusBar();
  };

  const scanOpenDocuments = (): void => {
    for (const document of vscode.workspace.textDocuments) {
      scanDocument(document, diagnosticCollection);
    }
  };

  const surfaceScanErrors = (result: WorkspaceScanSummary): void => {
    const cfg = getResolvedConfig();
    const allErrors = [...result.errors];
    if (cfg.configError) {
      allErrors.unshift(cfg.configError);
    }
    if (allErrors.length > 0) {
      void vscode.window.showWarningMessage(
        `MuleGuard noticed ${allErrors.length} configuration/scan warning(s): ${allErrors[0]}`
      );
    }
  };

  const runWorkspaceScan = async (showProgress = false): Promise<WorkspaceScanSummary> => {
    const execScan = async (token?: vscode.CancellationToken): Promise<WorkspaceScanSummary> => {
      const result = await scanWorkspace(diagnosticCollection, token);
      updateStatusBar();
      surfaceScanErrors(result);
      return result;
    };

    if (!showProgress) {
      return execScan();
    }

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'MuleGuard: Scanning Mule workspace...',
        cancellable: true,
      },
      async (_progress, token) => execScan(token)
    );
  };

  const triggerIndexRefreshAndRescan = (): void => {
    invalidateWorkspaceIndex();
    scheduleIndexRebuild(() => {
      scanOpenDocuments();
      updateStatusBar();
    });
  };

  const onOpenDisposable = vscode.workspace.onDidOpenTextDocument((document) => {
    scanAndRefresh(document);
  });

  const onSaveDisposable = vscode.workspace.onDidSaveTextDocument((document) => {
    clearPendingTimer(document.uri);
    const lower = document.fileName.toLowerCase();
    if (lower.endsWith('.xml') || path.basename(lower) === 'pom.xml') {
      triggerIndexRefreshAndRescan();
    }
    scanAndRefresh(document);
  });

  const onChangeDisposable = vscode.workspace.onDidChangeTextDocument((event) => {
    if (event.contentChanges.length === 0) {
      return;
    }

    AiExplanationPanel.currentPanel?.markStaleIfMatching(event.document.uri.fsPath);

    if (!isScannableDocument(event.document)) {
      return;
    }

    clearPendingTimer(event.document.uri);
    const key = event.document.uri.toString();
    const timer = setTimeout(() => {
      debounceTimers.delete(key);
      scanAndRefresh(event.document);
    }, CHANGE_DEBOUNCE_MS);
    debounceTimers.set(key, timer);
  });

  const onCreateDisposable = vscode.workspace.onDidCreateFiles((event) => {
    if (
      event.files.some((u) => {
        const lower = u.fsPath.toLowerCase();
        return lower.endsWith('.xml') || path.basename(lower) === 'pom.xml';
      })
    ) {
      triggerIndexRefreshAndRescan();
    }
  });

  const onRenameDisposable = vscode.workspace.onDidRenameFiles((event) => {
    for (const f of event.files) {
      clearPendingTimer(f.oldUri);
      diagnosticCollection.delete(f.oldUri);
    }
    triggerIndexRefreshAndRescan();
  });

  const onDeleteDisposable = vscode.workspace.onDidDeleteFiles((event) => {
    for (const uri of event.files) {
      clearPendingTimer(uri);
      diagnosticCollection.delete(uri);
    }
    triggerIndexRefreshAndRescan();
  });

  const onFoldersDisposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    invalidateConfigCache();
    invalidateBaselineCache();
    triggerIndexRefreshAndRescan();
  });

  const onConfigDisposable = vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration('muleguard')) {
      return;
    }

    invalidateConfigCache();
    invalidateBaselineCache();
    invalidateWorkspaceIndex();

    if (!isEnabled()) {
      clearAllTimers();
      diagnosticCollection.clear();
      updateStatusBar();
      return;
    }

    scanOpenDocuments();
    updateStatusBar();
    void runWorkspaceScan(false).catch((error) => {
      console.error('[MuleGuard Pro] Workspace scan after config change failed:', error);
    });
  });

  const metaWatcher = vscode.workspace.createFileSystemWatcher(
    '**/{pom.xml,.muleguard.json,.muleguard-baseline.json}'
  );
  const handleMetaChange = (uri: vscode.Uri): void => {
    invalidateConfigCache();
    invalidateBaselineCache();
    if (path.basename(uri.fsPath).toLowerCase() === 'pom.xml') {
      invalidateWorkspaceIndex();
    }
    if (isEnabled()) {
      void runWorkspaceScan(false).catch((error) => {
        console.error('[MuleGuard Pro] Rescan after project metadata change failed:', error);
      });
    }
  };
  metaWatcher.onDidChange(handleMetaChange);
  metaWatcher.onDidCreate(handleMetaChange);
  metaWatcher.onDidDelete(handleMetaChange);

  const codeActionsDisposable = vscode.languages.registerCodeActionsProvider(
    [
      { language: 'xml' },
      { language: 'mule-xml' },
      { pattern: '**/*.xml' },
      { language: 'dataweave' },
      { language: 'data-weave' },
      { language: 'dwl' },
      { pattern: '**/*.dwl' },
    ],
    new MuleGuardFixProvider(),
    { providedCodeActionKinds: MuleGuardFixProvider.providedCodeActionKinds }
  );

  const scanCommandDisposable = vscode.commands.registerCommand(
    'muleguard.scanWorkspace',
    async () => {
      if (!isEnabled()) {
        clearAllTimers();
        diagnosticCollection.clear();
        updateStatusBar();
        void vscode.window.showInformationMessage(
          "MuleGuard Pro is disabled. Enable 'muleguard.enable' in settings to scan."
        );
        return;
      }

      const result = await runWorkspaceScan(true);
      if (result.cancelled) {
        void vscode.window.showInformationMessage(
          `MuleGuard Pro: Scan cancelled after ${result.filesScanned} file(s).`
        );
        return;
      }
      void vscode.window.showInformationMessage(
        `MuleGuard Pro: Scanned ${result.filesScanned} file(s) — ${result.totalIssues} issue(s) found.`
      );
    }
  );

  const notifySecureProviderDisposable = vscode.commands.registerCommand(
    'muleguard.notifySecureProviderSetup',
    async (payload?: { key?: string; yamlPath?: string }) => {
      const keyName = payload?.key ?? '<key>';
      const yamlPath = payload?.yamlPath ?? 'src/main/resources/secure.yaml';
      const action = await vscode.window.showInformationMessage(
        `MuleGuard replaced the credential attribute with \${secure::${keyName}} without writing plaintext secrets to disk. Ensure <secure-properties:config> is configured in global.xml and encrypt your value into ${yamlPath}.`,
        'Open Documentation',
        'OK'
      );
      if (action === 'Open Documentation') {
        void vscode.env.openExternal(
          vscode.Uri.parse('https://docs.mulesoft.com/mule-runtime/latest/secure-configuration-properties')
        );
      }
    }
  );

  const fixAllCommandDisposable = vscode.commands.registerCommand(
    'muleguard.fixAll',
    async () => {
      if (!isEnabled()) {
        clearAllTimers();
        diagnosticCollection.clear();
        updateStatusBar();
        void vscode.window.showInformationMessage(
          "MuleGuard Pro is disabled. Enable 'muleguard.enable' in settings to run fixes."
        );
        return;
      }

      const activeDoc = vscode.window.activeTextEditor?.document;
      const scopeChoices: Array<{ label: string; description: string; scope: 'active' | 'app' | 'workspace' }> = [];
      if (activeDoc && isScannableDocument(activeDoc)) {
        scopeChoices.push({
          label: `$(file) Active File (${path.basename(activeDoc.fileName)})`,
          description: 'Preview and apply safe fixes in the active editor',
          scope: 'active',
        });
      }
      scopeChoices.push({
        label: '$(folder) Selected Mule Application',
        description: 'Preview and apply safe fixes within one Mule application root',
        scope: 'app',
      });
      scopeChoices.push({
        label: '$(root-folder) Entire Workspace',
        description: 'Preview and apply safe fixes across all Mule files in workspace',
        scope: 'workspace',
      });

      const chosenScope =
        scopeChoices.length === 1
          ? scopeChoices[0]
          : await vscode.window.showQuickPick(scopeChoices, {
              placeHolder: 'Select Fix All scope (all changes are previewed and require confirmation)',
            });

      if (!chosenScope) return;

      if (chosenScope.scope === 'active' && activeDoc) {
        const result = await fixAllInDocument(activeDoc, true);
        scanAndRefresh(activeDoc);
        if (result.abortedBecauseModified) {
          void vscode.window.showWarningMessage(
            `MuleGuard Pro: Aborted edits in ${path.basename(activeDoc.fileName)} because the document changed during preview.`
          );
          return;
        }
        if (result.fixesApplied === 0) {
          void vscode.window.showInformationMessage(
            `MuleGuard Pro: No auto-fixable safe issues found in ${path.basename(activeDoc.fileName)}.`
          );
          return;
        }
        const yamlNote = result.secureYamlUpdated
          ? ' Updated src/main/resources/secure.yaml (encrypt placeholder keys before deploy).'
          : '';
        void vscode.window.showInformationMessage(
          `MuleGuard Pro: Applied ${result.fixesApplied} fix(es) in ${path.basename(activeDoc.fileName)}.${yamlNote}`
        );
        return;
      }

      const cfg = getResolvedConfig();
      const excludeGlob = buildWorkspaceExcludeGlob(cfg.exclude) || WORKSPACE_EXCLUDE_GLOB;
      let targetRoot: string | undefined;
      if (chosenScope.scope === 'app') {
        targetRoot = (await detectMuleAppRoot()) ?? undefined;
        if (!targetRoot) return;
      }

      const uris = await vscode.workspace.findFiles('**/*.{xml,dwl}', excludeGlob);
      const docs: vscode.TextDocument[] = [];
      for (const uri of uris) {
        if (targetRoot) {
          const rel = path.relative(targetRoot, uri.fsPath);
          if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        }
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          if (isScannableDocument(doc)) {
            docs.push(doc);
          }
        } catch {
          // ignore unreadable document
        }
      }

      const result = await fixAllAcrossDocuments(docs, true);
      if (result.cancelled) {
        void vscode.window.showInformationMessage(
          'MuleGuard Pro: Multi-file Fix All cancelled; no edits applied.'
        );
        return;
      }

      await runWorkspaceScan(false);
      if (result.fixesApplied === 0) {
        void vscode.window.showInformationMessage(
          'MuleGuard Pro: No auto-fixable safe issues found in target scope.'
        );
        return;
      }

      const providerNote = result.secureYamlUpdated
        ? ' Updated src/main/resources/secure.yaml (encrypt placeholder keys before deploy).'
        : '';
      const fileCount = (result.previewFiles ?? []).length;
      void vscode.window.showInformationMessage(
        `MuleGuard Pro: Applied ${result.fixesApplied} fix(es) across ${fileCount} file(s).${providerNote}`
      );
    }
  );

  const hoverDisposable = vscode.languages.registerHoverProvider(
    MULE_XML_SELECTOR,
    new MuleGuardHoverProvider()
  );

  const dwHoverDisposable = vscode.languages.registerHoverProvider(
    DATAWEAVE_SELECTOR,
    new DataWeaveHoverProvider()
  );

  const flowExplorerProvider = new FlowExplorerProvider();
  const treeViewDisposable = vscode.window.registerTreeDataProvider(
    'muleguardFlowExplorer',
    flowExplorerProvider
  );
  const refreshExplorerDisposable = vscode.commands.registerCommand(
    'muleguard.refreshFlowExplorer',
    () => flowExplorerProvider.refresh()
  );

  const codeReviewDisposable = vscode.commands.registerCommand(
    'muleguard.runCodeReview',
    async () => {
      await executeCodeReviewWorkflow();
    }
  );

  const reviewChangesDisposable = vscode.commands.registerCommand(
    'muleguard.reviewChanges',
    async () => {
      await executeReviewChangesCommand();
    }
  );

  const showChangeImpactDisposable = vscode.commands.registerCommand(
    'muleguard.showChangeImpact',
    async () => {
      await executeReviewChangesCommand();
    }
  );

  const generateFlowDiagramDisposable = vscode.commands.registerCommand(
    'muleguard.generateFlowDiagram',
    async (arg?: { resourceUri?: vscode.Uri; label?: string }) => {
      await executeGenerateFlowDiagramCommand(arg);
    }
  );

  const visualizeFlowDisposable = vscode.commands.registerCommand(
    'muleguard.visualizeFlow',
    () => {
      const activeDoc = vscode.window.activeTextEditor?.document;
      FlowVisualizerPanel.createOrShow(context.extensionUri, activeDoc);
    }
  );

  const envDiffDisposable = vscode.commands.registerCommand(
    'muleguard.diffEnvConfigs',
    async () => {
      await compareEnvConfigs();
    }
  );

  const secretScannerDisposable = vscode.commands.registerCommand(
    'muleguard.scanSecrets',
    async () => {
      await runSecretScanner();
    }
  );

  const complexityMetricsDisposable = vscode.commands.registerCommand(
    'muleguard.showComplexityMetrics',
    async () => {
      await calculateComplexityMetrics();
    }
  );

  const executiveReviewDisposable = vscode.commands.registerCommand(
    'muleguard.showExecutiveDashboard',
    async () => {
      await ExecutiveReviewPanel.createOrShow(context.extensionUri);
    }
  );

  const explainDwlDisposable = vscode.commands.registerCommand(
    'muleguard.explainDataWeave',
    async () => {
      await explainDataWeaveFile();
    }
  );

  const createBaselineDisposable = vscode.commands.registerCommand(
    'muleguard.createBaseline',
    async () => {
      await runWorkspaceScan(true);
      const { entriesCount, filePath } = await createBaseline(diagnosticCollection);
      await runWorkspaceScan(false);
      void vscode.window.showInformationMessage(
        `MuleGuard: Baseline saved (${entriesCount} finding(s)) to ${filePath ?? '.muleguard-baseline.json'}.`
      );
    }
  );

  const compareDwlDisposable = vscode.commands.registerCommand(
    'muleguard.compareDwlAcrossEnvs',
    async (item) => {
      await compareDwlAcrossEnvironments(item);
    }
  );

  const generateFlowDocsDisposable = vscode.commands.registerCommand(
    'muleguard.generateFlowDocs',
    async () => {
      await runGenerateFlowDocsCommand();
    }
  );

  const generateBadgeDisposable = vscode.commands.registerCommand(
    'muleguard.generateBadge',
    async () => {
      await runGenerateBadgeCommand();
    }
  );

  // Stage 5: Opt-in AI Review & Context Explanation Commands
  const aiConfigureDisposable = vscode.commands.registerCommand(
    'muleguard.ai.configureProvider',
    async () => {
      await configureAiProvider(context.secrets);
    }
  );

  const aiReviewSelectionDisposable = vscode.commands.registerCommand(
    'muleguard.ai.reviewSelection',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Open a Mule XML or DataWeave editor to review.');
        return;
      }
      await reviewSelectionWithAi(editor.document, editor.selection, { secrets: context.secrets });
    }
  );

  const aiTestConnectionDisposable = vscode.commands.registerCommand(
    'muleguard.ai.testConnection',
    async () => {
      const res = await testAiConnection(context.secrets);
      if (res.ok) {
        void vscode.window.showInformationMessage(res.message);
      } else {
        void vscode.window.showErrorMessage(res.message);
      }
    }
  );

  const aiExplainSelectionDisposable = vscode.commands.registerCommand(
    'muleguard.ai.explainSelection',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Open a Mule XML or DataWeave editor to explain.');
        return;
      }
      await explainSelectionWithAi(editor.document, editor.selection, { secrets: context.secrets });
    }
  );

  const aiExplainFindingDisposable = vscode.commands.registerCommand(
    'muleguard.ai.explainFinding',
    async (arg?: { document?: vscode.TextDocument; diagnostic?: vscode.Diagnostic }) => {
      if (arg?.document && arg.diagnostic) {
        await explainFindingWithAi(arg.document, arg.diagnostic as { message: string; code?: string | number; range: vscode.Range }, {
          secrets: context.secrets,
        });
        return;
      }
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Open a file with MuleGuard diagnostics first.');
        return;
      }
      const diags = vscode.languages.getDiagnostics(editor.document.uri).filter((d) => d.source === 'MuleGuard');
      if (diags.length === 0) {
        void vscode.window.showInformationMessage('No MuleGuard findings in active editor.');
        return;
      }
      const cursorPos = editor.selection.active;
      let target = diags.find((d) => d.range.contains(cursorPos));
      if (!target) {
        const picked = await vscode.window.showQuickPick(
          diags.map((d, i) => ({
            label: `[${String(d.code ?? 'MG')}] Line ${d.range.start.line + 1}`,
            description: d.message,
            idx: i,
          })),
          { placeHolder: 'Select finding to explain with AI' }
        );
        if (!picked) return;
        target = diags[picked.idx];
      }
      await explainFindingWithAi(editor.document, target as { message: string; code?: string | number; range: vscode.Range }, {
        secrets: context.secrets,
      });
    }
  );

  const aiExplainContextDisposable = vscode.commands.registerCommand(
    'muleguard.ai.explainContext',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Place the cursor inside a DataWeave or XML block.');
        return;
      }
      await explainContextWithAi(editor.document, editor.selection.active, editor.selection, {
        secrets: context.secrets,
      });
    }
  );

  const aiExplainTransformDisposable = vscode.commands.registerCommand(
    'muleguard.ai.explainTransformation',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Place the cursor inside a DataWeave transformation.');
        return;
      }
      await explainTransformationWithAi(editor.document, editor.selection.active, editor.selection, {
        secrets: context.secrets,
      });
    }
  );

  const aiProposeFixDisposable = vscode.commands.registerCommand(
    'muleguard.ai.proposeFix',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Open a Mule XML or DataWeave file first.');
        return;
      }
      let targetRange: vscode.Range = editor.selection;
      if (editor.selection.isEmpty) {
        const ctx = extractDataWeaveContextAtCursor(editor.document, editor.selection.active, editor.selection);
        if (!ctx.resolved || !ctx.range) {
          void vscode.window.showInformationMessage(
            ctx.reason ?? 'Select a snippet to propose a fix for.'
          );
          return;
        }
        targetRange = ctx.range;
      }
      await proposeAiFixWithPreview(editor.document, targetRange, { secrets: context.secrets });
    }
  );

  const aiSuggestTestsDisposable = vscode.commands.registerCommand(
    'muleguard.ai.suggestTests',
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Open a Mule flow XML file first.');
        return;
      }
      await suggestMissingTestsWithAi(editor.document, editor.selection, { secrets: context.secrets });
    }
  );

  const aiSummarizeReviewDisposable = vscode.commands.registerCommand(
    'muleguard.ai.summarizeReview',
    async () => {
      const root = await detectMuleAppRoot();
      if (!root) {
        void vscode.window.showWarningMessage('No Mule application root found.');
        return;
      }
      await summarizeReviewWithAi(root, { secrets: context.secrets });
    }
  );

  const reviewRamlDisposable = vscode.commands.registerCommand(
    'muleguard.reviewRaml',
    async (uri?: vscode.Uri) => {
      await executeReviewRamlCommand(ramlDiagnosticCollection, uri);
    }
  );

  const timerCleanupDisposable = new vscode.Disposable(() => {
    clearAllTimers();
  });

  statusBarItem.show();
  updateStatusBar();

  if (isEnabled()) {
    scanOpenDocuments();
    updateStatusBar();
    void discoverMuleAppRoots()
      .then((roots) => {
        if (roots.length > 0 || fs.existsSync(path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', 'pom.xml'))) {
          return runWorkspaceScan(false);
        }
        return undefined;
      })
      .catch((error) => {
        console.error('[MuleGuard Pro] Initial workspace scan failed:', error);
      });
  }

  context.subscriptions.push(
    diagnosticCollection,
    ramlDiagnosticCollection,
    statusBarItem,
    onOpenDisposable,
    onSaveDisposable,
    onChangeDisposable,
    onCreateDisposable,
    onRenameDisposable,
    onDeleteDisposable,
    onFoldersDisposable,
    onConfigDisposable,
    metaWatcher,
    codeActionsDisposable,
    hoverDisposable,
    dwHoverDisposable,
    treeViewDisposable,
    refreshExplorerDisposable,
    codeReviewDisposable,
    reviewChangesDisposable,
    showChangeImpactDisposable,
    generateFlowDiagramDisposable,
    visualizeFlowDisposable,
    envDiffDisposable,
    secretScannerDisposable,
    complexityMetricsDisposable,
    executiveReviewDisposable,
    explainDwlDisposable,
    createBaselineDisposable,
    compareDwlDisposable,
    generateFlowDocsDisposable,
    generateBadgeDisposable,
    notifySecureProviderDisposable,
    scanCommandDisposable,
    fixAllCommandDisposable,
    aiConfigureDisposable,
    aiTestConnectionDisposable,
    aiReviewSelectionDisposable,
    aiExplainSelectionDisposable,
    aiExplainFindingDisposable,
    aiExplainContextDisposable,
    aiExplainTransformDisposable,
    aiProposeFixDisposable,
    aiSuggestTestsDisposable,
    aiSummarizeReviewDisposable,
    reviewRamlDisposable,
    timerCleanupDisposable
  );
}

export function deactivate(): void {
  // All subscriptions and pending timers are cleaned up via context.subscriptions.
}
