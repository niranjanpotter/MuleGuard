import * as path from 'path';

/**
 * Side-effect module imported first by `mcpServer.ts` so standalone Node execution
 * (`node out/mcpServer.js <workspaceRoots...>`) outside VS Code Extension Host has a
 * minimal read-only `vscode` shim. When running inside VS Code or tests that already
 * provide/mock `vscode`, `require('vscode')` succeeds and nothing is modified.
 */
function installVscodeFallbackShim(): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('vscode');
    return;
  } catch {
    // Standalone CLI launch outside VS Code
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const NodeModule = require('module') as {
    prototype: { require: (this: unknown, id: string) => unknown };
  };
  const origRequire = NodeModule.prototype.require;
  const shim = {
    Uri: {
      file: (fsPath: string) => ({
        fsPath: path.resolve(fsPath),
        path: '/' + path.resolve(fsPath).replace(/\\/g, '/'),
        scheme: 'file',
        toString: () => 'file:///' + path.resolve(fsPath).replace(/\\/g, '/'),
      }),
    },
    Position: class Position {
      constructor(public line: number, public character: number) {}
    },
    Range: class Range {
      public start: { line: number; character: number };
      public end: { line: number; character: number };
      constructor(
        a: number | { line: number; character: number },
        b?: number | { line: number; character: number },
        c?: number,
        d?: number
      ) {
        if (typeof a === 'number') {
          this.start = { line: a, character: Number(b ?? 0) };
          this.end = { line: Number(c ?? a), character: Number(d ?? 0) };
        } else {
          this.start = a;
          this.end = (b as { line: number; character: number }) ?? a;
        }
      }
    },
    Diagnostic: class Diagnostic {
      public source?: string;
      public code?: string;
      constructor(
        public range: unknown,
        public message: string,
        public severity: number = 1
      ) {}
    },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    EndOfLine: { LF: 1, CRLF: 2 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    TreeItem: class TreeItem {
      constructor(public label: string, public collapsibleState?: number) {}
    },
    ThemeIcon: class ThemeIcon {
      constructor(public id: string) {}
    },
    EventEmitter: class EventEmitter {
      public event = () => ({ dispose: () => {} });
      public fire(): void {}
    },
    workspace: {
      workspaceFolders: [],
      textDocuments: [],
      getConfiguration: () => ({
        get: (_k: string, def: unknown) => def,
      }),
      getWorkspaceFolder: () => undefined,
      findFiles: async () => [],
    },
    window: {
      activeTextEditor: undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
    },
  };

  NodeModule.prototype.require = function (this: unknown, id: string): unknown {
    if (id === 'vscode') {
      return shim;
    }
    // eslint-disable-next-line prefer-rest-params
    return origRequire.apply(this, arguments as unknown as [string]);
  };
}

installVscodeFallbackShim();
