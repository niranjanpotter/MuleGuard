import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ChecklistRow, QUALITY_CHECKLIST_45, Severity } from './checklist';
import { extractFlows, maskXmlComments, MuleFlow } from './diagnostics';
import { ProjectLayoutSummary, scanProjectLayout } from './flowExplorer';
import { ChecklistVerdict, computeMuleGuardScore, escapeHtml } from './types';
import {
  AppIndex,
  buildIndexForRoots,
  getAppIndexForUri,
  resolveAppErrorHandlerRef,
} from './workspaceIndex';

export interface AuditFinding {
  rowId: number;
  section: string;
  title: string;
  severity: Severity;
  verdict: ChecklistVerdict;
  evidence: string;
  file?: string;
  line?: number;
  fixRecommendation?: string;
}

export interface CodeReviewResult {
  muleRoot: string;
  timestamp: string;
  filesScanned: number;
  totalFindings: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  passedCount: number;
  failedCount: number;
  manualCount: number;
  notEvaluatedCount: number;
  notApplicableCount: number;
  evaluatedCount: number;
  totalAutomated: number;
  coveragePercent: number;
  insufficientEvidence: boolean;
  score: number | null;
  grade: string;
  findings: AuditFinding[];
  layoutSummary?: ProjectLayoutSummary;
}

/**
 * Finds all MuleSoft application roots in the current workspace.
 */
export function findMuleAppRoots(): string[] {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return [];
  }

  const roots: string[] = [];
  for (const folder of folders) {
    const fsPath = folder.uri.fsPath;
    if (
      fs.existsSync(path.join(fsPath, 'src', 'main', 'mule')) ||
      fs.existsSync(path.join(fsPath, 'mule-artifact.json'))
    ) {
      roots.push(fsPath);
    }
  }
  return roots;
}

/**
 * Step 1: Detect Mule App Root. Prompts user when multiple Mule applications are open.
 */
export async function detectMuleAppRoot(interactive = true): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }

  const roots = findMuleAppRoots();
  if (roots.length === 1) {
    return roots[0];
  }
  if (roots.length > 1) {
    if (!interactive) {
      const activeDocPath = vscode.window.activeTextEditor?.document.uri.fsPath;
      if (activeDocPath) {
        const matched = roots.find((r) =>
          activeDocPath.toLowerCase().startsWith(r.toLowerCase())
        );
        if (matched) {
          return matched;
        }
      }
      return roots[0];
    }
    const picked = await vscode.window.showQuickPick(
      roots.map((r) => ({ label: path.basename(r), description: r, root: r })),
      { placeHolder: 'Multiple Mule applications open — select which application to audit' }
    );
    return picked?.root;
  }

  // Fallback search for nested Mule projects
  try {
    const xmls = await vscode.workspace.findFiles('**/src/main/mule/**/*.xml', '**/node_modules/**');
    if (xmls.length > 0) {
      const match = /^(.*?)[/\\]src[/\\]main[/\\]mule/i.exec(xmls[0].fsPath);
      if (match?.[1]) {
        return match[1];
      }
    }
  } catch {
    // ignore in headless tests
  }

  return undefined;
}

function findLineNumber(text: string, regex: RegExp): number | undefined {
  const flags = regex.flags.replace('g', '');
  const single = new RegExp(regex.source, flags);
  const m = single.exec(text);
  if (!m) {
    return undefined;
  }
  let line = 1;
  for (let i = 0; i < m.index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

/**
 * Step 2 to 5: Run honest, evidence-backed Code Review rules on a single Mule project root.
 */
export async function runCodeReview(muleRoot: string): Promise<CodeReviewResult> {
  const findings: AuditFinding[] = [];
  let filesScanned = 0;

  const pomPath = path.join(muleRoot, 'pom.xml');
  const artifactPath = path.join(muleRoot, 'mule-artifact.json');
  const muleDir = path.join(muleRoot, 'src', 'main', 'mule');
  const resourcesDir = path.join(muleRoot, 'src', 'main', 'resources');
  const configDir = path.join(resourcesDir, 'config');
  const munitDir = path.join(muleRoot, 'src', 'test', 'munit');

  const hasPom = fs.existsSync(pomPath);
  const pomContent = hasPom ? fs.readFileSync(pomPath, 'utf8') : '';
  const hasArtifact = fs.existsSync(artifactPath);
  const artifactContent = hasArtifact ? fs.readFileSync(artifactPath, 'utf8') : '';

  const xmlFiles: { name: string; relPath: string; fullPath: string; content: string; masked: string; flows: MuleFlow[] }[] = [];
  if (fs.existsSync(muleDir)) {
    const readDir = (dir: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          readDir(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
          try {
            const content = fs.readFileSync(full, 'utf8');
            const masked = maskXmlComments(content);
            const flows = extractFlows(masked);
            xmlFiles.push({
              name: entry.name,
              relPath: path.relative(muleRoot, full).replace(/\\/g, '/'),
              fullPath: full,
              content,
              masked,
              flows,
            });
            filesScanned++;
          } catch {
            // ignore unreadable file
          }
        }
      }
    };
    readDir(muleDir);
  }

  const munitFiles: { name: string; content: string }[] = [];
  if (fs.existsSync(munitDir)) {
    const readMunitDir = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          readMunitDir(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
          try {
            munitFiles.push({ name: entry.name, content: fs.readFileSync(full, 'utf8') });
          } catch {
            // ignore
          }
        }
      }
    };
    readMunitDir(munitDir);
  }

  const isApikitProject = xmlFiles.some(
    (f) => /<apikit:router(?=[\s/>])/i.test(f.masked) || /<apikit:config(?=[\s/>])/i.test(f.masked)
  );
  const hasAnySecureProp = xmlFiles.some((f) => /\$\{secure::/.test(f.masked));
  const hasHttpListenerConfig = xmlFiles.some((f) => /<http:listener-config(?=[\s>])/i.test(f.masked));
  const hasHttpRequestConfig = xmlFiles.some((f) => /<http:request-config(?=[\s>])/i.test(f.masked));

  const hasAnyMuleArtifacts = hasPom || hasArtifact || filesScanned > 0;

  // V120-08: Build application-scoped index so checklist error-handler rows share dependency provenance with diagnostics.
  let appIndex: AppIndex | undefined;
  if (hasAnyMuleArtifacts) {
    try {
      const wsIdx = await buildIndexForRoots([muleRoot]);
      appIndex = getAppIndexForUri(wsIdx, muleRoot);
    } catch {
      appIndex = undefined;
    }
  }

  // Collect resolved error-handler references across flows
  const resolvedDependencyHandlers: Array<{ ref: string; artifact: string; resource?: string }> = [];
  const declaredExternalHandlers: string[] = [];
  const unknownDependencyHandlers: string[] = [];
  if (appIndex) {
    for (const flowList of appIndex.flows.values()) {
      for (const fl of flowList) {
        if (!fl.errorHandlerRef) continue;
        const prov = resolveAppErrorHandlerRef(appIndex, fl.errorHandlerRef);
        if (prov.state === 'dependency') {
          resolvedDependencyHandlers.push({
            ref: fl.errorHandlerRef,
            artifact: `${prov.artifact ?? 'dependency'}:${prov.version ?? ''}`,
            resource: prov.resource,
          });
        } else if (prov.state === 'declared-external') {
          declaredExternalHandlers.push(fl.errorHandlerRef);
        } else if (prov.state === 'unknown') {
          unknownDependencyHandlers.push(fl.errorHandlerRef);
        }
      }
    }
  }

  for (const row of QUALITY_CHECKLIST_45 as ChecklistRow[]) {
    if (row.type === 'MANUAL') {
      findings.push({
        rowId: row.id,
        section: row.section,
        title: row.title,
        severity: row.severity,
        verdict: 'MANUAL_REVIEW',
        evidence: 'Requires human code review or architectural sign-off',
      });
      continue;
    }

    if (!hasAnyMuleArtifacts) {
      findings.push({
        rowId: row.id,
        section: row.section,
        title: row.title,
        severity: row.severity,
        verdict: 'NOT_EVALUATED',
        evidence: 'Insufficient evidence: no pom.xml, mule-artifact.json, or src/main/mule/*.xml files present.',
      });
      continue;
    }

    const evalResult: {
      verdict: ChecklistVerdict;
      evidence: string;
      recommendation: string;
      filePath?: string;
      line?: number;
    } = {
      verdict: 'NOT_EVALUATED',
      evidence: 'No automated evaluator implemented for this checklist row.',
      recommendation: '',
    };

    const setEval = (
      passed: boolean,
      ev: string,
      rec = '',
      fp?: string,
      ln?: number
    ): void => {
      evalResult.verdict = passed ? 'PASSED' : 'FAILED';
      evalResult.evidence = ev;
      evalResult.recommendation = passed ? '' : rec;
      evalResult.filePath = fp;
      evalResult.line = ln;
    };

    switch (row.id) {
      case 6:
        setEval(
          hasPom && pomContent.includes('<project'),
          hasPom && pomContent.includes('<project')
            ? 'pom.xml is present and contains <project> root'
            : 'pom.xml is missing or malformed',
          'Ensure a valid Maven pom.xml exists at project root.',
          hasPom ? 'pom.xml' : undefined
        );
        break;

      case 7:
        setEval(
          hasArtifact && artifactContent.includes('minMuleVersion'),
          hasArtifact && artifactContent.includes('minMuleVersion')
            ? 'mule-artifact.json defines minMuleVersion'
            : 'mule-artifact.json missing or lacks minMuleVersion',
          'Add minMuleVersion to mule-artifact.json.',
          hasArtifact ? 'mule-artifact.json' : undefined
        );
        break;

      case 8:
        setEval(
          xmlFiles.length > 0,
          xmlFiles.length > 0
            ? `Found ${xmlFiles.length} flow XML file(s) in src/main/mule`
            : 'No flow XML files found in src/main/mule',
          'Add Mule configuration XML files under src/main/mule.'
        );
        break;

      case 9: {
        const hasConfigDir =
          fs.existsSync(configDir) && fs.readdirSync(configDir).length > 0;
        const hasRootProps =
          fs.existsSync(resourcesDir) &&
          fs.readdirSync(resourcesDir).some((n) => /\.(yaml|yml|properties)$/i.test(n));
        setEval(
          hasConfigDir || hasRootProps,
          hasConfigDir
            ? 'Configuration property files found in src/main/resources/config'
            : hasRootProps
            ? 'Property files found in src/main/resources'
            : 'No YAML or properties config files found under src/main/resources',
          'Externalize environment configuration files under src/main/resources.'
        );
        break;
      }

      case 10:
        setEval(
          munitFiles.length > 0,
          munitFiles.length > 0
            ? `Found ${munitFiles.length} MUnit suite XML file(s) in src/test/munit`
            : 'No MUnit suite files found in src/test/munit',
          'Add MUnit test suites under src/test/munit.'
        );
        break;

      case 11: {
        const match = hasPom ? /<artifactId>([^<]+)<\/artifactId>/.exec(pomContent) : null;
        const artifactId = match?.[1]?.trim() ?? '';
        if (!hasPom || !artifactId) {
          setEval(false, 'Cannot verify Maven artifactId: pom.xml or <artifactId> missing', 'Define a kebab-case <artifactId> in pom.xml.', 'pom.xml');
        } else {
          const ok = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(artifactId);
          setEval(
            ok,
            ok ? `Maven artifactId '${artifactId}' is kebab-case` : `Maven artifactId '${artifactId}' is not kebab-case`,
            'Rename <artifactId> to lowercase kebab-case.',
            'pom.xml',
            findLineNumber(pomContent, /<artifactId>/)
          );
        }
        break;
      }

      case 12: {
        const checkBackups = (dir: string): string | undefined => {
          if (!fs.existsSync(dir)) return undefined;
          return fs.readdirSync(dir).find((i) => i.endsWith('.bak') || i.includes('_backup') || i === 'backup');
        };
        const found = checkBackups(muleRoot) || checkBackups(muleDir);
        setEval(
          !found,
          !found ? 'No *.bak or *_backup files found in root or src/main/mule' : `Backup artifact detected: ${found}`,
          'Remove committed backup files from repository.',
          found
        );
        break;
      }

      case 18: {
        const log4jRel = 'src/main/resources/log4j2.xml';
        const log4jPath = path.join(muleRoot, log4jRel);
        setEval(
          fs.existsSync(log4jPath),
          fs.existsSync(log4jPath) ? 'log4j2.xml is present in src/main/resources' : 'log4j2.xml is missing',
          'Provide a configured log4j2.xml in src/main/resources.',
          log4jRel
        );
        break;
      }

      case 19: {
        if (xmlFiles.length === 0) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'No Mule XML files to inspect for correlationId logging';
          break;
        }
        const corrFile = xmlFiles.find((f) => /\bcorrelationId\b/.test(f.masked));
        setEval(
          Boolean(corrFile),
          corrFile ? `correlationId referenced in ${corrFile.relPath}` : 'No flow XML references correlationId',
          'Log #[correlationId] in entry/error loggers for end-to-end traceability.',
          corrFile?.relPath,
          corrFile ? findLineNumber(corrFile.content, /correlationId/) : undefined
        );
        break;
      }

      case 20: {
        const badLog = xmlFiles.find((f) =>
          /<(?:[\w-]+:)?logger\b[^>]+message\s*=\s*["'][^"']*\b(?:password|client_?secret|access_?token|api_?key)\b/i.test(
            f.masked
          )
        );
        setEval(
          !badLog,
          !badLog ? 'No literal credential field names detected inside logger message attributes' : `Potential sensitive field logged in ${badLog.relPath}`,
          'Mask or omit sensitive credential fields from logger messages.',
          badLog?.relPath,
          badLog ? findLineNumber(badLog.content, /<(?:[\w-]+:)?logger\b/i) : undefined
        );
        break;
      }

      case 22: {
        const debugFile = xmlFiles.find((f) => /<(?:[\w-]+:)?logger\b[^>]+level\s*=\s*["']DEBUG["']/i.test(f.masked));
        setEval(
          !debugFile,
          !debugFile ? 'No hardcoded level="DEBUG" loggers found in Mule XML flows' : `Hardcoded DEBUG logger found in ${debugFile.relPath}`,
          'Remove hardcoded DEBUG levels from flow XML and control via log4j2.xml.',
          debugFile?.relPath,
          debugFile ? findLineNumber(debugFile.content, /level\s*=\s*["']DEBUG["']/i) : undefined
        );
        break;
      }

      case 23: {
        if (xmlFiles.length === 0) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'No Mule XML flows present';
          break;
        }
        let missingFlow: { flow: string; file: string; line?: number } | undefined;
        for (const f of xmlFiles) {
          for (const fl of f.flows) {
            if (/^(get|post|put|patch|delete|head|options):\\/i.test(fl.name)) {
              continue; // APIkit routes rely on parent router handler unless checked deeply in workspaceIndex
            }
            const withoutTry = fl.body.replace(/<try\b[\s\S]*?<\/try>/gi, ' ');
            const hasFlowEh =
              /<error-handler(?=[\s/>])/.test(withoutTry) ||
              /<on-error-(?:propagate|continue)(?=[\s/>])/.test(withoutTry);
            if (!hasFlowEh) {
              missingFlow = { flow: fl.name, file: f.relPath };
              break;
            }
          }
          if (missingFlow) break;
        }
        setEval(
          !missingFlow,
          !missingFlow
            ? 'All top-level non-APIkit-route flows define or reference a flow-level error handler'
            : `Flow '${missingFlow.flow}' in ${missingFlow.file} lacks a flow-level <error-handler>`,
          'Add a flow-level <error-handler> (not solely inside a nested <try>) or ref to each top-level flow.',
          missingFlow?.file
        );
        break;
      }

      case 24: {
        const globalEhFile = xmlFiles.find((f) => /<error-handler\s+[^>]*?(?<![\w:-])name\s*=\s*["'][^"']+["']/i.test(f.masked));
        if (globalEhFile) {
          setEval(
            true,
            `Named global error-handler defined locally in ${globalEhFile.relPath}`,
            '',
            globalEhFile.relPath,
            findLineNumber(globalEhFile.content, /<error-handler\b/i)
          );
        } else if (resolvedDependencyHandlers.length > 0) {
          const dep = resolvedDependencyHandlers[0];
          setEval(
            true,
            `Named global error-handler '${dep.ref}' resolved from imported dependency ${dep.artifact}${dep.resource ? ` (${dep.resource})` : ''}`
          );
        } else if (declaredExternalHandlers.length > 0) {
          evalResult.verdict = 'NOT_EVALUATED';
          evalResult.evidence = `Error-handler '${declaredExternalHandlers[0]}' is declared via externalSymbols (implementation not locally inspected).`;
        } else if (unknownDependencyHandlers.length > 0) {
          evalResult.verdict = 'NOT_EVALUATED';
          evalResult.evidence = `Error-handler '${unknownDependencyHandlers[0]}' could not be inspected because its dependency artifact is unavailable locally.`;
        } else {
          setEval(
            false,
            'No local or imported named global <error-handler name="..."> resolved',
            'Define a shared named <error-handler> in global.xml or import a shared error-handler dependency.'
          );
        }
        break;
      }

      case 25: {
        const ehRouteFile = xmlFiles.find((f) => /<on-error-(?:propagate|continue)(?=[\s/>])/i.test(f.masked));
        if (ehRouteFile) {
          setEval(
            true,
            `Found explicit on-error-propagate/continue routing in ${ehRouteFile.relPath}`,
            '',
            ehRouteFile.relPath
          );
        } else if (resolvedDependencyHandlers.length > 0) {
          const dep = resolvedDependencyHandlers[0];
          setEval(
            true,
            `Error routing delegated to verified imported handler '${dep.ref}' (${dep.artifact}${dep.resource ? ` -> ${dep.resource}` : ''})`
          );
        } else if (declaredExternalHandlers.length > 0 || unknownDependencyHandlers.length > 0) {
          evalResult.verdict = 'NOT_EVALUATED';
          evalResult.evidence = `Error routing delegated to external/uninspected handler '${declaredExternalHandlers[0] ?? unknownDependencyHandlers[0]}'; internal propagation behavior could not be inspected.`;
        } else {
          setEval(
            false,
            'No on-error-propagate or on-error-continue scopes found in local or imported Mule XML',
            'Configure explicit on-error-propagate or on-error-continue blocks.'
          );
        }
        break;
      }

      case 29: {
        const credRegex = /\b(password|clientSecret|clientId|client_secret|client_id)\s*=\s*["'](?!\$\{|\#\[)[^"']+["']/i;
        const badCredFile = xmlFiles.find((f) => credRegex.test(f.masked));
        setEval(
          !badCredFile,
          !badCredFile
            ? 'No hardcoded password/clientSecret/clientId XML attributes detected in src/main/mule'
            : `Hardcoded credential attribute detected in ${badCredFile.relPath}`,
          'Externalize credentials using property placeholders and configure a secure property provider.',
          badCredFile?.relPath,
          badCredFile ? findLineNumber(badCredFile.content, credRegex) : undefined
        );
        break;
      }

      case 30:
        setEval(
          hasAnySecureProp,
          hasAnySecureProp
            ? 'Secure properties placeholders (${secure::...}) are used in flow XML'
            : 'No ${secure::...} placeholders found in src/main/mule',
          'Wrap sensitive properties with ${secure::...} or configured vault prefix.'
        );
        break;

      case 31: {
        const secCfgFile = xmlFiles.find((f) => /<secure-properties:config\b/i.test(f.masked));
        if (!secCfgFile && !hasAnySecureProp) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'No <secure-properties:config> or ${secure::...} usage present in application';
          break;
        }
        const hasAesCbc = xmlFiles.some(
          (f) => /algorithm\s*=\s*["']AES["']/i.test(f.masked) && /mode\s*=\s*["']CBC["']/i.test(f.masked)
        );
        setEval(
          hasAesCbc,
          hasAesCbc ? 'Mule Secure Properties config specifies AES-CBC' : 'Secure properties configured without explicit AES-CBC algorithm/mode',
          'Configure algorithm="AES" mode="CBC" on <secure-properties:config>.',
          secCfgFile?.relPath
        );
        break;
      }

      case 35: {
        if (!hasHttpListenerConfig) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'No <http:listener-config> declared in application';
          break;
        }
        const plainHttpFile = xmlFiles.find((f) => /<http:listener-connection\b[^>]+protocol\s*=\s*["']HTTP["']/i.test(f.masked));
        setEval(
          !plainHttpFile,
          !plainHttpFile ? 'No HTTP listener configured with plaintext protocol="HTTP"' : `Plaintext protocol="HTTP" listener found in ${plainHttpFile.relPath}`,
          'Use protocol="HTTPS" with <tls:context> for non-local listeners.',
          plainHttpFile?.relPath,
          plainHttpFile ? findLineNumber(plainHttpFile.content, /protocol\s*=\s*["']HTTP["']/i) : undefined
        );
        break;
      }

      case 36: {
        if (!hasHttpListenerConfig) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'No <http:listener-config> declared in application';
          break;
        }
        const hasTls = xmlFiles.some((f) => /<tls:context(?=[\s>])/i.test(f.masked));
        setEval(
          hasTls,
          hasTls ? 'Found <tls:context> definition in Mule configuration' : 'No <tls:context> found alongside <http:listener-config>',
          'Add <tls:context> keystore/truststore configuration to HTTP listener.'
        );
        break;
      }

      case 37: {
        const insecureTs = xmlFiles.find((f) => /<tls:trust-store\b[^>]*insecure\s*=\s*["']true["']/i.test(f.masked));
        setEval(
          !insecureTs,
          !insecureTs ? 'No <tls:trust-store insecure="true"> found' : `Certificate validation disabled via insecure="true" in ${insecureTs.relPath}`,
          'Remove insecure="true" and configure trusted CA store.',
          insecureTs?.relPath,
          insecureTs ? findLineNumber(insecureTs.content, /insecure\s*=\s*["']true["']/i) : undefined
        );
        break;
      }

      case 51: {
        const autoFile = xmlFiles.find((f) => /<api-gateway:autodiscovery(?=[\s/>])/i.test(f.masked));
        setEval(
          Boolean(autoFile),
          autoFile ? `<api-gateway:autodiscovery> configured in ${autoFile.relPath}` : 'No <api-gateway:autodiscovery> configured',
          'Add <api-gateway:autodiscovery> to link runtime with API Manager policies.',
          autoFile?.relPath
        );
        break;
      }

      case 52: {
        const autoFile = xmlFiles.find((f) => /<api-gateway:autodiscovery(?=[\s/>])/i.test(f.masked));
        if (!autoFile) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'No <api-gateway:autodiscovery> configured in application';
          break;
        }
        const badApiId = xmlFiles.find((f) => /<api-gateway:autodiscovery\b[^>]*apiId\s*=\s*["'][0-9]+["']/i.test(f.masked));
        setEval(
          !badApiId,
          !badApiId ? 'AutoDiscovery apiId uses a property placeholder' : `Hardcoded numeric apiId found in ${badApiId.relPath}`,
          'Use ${api.id} instead of a hardcoded numeric apiId.',
          badApiId?.relPath
        );
        break;
      }

      case 53: {
        if (!hasHttpListenerConfig) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'No <http:listener-config> declared in application';
          break;
        }
        const hardcodedPortFile = xmlFiles.find((f) => /<http:listener-connection\b[^>]*port\s*=\s*["'][0-9]{2,5}["']/i.test(f.masked));
        setEval(
          !hardcodedPortFile,
          !hardcodedPortFile ? 'HTTP listener port uses a property placeholder' : `Hardcoded numeric HTTP port found in ${hardcodedPortFile.relPath}`,
          'Externalize port to ${http.port}.',
          hardcodedPortFile?.relPath
        );
        break;
      }

      case 54: {
        if (!hasHttpRequestConfig) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'No <http:request-config> declared in application';
          break;
        }
        const missingTimeoutFile = xmlFiles.find((f) => {
          const m = /<http:request-config\b[\s\S]*?<\/http:request-config>/i.exec(f.masked);
          return m ? !/\bresponseTimeout\s*=/i.test(m[0]) : false;
        });
        setEval(
          !missingTimeoutFile,
          !missingTimeoutFile ? '<http:request-config> specifies responseTimeout' : `<http:request-config> missing responseTimeout in ${missingTimeoutFile.relPath}`,
          'Configure responseTimeout="${http.timeout.response}" on http:request-config.',
          missingTimeoutFile?.relPath
        );
        break;
      }

      case 66: {
        const badFlowFile = xmlFiles.find((f) =>
          f.flows.some(
            (fl) =>
              fl.name &&
              !/^(get|post|put|patch|delete|head|options):\\/i.test(fl.name) &&
              !/-main$/i.test(fl.name) &&
              !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(fl.name)
          )
        );
        const badFlowName = badFlowFile?.flows.find(
          (fl) =>
            fl.name &&
            !/^(get|post|put|patch|delete|head|options):\\/i.test(fl.name) &&
            !/-main$/i.test(fl.name) &&
            !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(fl.name)
        )?.name;
        setEval(
          !badFlowFile,
          !badFlowFile ? 'All non-APIkit flow names match kebab-case' : `Flow '${badFlowName}' in ${badFlowFile?.relPath} is not kebab-case`,
          'Rename flow to lowercase kebab-case.',
          badFlowFile?.relPath
        );
        break;
      }

      case 68: {
        const commentBlockRegex = /<!--[\s\S]*?<(?:flow|sub-flow|http:|db:|ee:transform|logger|choice|foreach)[\s\S]*?-->/i;
        const commentedFile = xmlFiles.find((f) => commentBlockRegex.test(f.content));
        setEval(
          !commentedFile,
          !commentedFile ? 'No commented-out Mule XML component blocks detected' : `Commented-out XML block found in ${commentedFile.relPath}`,
          'Remove dead commented-out XML blocks.',
          commentedFile?.relPath,
          commentedFile ? findLineNumber(commentedFile.content, commentBlockRegex) : undefined
        );
        break;
      }

      case 73: {
        if (!isApikitProject) {
          evalResult.verdict = 'NOT_APPLICABLE';
          evalResult.evidence = 'Not an APIkit router application';
          break;
        }
        const hasApikitErr = xmlFiles.some((f) => /APIKIT:(?:BAD_REQUEST|NOT_FOUND|METHOD_NOT_ALLOWED)/i.test(f.masked));
        setEval(
          hasApikitErr,
          hasApikitErr ? 'Standard APIKIT error mappings detected' : 'APIkit application missing APIKIT:* error-type mappings',
          'Add standard APIKIT error handlers (400/404/405/415/500).'
        );
        break;
      }

      case 76: {
        const mule3Regex = /<(?:message-properties-transformer|set-session-variable|copy-properties|expression-component)\b/i;
        const mule3File = xmlFiles.find((f) => mule3Regex.test(f.masked));
        setEval(
          !mule3File,
          !mule3File ? 'No legacy Mule 3 tags found' : `Deprecated Mule 3 tag found in ${mule3File.relPath}`,
          'Migrate Mule 3 components to Mule 4 equivalents.',
          mule3File?.relPath
        );
        break;
      }

      case 79: {
        if (!hasPom) {
          evalResult.verdict = 'NOT_EVALUATED';
          evalResult.evidence = 'pom.xml not present to check pinned versions';
          break;
        }
        const unpinned = /<version>\s*(?:LATEST|RELEASE)\s*<\/version>/i.test(pomContent);
        setEval(
          !unpinned,
          !unpinned ? 'No LATEST or RELEASE dependency versions found in pom.xml' : 'Unpinned LATEST/RELEASE version detected in pom.xml',
          'Pin explicit dependency and plugin versions in pom.xml.',
          'pom.xml'
        );
        break;
      }

      case 82: {
        if (!hasPom) {
          evalResult.verdict = 'NOT_EVALUATED';
          evalResult.evidence = 'pom.xml not present';
          break;
        }
        const hasSnapshot = /-SNAPSHOT<\/version>/i.test(pomContent);
        setEval(
          !hasSnapshot,
          !hasSnapshot ? 'No SNAPSHOT versions present in pom.xml' : 'SNAPSHOT dependency or artifact version found in pom.xml',
          'Resolve SNAPSHOT versions before release.',
          'pom.xml',
          findLineNumber(pomContent, /-SNAPSHOT<\/version>/i)
        );
        break;
      }

      default:
        evalResult.verdict = 'NOT_EVALUATED';
        evalResult.evidence = 'No automated evaluator implemented for this checklist row.';
        evalResult.recommendation = '';
        break;
    }

    findings.push({
      rowId: row.id,
      section: row.section,
      title: row.title,
      severity: row.severity,
      verdict: evalResult.verdict,
      evidence: evalResult.evidence,
      file: evalResult.filePath,
      line: evalResult.line,
      fixRecommendation: evalResult.verdict === 'FAILED' ? evalResult.recommendation : undefined,
    });
  }

  let layoutSummary: ProjectLayoutSummary | undefined;
  if (hasAnyMuleArtifacts) {
    try {
      layoutSummary = await scanProjectLayout();
      const layoutPassed = layoutSummary.fixturesUnderMainResources === 0;
      findings.push({
        rowId: 99,
        section: 'Project Layout & DataWeave',
        title: 'DataWeave scripts separated from test fixtures',
        severity: 'LOW',
        verdict: layoutPassed ? 'PASSED' : 'FAILED',
        evidence: layoutPassed
          ? `Detected ${layoutSummary.dwlByEnv.size} environment folder(s), ${layoutSummary.fixtureCount} test fixture(s), and ${layoutSummary.driftedDwl.length} drifted DWL file(s).`
          : `Found ${layoutSummary.fixturesUnderMainResources} test fixture(s) placed inside src/main/resources.`,
        fixRecommendation: layoutPassed
          ? undefined
          : 'Move test fixture .dwl payloads into src/test/resources/ so they are excluded from production packaging.',
      });
    } catch {
      // Ignore layout scan errors when workspace folders are unavailable in isolated runs
    }
  }

  const failedFindings = findings.filter((f) => f.verdict === 'FAILED');
  const highCount = failedFindings.filter((f) => f.severity === 'HIGH').length;
  const mediumCount = failedFindings.filter((f) => f.severity === 'MEDIUM').length;
  const lowCount = failedFindings.filter((f) => f.severity === 'LOW').length;
  const passedCount = findings.filter((f) => f.verdict === 'PASSED').length;
  const failedCount = failedFindings.length;
  const manualCount = findings.filter((f) => f.verdict === 'MANUAL_REVIEW').length;
  const notEvaluatedCount = findings.filter((f) => f.verdict === 'NOT_EVALUATED').length;
  const notApplicableCount = findings.filter((f) => f.verdict === 'NOT_APPLICABLE').length;

  const summary = computeMuleGuardScore({
    passedCount,
    failedCount,
    highFailedCount: highCount,
    mediumFailedCount: mediumCount,
    lowFailedCount: lowCount,
    notEvaluatedCount,
    notApplicableCount,
    manualCount,
  });

  return {
    muleRoot,
    timestamp: new Date().toISOString(),
    filesScanned,
    totalFindings: failedCount,
    highCount,
    mediumCount,
    lowCount,
    passedCount,
    failedCount,
    manualCount,
    notEvaluatedCount,
    notApplicableCount,
    evaluatedCount: summary.evaluatedCount,
    totalAutomated: summary.totalAutomated,
    coveragePercent: summary.coveragePercent,
    insufficientEvidence: summary.insufficientEvidence,
    score: summary.score,
    grade: summary.grade,
    findings,
    layoutSummary,
  };
}

/**
 * Step 6: Write code-review-report.md with honest verdict breakdown.
 */
export function generateMarkdownReport(result: CodeReviewResult): string {
  const highIssues = result.findings.filter((f) => f.verdict === 'FAILED' && f.severity === 'HIGH');
  const mediumIssues = result.findings.filter((f) => f.verdict === 'FAILED' && f.severity === 'MEDIUM');
  const lowIssues = result.findings.filter((f) => f.verdict === 'FAILED' && f.severity === 'LOW');
  const manualIssues = result.findings.filter((f) => f.verdict === 'MANUAL_REVIEW');
  const notEvaluatedIssues = result.findings.filter((f) => f.verdict === 'NOT_EVALUATED');
  const notApplicableIssues = result.findings.filter((f) => f.verdict === 'NOT_APPLICABLE');
  const passedIssues = result.findings.filter((f) => f.verdict === 'PASSED');

  const scoreLine = result.insufficientEvidence
    ? '**Insufficient Evidence** (0 automated checklist rules evaluated)'
    : `**${result.score}/100 (Grade ${result.grade})** across ${result.evaluatedCount}/${result.totalAutomated} evaluated automated checks (${result.coveragePercent}% automation coverage)`;

  return `# MuleGuard Code Review Report

**Project Root:** \`${path.basename(result.muleRoot)}\`  
**Generated:** ${result.timestamp}  
**Files Scanned:** ${result.filesScanned}  
**Automated Check Score:** ${scoreLine}  

> Automated checks cover verifiable static indicators only. Review findings require source verification, and \`NOT_EVALUATED\` / \`MANUAL_REVIEW\` items are never counted as passes.

---

## 1. Executive Summary & Coverage Breakdown

| Metric | Count | Status |
| :--- | :--- | :--- |
| **Failed (High Severity)** | ${result.highCount} | ${result.highCount > 0 ? '❌ Action Required' : 'ℹ️ None Failed'} |
| **Failed (Medium Severity)** | ${result.mediumCount} | ${result.mediumCount > 0 ? '⚠️ Attention Needed' : 'ℹ️ None Failed'} |
| **Failed (Low Severity)** | ${result.lowCount} | ℹ️ Notice |
| **Automated Checks Passed** | ${result.passedCount} | ✅ Evaluated Pass (${result.evaluatedCount} total evaluated) |
| **Not Evaluated (No Automator)** | ${result.notEvaluatedCount} | ⚪ Excluded from Score |
| **Not Applicable** | ${result.notApplicableCount} | ➖ Excluded (With Reason) |
| **Manual Verification Items** | ${result.manualCount} | 📋 Human Review Required |

---

## 2. Failed Checks (${result.totalFindings})

### High Severity (${result.highCount})
${highIssues.length === 0 ? '*No evaluated HIGH severity checks failed.*' : highIssues.map((f) => `
#### [HIGH] Row ${f.rowId}: ${f.title}
- **Section:** ${f.section}
- **Evidence:** ${f.evidence}${f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ''}\`)` : ''}
${f.fixRecommendation ? `- **Recommended Fix:** ${f.fixRecommendation}` : ''}`).join('\n')}

### Medium Severity (${result.mediumCount})
${mediumIssues.length === 0 ? '*No evaluated MEDIUM severity checks failed.*' : mediumIssues.map((f) => `
#### [MEDIUM] Row ${f.rowId}: ${f.title}
- **Section:** ${f.section}
- **Evidence:** ${f.evidence}${f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ''}\`)` : ''}
${f.fixRecommendation ? `- **Recommended Fix:** ${f.fixRecommendation}` : ''}`).join('\n')}

### Low Severity (${result.lowCount})
${lowIssues.length === 0 ? '*No evaluated LOW severity checks failed.*' : lowIssues.map((f) => `
#### [LOW] Row ${f.rowId}: ${f.title}
- **Section:** ${f.section}
- **Evidence:** ${f.evidence}${f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ''}\`)` : ''}
${f.fixRecommendation ? `- **Recommended Fix:** ${f.fixRecommendation}` : ''}`).join('\n')}

---

## 3. Manual Verification Items (${result.manualCount})

${manualIssues.map((f) => `- [ ] **Row ${f.rowId} (${f.section}):** ${f.title} — *${f.evidence}*`).join('\n')}

---

## 4. Not Evaluated Automated Rows (${result.notEvaluatedCount}) & Not Applicable (${result.notApplicableCount})

${notEvaluatedIssues.length === 0 ? '*All automated rows have evaluators.*' : notEvaluatedIssues.map((f) => `- ⚪ **Row ${f.rowId} (${f.section}):** ${f.title} — *${f.evidence}*`).join('\n')}

${notApplicableIssues.map((f) => `- ➖ **Row ${f.rowId} (${f.section}):** ${f.title} — *${f.evidence}*`).join('\n')}

---

## 5. Passed Evaluated Rules (${result.passedCount})

${passedIssues.length === 0 ? '*No automated checks evaluated as PASSED.*' : passedIssues.map((f) => `- ✅ **Row ${f.rowId} (${f.section}):** ${f.title} — *${f.evidence}*`).join('\n')}

---

## 6. Detected Project Layout

${result.layoutSummary ? `\`\`\`text
${path.basename(result.muleRoot)}/
├── src/main/mule/ (${result.filesScanned} XML file(s))
├── src/main/resources/dwl/
${Array.from(result.layoutSummary.dwlByEnv.entries()).map(([env, count]) => `│   ├── ${env}/ (${count} script(s))`).join('\n') || '│   └── (no per-env folders detected)'}
│   └── shared (${result.layoutSummary.sharedDwlCount} script(s))
└── src/test/resources/ (${result.layoutSummary.fixtureCount} fixture(s))
\`\`\`
${result.layoutSummary.driftedDwl.length > 0 ? `\n**BP-11 Environment Drift Detected (${result.layoutSummary.driftedDwl.length} file(s)):**\n` + result.layoutSummary.driftedDwl.slice(0, 10).map((d) => `- \`${escapeHtml(d.relativeName)}\` differs from \`${d.referenceEnv}\` in: ${d.driftedEnvs.join(', ')}`).join('\n') : '\n✅ No cross-environment DWL drift detected in scanned folders.'}` : '*Layout scan skipped.*'}

---
*Static review model generated by MuleGuard. Not a runtime execution guarantee.*
`;
}

/**
 * Step 7: Run code review workflow and open code-review-report.md.
 */
export async function executeCodeReviewWorkflow(): Promise<void> {
  const root = await detectMuleAppRoot(true);
  if (!root) {
    void vscode.window.showErrorMessage('MuleGuard: Could not locate a MuleSoft application root (src/main/mule or mule-artifact.json).');
    return;
  }

  void vscode.window.showInformationMessage('MuleGuard: Running Code Review audit...');
  const result = await runCodeReview(root);
  const reportMarkdown = generateMarkdownReport(result);

  const reportPath = path.join(root, 'code-review-report.md');
  fs.writeFileSync(reportPath, reportMarkdown, 'utf8');

  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(reportPath));
  await vscode.window.showTextDocument(doc, { preview: false });

  const scoreMsg = result.insufficientEvidence
    ? 'Insufficient Evidence (0 checks evaluated)'
    : `Evaluated Pass Rate: ${result.score}/100 (${result.evaluatedCount}/${result.totalAutomated} automated checks evaluated)`;

  void vscode.window.showInformationMessage(
    `MuleGuard Review Complete! ${scoreMsg}. Failed: ${result.totalFindings} (High: ${result.highCount}, Medium: ${result.mediumCount}).`
  );
}
