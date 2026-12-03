import * as path from 'path';
import * as vscode from 'vscode';
import { reviewRamlContract } from './ramlAnalyzer';
import { discoverRamlRootDocuments } from './ramlParser';

/**
 * Interactive VS Code command `muleguard.reviewRaml` (Ctrl+Alt+M, L / Cmd+Alt+M, L).
 * Supports standalone RAML-only folders with no pom.xml or src/main/mule, as well as
 * fragments and embedded Mule API contracts.
 */
export async function executeReviewRamlCommand(
  diagnosticCollection?: vscode.DiagnosticCollection,
  targetUri?: vscode.Uri
): Promise<void> {
  const activeDoc = vscode.window.activeTextEditor?.document;
  let chosenFile = targetUri?.fsPath;

  if (!chosenFile && activeDoc && activeDoc.fileName.toLowerCase().endsWith('.raml')) {
    chosenFile = activeDoc.uri.fsPath;
  }

  const folders = vscode.workspace.workspaceFolders ?? [];
  const workspaceRoot = folders[0]?.uri.fsPath;

  if (!chosenFile) {
    const discovered: string[] = [];
    for (const wf of folders) {
      discovered.push(...discoverRamlRootDocuments(wf.uri.fsPath));
    }
    if (discovered.length === 1) {
      chosenFile = discovered[0];
    } else if (discovered.length > 1) {
      const picked = await vscode.window.showQuickPick(
        discovered.map((f) => ({
          label: path.basename(f),
          description: workspaceRoot ? path.relative(workspaceRoot, f) : f,
          filePath: f,
        })),
        { placeHolder: 'Select root RAML 1.0 API document to review' }
      );
      if (!picked) return;
      chosenFile = picked.filePath;
    } else {
      void vscode.window.showInformationMessage(
        'MuleGuard RAML Review: Open a .raml file or workspace containing a `#%RAML 1.0` contract.'
      );
      return;
    }
  }

  const pkgRoot =
    folders.find((wf) => path.resolve(chosenFile!).toLowerCase().startsWith(path.resolve(wf.uri.fsPath).toLowerCase()))
      ?.uri.fsPath ?? path.dirname(chosenFile);

  const result = reviewRamlContract(chosenFile, pkgRoot);

  // Publish RAML findings to Problems panel grouped by file
  if (diagnosticCollection) {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const f of result.findings) {
      const list = byFile.get(f.file) ?? [];
      const ln = Math.max(0, f.line - 1);
      const sev =
        f.severity === 'error'
          ? vscode.DiagnosticSeverity.Error
          : f.severity === 'info'
          ? vscode.DiagnosticSeverity.Information
          : vscode.DiagnosticSeverity.Warning;
      const d = new vscode.Diagnostic(new vscode.Range(ln, 0, ln, 80), f.message, sev);
      d.source = 'MuleGuard RAML';
      d.code = f.ruleId;
      list.push(d);
      byFile.set(f.file, list);
    }
    for (const [filePath, diags] of byFile.entries()) {
      diagnosticCollection.set(vscode.Uri.file(filePath), diags);
    }
  }

  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: result.markdown,
  });
  await vscode.window.showTextDocument(doc, { preview: true });
}
