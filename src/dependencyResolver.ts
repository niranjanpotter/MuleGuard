import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { ExternalSymbolContract } from './config';
import { SymbolProvenance, SymbolResolutionState } from './types';

export interface PomDependency {
  groupId: string;
  artifactId: string;
  version: string;
  versionResolved: boolean;
  classifier?: string;
  scope?: string;
  isMulePlugin: boolean;
  isMuleLibraryCandidate: boolean;
}

export interface PomParseResult {
  groupId?: string;
  artifactId?: string;
  version?: string;
  muleRuntimeVersion?: string;
  properties: Record<string, string>;
  dependencies: PomDependency[];
  parseError?: string;
}

export interface DependencySymbol {
  kind: 'flow' | 'sub-flow' | 'error-handler';
  name: string;
  hasLogger: boolean;
  artifact: string; // groupId:artifactId
  version: string;
  resource: string;
}

export interface DependencyInspectionResult {
  mavenRepoPath: string;
  pom?: PomParseResult;
  imports: string[];
  inspectedArtifacts: Array<{
    artifact: string;
    version: string;
    jarPath: string;
    status: 'inspected' | 'missing' | 'unsafe' | 'error';
    note?: string;
  }>;
  unavailableDependencies: Array<{ artifact: string; version: string; reason: string }>;
  flows: Map<string, DependencySymbol[]>;
  errorHandlers: Map<string, DependencySymbol[]>;
}

const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024; // 25 MB cap
const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_XML_ENTRY_BYTES = 2 * 1024 * 1024; // 2 MB cap per XML

interface CachedArchiveSymbols {
  sha256: string;
  entries: Map<string, { flows: Array<{ name: string; kind: 'flow' | 'sub-flow'; hasLogger: boolean }>; errorHandlers: string[] }>;
}

const archiveCache = new Map<string, CachedArchiveSymbols>();

export function invalidateDependencyCache(): void {
  archiveCache.clear();
}

export function resolveMavenRepoPath(configuredRepo?: string): string {
  if (configuredRepo && configuredRepo.trim()) {
    return path.resolve(configuredRepo.trim());
  }
  if (process.env.M2_REPO && process.env.M2_REPO.trim()) {
    return path.resolve(process.env.M2_REPO.trim());
  }
  return path.join(os.homedir(), '.m2', 'repository');
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

function extractXmlTagText(block: string, tagName: string): string | undefined {
  const m = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i').exec(block);
  return m?.[1]?.trim();
}

function resolvePropertiesInString(
  raw: string | undefined,
  props: Record<string, string>
): { value: string; resolved: boolean } {
  if (!raw) {
    return { value: '', resolved: false };
  }
  let current = raw.trim();
  for (let pass = 0; pass < 5; pass++) {
    let changed = false;
    current = current.replace(/\$\{([^}]+)\}/g, (full, key) => {
      const found = props[key.trim()];
      if (found !== undefined && found !== full) {
        changed = true;
        return found;
      }
      return full;
    });
    if (!changed) break;
  }
  return {
    value: current,
    resolved: current.length > 0 && !/\$\{[^}]+\}/.test(current),
  };
}

/**
 * Parses `pom.xml` without executing Maven/repository code: extracts properties, local parent
 * inheritance (bounded), dependencyManagement, and dependencies with classifier metadata.
 */
export function parsePomXml(pomPath: string, depth = 0): PomParseResult {
  try {
    const raw = fs.readFileSync(pomPath, 'utf8');
    const clean = stripXmlComments(raw);
    const props: Record<string, string> = {};
    const managedVersions = new Map<string, string>();

    // Parent properties & optional bounded local parent POM inheritance
    const parentBlock = /<parent>([\s\S]*?)<\/parent>/i.exec(clean)?.[1] ?? '';
    const parentVersion = extractXmlTagText(parentBlock, 'version');
    const parentGroup = extractXmlTagText(parentBlock, 'groupId');
    const parentRelPathRaw = extractXmlTagText(parentBlock, 'relativePath');

    if (depth < 2 && parentBlock && parentRelPathRaw !== '') {
      const rel = parentRelPathRaw ?? '../pom.xml';
      const candidateParent = path.resolve(path.dirname(pomPath), rel);
      const resolvedParent = fs.existsSync(candidateParent) && fs.statSync(candidateParent).isDirectory()
        ? path.join(candidateParent, 'pom.xml')
        : candidateParent;
      if (fs.existsSync(resolvedParent) && fs.statSync(resolvedParent).isFile()) {
        const parentPom = parsePomXml(resolvedParent, depth + 1);
        Object.assign(props, parentPom.properties);
        if (parentPom.version) props['project.parent.version'] = parentPom.version;
        if (parentPom.groupId) props['project.parent.groupId'] = parentPom.groupId;
        // Inherit parent dependencyManagement if parsed
        try {
          const parentClean = stripXmlComments(fs.readFileSync(resolvedParent, 'utf8'));
          const pDmBlock = /<dependencyManagement>([\s\S]*?)<\/dependencyManagement>/i.exec(parentClean)?.[1] ?? '';
          for (const dmMatch of pDmBlock.matchAll(/<dependency>([\s\S]*?)<\/dependency>/gi)) {
            const g = resolvePropertiesInString(extractXmlTagText(dmMatch[1], 'groupId'), props).value;
            const a = resolvePropertiesInString(extractXmlTagText(dmMatch[1], 'artifactId'), props).value;
            const v = extractXmlTagText(dmMatch[1], 'version') ?? '';
            if (g && a && v) {
              managedVersions.set(`${g}:${a}`, v);
            }
          }
        } catch {
          // Non-fatal
        }
      }
    }

    const rootWithoutSubSections = clean
      .replace(/<parent>[\s\S]*?<\/parent>/gi, '')
      .replace(/<dependencies>[\s\S]*?<\/dependencies>/gi, '')
      .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/gi, '')
      .replace(/<build>[\s\S]*?<\/build>/gi, '');

    const groupId = extractXmlTagText(rootWithoutSubSections, 'groupId') ?? parentGroup;
    const artifactId = extractXmlTagText(rootWithoutSubSections, 'artifactId');
    const version = extractXmlTagText(rootWithoutSubSections, 'version') ?? parentVersion;

    if (groupId) props['project.groupId'] = groupId;
    if (artifactId) props['project.artifactId'] = artifactId;
    if (version) props['project.version'] = version;

    const propsBlock = /<properties>([\s\S]*?)<\/properties>/i.exec(clean)?.[1] ?? '';
    const propRegex = /<([a-zA-Z0-9_.-]+)>([\s\S]*?)<\/\1>/g;
    let pm: RegExpExecArray | null;
    while ((pm = propRegex.exec(propsBlock)) !== null) {
      props[pm[1].trim()] = pm[2].trim();
    }

    // Collect dependencyManagement managed versions (child overrides parent)
    const dmBlock = /<dependencyManagement>([\s\S]*?)<\/dependencyManagement>/i.exec(clean)?.[1] ?? '';
    for (const dmMatch of dmBlock.matchAll(/<dependency>([\s\S]*?)<\/dependency>/gi)) {
      const g = resolvePropertiesInString(extractXmlTagText(dmMatch[1], 'groupId'), props).value;
      const a = resolvePropertiesInString(extractXmlTagText(dmMatch[1], 'artifactId'), props).value;
      const v = extractXmlTagText(dmMatch[1], 'version') ?? '';
      if (g && a && v) {
        managedVersions.set(`${g}:${a}`, v);
      }
    }

    const mainDepsBlock = clean
      .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/gi, '')
      .match(/<dependencies>([\s\S]*?)<\/dependencies>/i)?.[1] ?? '';

    const dependencies: PomDependency[] = [];
    for (const depMatch of mainDepsBlock.matchAll(/<dependency>([\s\S]*?)<\/dependency>/gi)) {
      const block = depMatch[1];
      const depGroupRes = resolvePropertiesInString(extractXmlTagText(block, 'groupId'), props);
      const depArtRes = resolvePropertiesInString(extractXmlTagText(block, 'artifactId'), props);
      const depGroup = depGroupRes.value;
      const depArt = depArtRes.value;
      if (!depGroup || !depArt) continue;

      const rawVer =
        extractXmlTagText(block, 'version') ??
        managedVersions.get(`${depGroup}:${depArt}`) ??
        '';
      const resolvedVer = resolvePropertiesInString(rawVer, props);
      const classifier = extractXmlTagText(block, 'classifier');
      const scope = extractXmlTagText(block, 'scope');

      const isMulePlugin = (classifier ?? '').toLowerCase() === 'mule-plugin';
      const isRuntimeConnectorGroup =
        depGroup === 'org.mule.connectors' ||
        depGroup === 'org.mule.modules' ||
        depGroup === 'org.mule.runtime' ||
        depGroup === 'com.mulesoft.connectors' ||
        depGroup === 'com.mulesoft.munit';

      // Standard runtime/connector groups contribute connector operations, whereas non-connector
      // dependencies (plain JARs or organizational custom mule-plugins) can export Mule XML resources.
      const isMuleLibraryCandidate = !isRuntimeConnectorGroup;

      dependencies.push({
        groupId: depGroup,
        artifactId: depArt,
        version: resolvedVer.value,
        versionResolved: resolvedVer.resolved,
        classifier,
        scope,
        isMulePlugin,
        isMuleLibraryCandidate,
      });
    }

    return {
      groupId,
      artifactId,
      version,
      muleRuntimeVersion: props['app.runtime'],
      properties: props,
      dependencies,
    };
  } catch (err) {
    return {
      properties: {},
      dependencies: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Extracts `<import file="..."/>` resource names from Mule XML text.
 */
export function extractMuleImports(maskedXmlText: string): string[] {
  const imports: string[] = [];
  const regex = /<import\b[^>]*\bfile\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(maskedXmlText)) !== null) {
    const raw = m[1].trim().replace(/^classpath:/i, '');
    if (raw) {
      imports.push(raw);
    }
  }
  return imports;
}

function isSafeZipEntryName(name: string): boolean {
  if (!name || name.includes('\0') || name.startsWith('/') || name.startsWith('\\')) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(name)) {
    return false;
  }
  const segments = name.replace(/\\/g, '/').split('/');
  if (segments.some((s) => s === '..')) {
    return false;
  }
  return true;
}

/**
 * Parses a local ZIP/JAR archive in-memory using bounded ZIP Central Directory reading.
 * Rejects path traversal entries, oversized archives, and entry bombs without writing anything to disk.
 */
export function readSafeXmlEntriesFromJar(
  jarPath: string
): { entries: Map<string, string>; error?: string } {
  const result = new Map<string, string>();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(jarPath);
  } catch (err) {
    return { entries: result, error: `Cannot stat archive: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (stat.size > MAX_ARCHIVE_BYTES) {
    return { entries: result, error: `Archive exceeds ${MAX_ARCHIVE_BYTES} byte safety bound.` };
  }

  const buf = fs.readFileSync(jarPath);

  // Locate End of Central Directory signature 0x06054b50 from end (max comment 65535 + 22 bytes)
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    return { entries: result, error: 'Invalid JAR/ZIP archive (missing EOCD record).' };
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ARCHIVE_ENTRIES) {
    return { entries: result, error: `Archive entry count (${totalEntries}) exceeds safety limit (${MAX_ARCHIVE_ENTRIES}).` };
  }

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= eocdOffset; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) {
      break;
    }
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const fileNameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const fileName = buf.toString('utf8', ptr + 46, ptr + 46 + fileNameLen);
    ptr += 46 + fileNameLen + extraLen + commentLen;

    if (!isSafeZipEntryName(fileName)) {
      return { entries: new Map(), error: `Rejected unsafe archive entry path: ${fileName}` };
    }

    if (!fileName.toLowerCase().endsWith('.xml')) {
      continue;
    }
    if (uncompressedSize > MAX_XML_ENTRY_BYTES || compressedSize > MAX_ARCHIVE_BYTES) {
      continue;
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }

    const lfNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      continue;
    }

    const slice = buf.subarray(dataStart, dataEnd);
    try {
      let xmlBuf: Buffer;
      if (compressionMethod === 0) {
        xmlBuf = slice;
      } else if (compressionMethod === 8) {
        xmlBuf = zlib.inflateRawSync(slice, { maxOutputLength: MAX_XML_ENTRY_BYTES });
      } else {
        continue;
      }
      result.set(fileName.replace(/\\/g, '/'), xmlBuf.toString('utf8'));
    } catch {
      // Skip malformed zip entry without throwing
    }
  }

  return { entries: result };
}

function parseSymbolsFromXml(xmlText: string): {
  flows: Array<{ name: string; kind: 'flow' | 'sub-flow'; hasLogger: boolean }>;
  errorHandlers: string[];
} {
  const masked = xmlText.replace(/<!--[\s\S]*?(?:-->|$)/g, (c) => c.replace(/[^\r\n]/g, ' '));
  const flows: Array<{ name: string; kind: 'flow' | 'sub-flow'; hasLogger: boolean }> = [];
  const errorHandlers: string[] = [];

  const ehRegex = /<error-handler\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = ehRegex.exec(masked)) !== null) {
    errorHandlers.push(m[1].trim());
  }

  const flowRegex = /<(flow|sub-flow)\s+[^>]*?(?<![\w:-])name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/\1\s*>/gi;
  while ((m = flowRegex.exec(masked)) !== null) {
    const kind = m[1].toLowerCase() as 'flow' | 'sub-flow';
    const name = m[2].trim();
    const body = m[3];
    const hasLogger = /<(?:[\w-]+:)?logger(?=[\s/>])/i.test(body);
    flows.push({ name, kind, hasLogger });
  }

  return { flows, errorHandlers };
}

function findArtifactJarInRepo(repoRoot: string, dep: PomDependency): string | undefined {
  if (!dep.versionResolved || !dep.version) {
    return undefined;
  }
  const groupPath = path.join(repoRoot, ...dep.groupId.split('.'), dep.artifactId, dep.version);
  if (!fs.existsSync(groupPath)) {
    return undefined;
  }
  const classifierPart = dep.classifier ? `-${dep.classifier}` : '';
  const exactJar = path.join(groupPath, `${dep.artifactId}-${dep.version}${classifierPart}.jar`);
  if (fs.existsSync(exactJar)) {
    return exactJar;
  }
  const plainJar = path.join(groupPath, `${dep.artifactId}-${dep.version}.jar`);
  if (fs.existsSync(plainJar)) {
    return plainJar;
  }
  return undefined;
}

/**
 * Inspects POM dependencies, local `.m2` JAR archives, and `<import file="..."/>` visibility
 * strictly for a single Mule application root. Zero network access; offline by default.
 */
export function inspectAppDependencies(
  appRoot: string,
  imports: string[],
  configuredMavenRepo?: string
): DependencyInspectionResult {
  const mavenRepoPath = resolveMavenRepoPath(configuredMavenRepo);
  const pomPath = path.join(appRoot, 'pom.xml');
  const flows = new Map<string, DependencySymbol[]>();
  const errorHandlers = new Map<string, DependencySymbol[]>();
  const inspectedArtifacts: DependencyInspectionResult['inspectedArtifacts'] = [];
  const unavailableDependencies: DependencyInspectionResult['unavailableDependencies'] = [];

  if (!fs.existsSync(pomPath)) {
    return {
      mavenRepoPath,
      imports,
      inspectedArtifacts,
      unavailableDependencies,
      flows,
      errorHandlers,
    };
  }

  const pom = parsePomXml(pomPath);
  const normalizedImports = imports.map((imp) => imp.replace(/\\/g, '/').replace(/^\/+/, ''));

  for (const dep of pom.dependencies) {
    const coord = `${dep.groupId}:${dep.artifactId}`;
    // Skip runtime MUnit test scope and built-in runtime connector groups
    if (dep.scope === 'test' || !dep.isMuleLibraryCandidate) {
      continue;
    }

    if (!dep.versionResolved) {
      unavailableDependencies.push({
        artifact: coord,
        version: dep.version || '(unspecified)',
        reason: 'Dependency version placeholder could not be resolved from pom.xml.',
      });
      continue;
    }

    const jarPath = findArtifactJarInRepo(mavenRepoPath, dep);
    if (!jarPath) {
      unavailableDependencies.push({
        artifact: coord,
        version: dep.version,
        reason: `Artifact not found in local Maven repository (${mavenRepoPath}).`,
      });
      inspectedArtifacts.push({
        artifact: coord,
        version: dep.version,
        jarPath: '',
        status: 'missing',
        note: 'Not installed in local repository',
      });
      continue;
    }

    const rawBytes = fs.readFileSync(jarPath);
    const sha = crypto.createHash('sha256').update(rawBytes).digest('hex');
    const cacheKey = `${coord}:${dep.version}:${sha}`;

    let cached = archiveCache.get(cacheKey);
    if (!cached) {
      const readRes = readSafeXmlEntriesFromJar(jarPath);
      if (readRes.error) {
        inspectedArtifacts.push({
          artifact: coord,
          version: dep.version,
          jarPath,
          status: readRes.error.includes('Rejected unsafe') ? 'unsafe' : 'error',
          note: readRes.error,
        });
        unavailableDependencies.push({
          artifact: coord,
          version: dep.version,
          reason: readRes.error,
        });
        continue;
      }

      const entrySymbols: CachedArchiveSymbols['entries'] = new Map();
      for (const [entryName, xmlText] of readRes.entries.entries()) {
        entrySymbols.set(entryName, parseSymbolsFromXml(xmlText));
      }
      cached = { sha256: sha, entries: entrySymbols };
      archiveCache.set(cacheKey, cached);
    }

    inspectedArtifacts.push({
      artifact: coord,
      version: dep.version,
      jarPath,
      status: 'inspected',
    });

    // Expose symbols from JAR resources that match an explicit <import file="..."/> OR exported shared Mule XML
    for (const [entryName, parsed] of cached.entries.entries()) {
      const entryNormalized = entryName.replace(/\\/g, '/');
      const baseName = path.posix.basename(entryNormalized);
      if (baseName === 'pom.xml' || baseName === 'log4j2.xml') {
        continue;
      }

      // V120-14: Require explicit <import file="..."/> visibility; do not expose arbitrary unimported JAR XML.
      const matchesImport =
        normalizedImports.length > 0 &&
        normalizedImports.some(
          (imp) => entryNormalized === imp || entryNormalized.endsWith(`/${imp}`) || baseName === imp
        );

      if (!matchesImport) {
        continue;
      }

      for (const fl of parsed.flows) {
        const list = flows.get(fl.name) ?? [];
        list.push({
          kind: fl.kind,
          name: fl.name,
          hasLogger: fl.hasLogger,
          artifact: coord,
          version: dep.version,
          resource: entryNormalized,
        });
        flows.set(fl.name, list);
      }

      for (const eh of parsed.errorHandlers) {
        const list = errorHandlers.get(eh) ?? [];
        list.push({
          kind: 'error-handler',
          name: eh,
          hasLogger: false,
          artifact: coord,
          version: dep.version,
          resource: entryNormalized,
        });
        errorHandlers.set(eh, list);
      }
    }
  }

  return {
    mavenRepoPath,
    pom,
    imports,
    inspectedArtifacts,
    unavailableDependencies,
    flows,
    errorHandlers,
  };
}

/**
 * Resolves a symbol against local app symbols, inspected JAR dependencies, explicit `externalSymbols`
 * contracts, unavailable dependencies, or dynamic expressions, returning full provenance.
 */
export function resolveSymbolWithProvenance(opts: {
  kind: 'flow' | 'error-handler';
  name: string;
  localCandidates: Array<{ file: string; line: number; container?: string }>;
  depResult?: DependencyInspectionResult;
  externalSymbols: ExternalSymbolContract[];
}): SymbolProvenance {
  const { kind, name, localCandidates, depResult, externalSymbols } = opts;

  if (!name || name.startsWith('#[') || /\$\{[^}]+\}/.test(name)) {
    return {
      state: 'unknown',
      kind,
      name,
      reason: 'Dynamic DataWeave or property expression cannot be statically resolved.',
    };
  }

  const depMatches =
    kind === 'error-handler'
      ? depResult?.errorHandlers.get(name) ?? []
      : depResult?.flows.get(name) ?? [];

  const totalMatches = localCandidates.length + depMatches.length;

  if (totalMatches > 1) {
    const candidates = [
      ...localCandidates,
      ...depMatches.map((d) => ({
        file: `${d.artifact}:${d.version}!/${d.resource}`,
        line: 0,
      })),
    ];
    return {
      state: 'ambiguous',
      kind,
      name,
      candidates,
      reason: `Ambiguous ${kind} "${name}": found ${totalMatches} definitions across application/dependencies.`,
    };
  }

  if (localCandidates.length === 1) {
    return {
      state: 'local',
      kind,
      name,
      location: localCandidates[0],
    };
  }

  if (depMatches.length === 1) {
    const d = depMatches[0];
    return {
      state: 'dependency',
      kind: d.kind,
      name,
      artifact: d.artifact,
      version: d.version,
      resource: d.resource,
    };
  }

  // Exact-name external symbol contract declaration (never wildcards)
  const declared = externalSymbols.find(
    (ex) =>
      ex.name === name &&
      (kind === 'error-handler'
        ? ex.kind === 'error-handler'
        : ex.kind === 'flow' || ex.kind === 'sub-flow')
  );
  if (declared) {
    const state: SymbolResolutionState = 'declared-external';
    return {
      state,
      kind,
      name,
      artifact: declared.artifact,
      reason: declared.reason || 'Declared external contract (implementation not inspected).',
    };
  }

  if (depResult && depResult.unavailableDependencies.length > 0) {
    const missingNames = depResult.unavailableDependencies
      .map((u) => `${u.artifact}:${u.version}`)
      .join(', ');
    return {
      state: 'unknown',
      kind,
      name,
      reason: `Not found locally, and uninspected dependency archive(s) exist locally: ${missingNames}.`,
    };
  }

  return {
    state: 'missing',
    kind,
    name,
    reason: `No definition found in application sources or inspected dependencies.`,
  };
}
