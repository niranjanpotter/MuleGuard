import * as fs from 'fs';
import * as path from 'path';
import { LineCounter, parseDocument, ScalarTag } from 'yaml';
import {
  RamlContractModel,
  RamlDocumentKind,
  RamlFinding,
  RamlOperationSpec,
  RamlPropertySpec,
  RamlTypeDefinition,
  RamlUnresolvedDependency,
} from './ramlTypes';

const MAX_RAML_FILES = 200;
const MAX_INCLUDE_DEPTH = 16;
const MAX_RAML_FILE_BYTES = 2 * 1024 * 1024;
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

class RamlIncludeRef {
  constructor(public readonly target: string) {}
}

const includeTag: ScalarTag = {
  tag: '!include',
  resolve(str: string): RamlIncludeRef {
    return new RamlIncludeRef(str.trim());
  },
};

function safeCanonicalPath(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        return path.resolve(fs.realpathSync(current), ...trailing);
      } catch {
        // continue walking up
      }
    }
  }
}

function isPathInsideCanonicalRoot(candidate: string, canonicalRoot: string): boolean {
  const realCandidate = safeCanonicalPath(candidate);
  const a = process.platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
  const b = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const rel = path.relative(b, a);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function detectRamlHeader(content: string): {
  version: string;
  kind: RamlDocumentKind;
  supported: boolean;
} {
  const firstLine = (content.split(/\r?\n/)[0] ?? '').replace(/^\uFEFF/, '').trim();
  const match = /^#%RAML\s+(\d+\.\d+)(?:\s+([A-Za-z]+))?/i.exec(firstLine);
  if (!match) {
    return { version: 'missing', kind: 'unknown', supported: false };
  }
  const version = match[1];
  if (version !== '1.0') {
    return { version, kind: 'unsupported-version', supported: false };
  }
  const rawKind = (match[2] ?? '').toLowerCase();
  const kindMap: Record<string, RamlDocumentKind> = {
    '': 'root-api',
    datatype: 'data-type',
    trait: 'trait',
    resourcetype: 'resource-type',
    library: 'library',
    securityscheme: 'security-scheme',
    overlay: 'overlay',
    extension: 'extension',
    namedexample: 'named-example',
    documentationitem: 'documentation-item',
  };
  return {
    version,
    kind: kindMap[rawKind] ?? 'unknown',
    supported: true,
  };
}

/**
 * Discovers root RAML 1.0 API documents inside a folder without scanning vendored
 * `exchange_modules` or fragments (`DataType`, `Trait`, `Library`, etc.) as root APIs.
 */
export function discoverRamlRootDocuments(rootDir: string): string[] {
  const roots: string[] = [];
  const canonicalRoot = safeCanonicalPath(rootDir);
  let visited = 0;

  const walk = (dir: string) => {
    if (visited >= MAX_RAML_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (visited >= MAX_RAML_FILES) break;
      if (
        ent.name === 'node_modules' ||
        ent.name === 'target' ||
        ent.name === '.git' ||
        ent.name === 'exchange_modules'
      ) {
        continue;
      }
      const full = path.join(dir, ent.name);
      if (!isPathInsideCanonicalRoot(full, canonicalRoot)) {
        continue;
      }
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.raml')) {
        visited++;
        try {
          const head = fs.readFileSync(full, 'utf8').slice(0, 128);
          const hdr = detectRamlHeader(head);
          if (hdr.kind === 'root-api') {
            roots.push(full);
          }
        } catch {
          // ignore unreadable
        }
      }
    }
  };

  walk(rootDir);
  return roots;
}

function parsePropertyMap(
  rawProps: unknown,
  file: string,
  fallbackLine: number
): Map<string, RamlPropertySpec> {
  const map = new Map<string, RamlPropertySpec>();
  if (!rawProps || typeof rawProps !== 'object' || Array.isArray(rawProps)) {
    return map;
  }
  for (const [rawKey, val] of Object.entries(rawProps as Record<string, unknown>)) {
    const optionalSuffix = rawKey.endsWith('?');
    const name = optionalSuffix ? rawKey.slice(0, -1) : rawKey;
    if (typeof val === 'string') {
      map.set(name, {
        name,
        required: !optionalSuffix,
        typeExpr: val.trim(),
        line: fallbackLine,
        file,
      });
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      const obj = val as Record<string, unknown>;
      const required =
        typeof obj.required === 'boolean' ? obj.required : !optionalSuffix;
      const typeExpr =
        typeof obj.type === 'string'
          ? obj.type.trim()
          : obj.properties
          ? 'object'
          : 'string';
      map.set(name, {
        name,
        required,
        typeExpr,
        enumValues: Array.isArray(obj.enum) ? obj.enum : undefined,
        minLength: typeof obj.minLength === 'number' ? obj.minLength : undefined,
        maxLength: typeof obj.maxLength === 'number' ? obj.maxLength : undefined,
        minimum: typeof obj.minimum === 'number' ? obj.minimum : undefined,
        maximum: typeof obj.maximum === 'number' ? obj.maximum : undefined,
        line: fallbackLine,
        file,
      });
    }
  }
  return map;
}

function extractExamples(
  obj: Record<string, unknown>,
  file: string,
  line: number
): Array<{ value: unknown; line: number; file: string }> {
  const out: Array<{ value: unknown; line: number; file: string }> = [];
  if ('example' in obj && obj.example !== undefined) {
    const exVal =
      obj.example && typeof obj.example === 'object' && !Array.isArray(obj.example) && 'value' in (obj.example as Record<string, unknown>)
        ? (obj.example as Record<string, unknown>).value
        : obj.example;
    out.push({ value: exVal, line, file });
  }
  if (obj.examples && typeof obj.examples === 'object' && !Array.isArray(obj.examples)) {
    for (const exEntry of Object.values(obj.examples as Record<string, unknown>)) {
      const exVal =
        exEntry && typeof exEntry === 'object' && !Array.isArray(exEntry) && 'value' in (exEntry as Record<string, unknown>)
          ? (exEntry as Record<string, unknown>).value
          : exEntry;
      out.push({ value: exVal, line, file });
    }
  }
  return out;
}

function parseSecuredBy(raw: unknown): Array<string | null> {
  if (!Array.isArray(raw)) return [];
  const out: Array<string | null> = [];
  for (const item of raw) {
    if (item === null) {
      out.push(null);
    } else if (typeof item === 'string') {
      out.push(item);
    } else if (item && typeof item === 'object') {
      const firstKey = Object.keys(item as Record<string, unknown>)[0];
      if (firstKey) out.push(firstKey);
    }
  }
  return out;
}

/**
 * Parses a RAML 1.0 contract (root API or typed fragment) using YAML 1.2 AST + LineCounter,
 * resolving local relative, package-root, and extracted `exchange_modules/` includes safely.
 */
export function parseRamlContract(
  rootFilePath: string,
  packageRootPath?: string
): RamlContractModel {
  const absRootFile = path.resolve(rootFilePath);
  const absPkgRoot = path.resolve(packageRootPath ?? path.dirname(absRootFile));
  const canonicalPkgRoot = safeCanonicalPath(absPkgRoot);

  const includedFiles: string[] = [];
  const unresolvedDependencies: RamlUnresolvedDependency[] = [];
  const parseFindings: RamlFinding[] = [];
  const types = new Map<string, RamlTypeDefinition>();
  const traits = new Map<string, { name: string; raw: Record<string, unknown>; file: string; line: number }>();
  const resourceTypes = new Map<string, { name: string; raw: Record<string, unknown>; file: string; line: number }>();
  const securitySchemes = new Set<string>();
  const operations: RamlOperationSpec[] = [];

  let filesRead = 0;

  const isDependencyFile = (filePath: string): boolean => {
    const rel = path.relative(absPkgRoot, filePath).replace(/\\/g, '/').toLowerCase();
    return rel.startsWith('exchange_modules/') || rel.includes('/exchange_modules/');
  };

  const resolveIncludeTarget = (
    refTarget: string,
    ownerFile: string,
    refLine: number,
    activeStack: string[]
  ): { ok: boolean; resolvedPath?: string } => {
    if (/^https?:\/\//i.test(refTarget)) {
      unresolvedDependencies.push({
        ref: refTarget,
        fromFile: ownerFile,
        line: refLine,
        reason: 'unresolved-remote',
        detail: `Remote RAML dependency '${refTarget}' is not downloaded automatically.`,
      });
      return { ok: false };
    }

    let candidate: string;
    if (refTarget.startsWith('/')) {
      candidate = path.resolve(absPkgRoot, refTarget.replace(/^\/+/, ''));
    } else {
      candidate = path.resolve(path.dirname(ownerFile), refTarget);
    }

    // Strict canonical boundary guard against ../ traversal and symlink/junction escapes
    if (!isPathInsideCanonicalRoot(candidate, canonicalPkgRoot)) {
      unresolvedDependencies.push({
        ref: refTarget,
        fromFile: ownerFile,
        line: refLine,
        reason: 'unsafe-path',
        detail: `Rejected RAML include '${refTarget}' escaping package root boundary.`,
      });
      return { ok: false };
    }

    const realCandidate = safeCanonicalPath(candidate);
    if (!fs.existsSync(realCandidate)) {
      unresolvedDependencies.push({
        ref: refTarget,
        fromFile: ownerFile,
        line: refLine,
        reason: 'missing-local',
        detail: `Referenced RAML resource '${refTarget}' not found locally.`,
      });
      return { ok: false };
    }

    // Case-sensitivity verification on case-insensitive Windows filesystems
    const parentDir = path.dirname(realCandidate);
    const expectedBase = path.basename(candidate);
    try {
      const actualEntries = fs.readdirSync(parentDir);
      if (!actualEntries.includes(expectedBase)) {
        parseFindings.push({
          ruleId: 'RAML-002',
          severity: 'warning',
          evidenceStatus: 'VERIFIED',
          file: ownerFile,
          line: refLine,
          message: `Case-sensitivity mismatch on include '${refTarget}': filename casing differs from disk entry in '${parentDir}'.`,
          provenance: isDependencyFile(ownerFile) ? 'dependency' : 'project',
          referenceChain: [...activeStack, ownerFile],
        });
      }
    } catch {
      // ignore readdir errors
    }

    if (activeStack.includes(realCandidate)) {
      unresolvedDependencies.push({
        ref: refTarget,
        fromFile: ownerFile,
        line: refLine,
        reason: 'cycle',
        detail: `Cyclic !include detected referencing '${refTarget}'.`,
      });
      return { ok: false };
    }

    if (activeStack.length >= MAX_INCLUDE_DEPTH || filesRead >= MAX_RAML_FILES) {
      unresolvedDependencies.push({
        ref: refTarget,
        fromFile: ownerFile,
        line: refLine,
        reason: 'limit-exceeded',
        detail: `Bounded RAML expansion limit reached at '${refTarget}'.`,
      });
      return { ok: false };
    }

    return { ok: true, resolvedPath: realCandidate };
  };

  const loadYamlOrJsonFile = (
    filePath: string,
    activeStack: string[]
  ): { value: unknown; lineCounter?: LineCounter } => {
    filesRead++;
    const prov: 'project' | 'dependency' = isDependencyFile(filePath) ? 'dependency' : 'project';
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return { value: undefined };
    }
    if (stat.size > MAX_RAML_FILE_BYTES) {
      unresolvedDependencies.push({
        ref: filePath,
        fromFile: activeStack[activeStack.length - 1] ?? filePath,
        line: 1,
        reason: 'limit-exceeded',
        detail: `RAML resource exceeds ${MAX_RAML_FILE_BYTES} byte limit.`,
      });
      return { value: undefined };
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    includedFiles.push(filePath);

    if (filePath.toLowerCase().endsWith('.json')) {
      try {
        return { value: JSON.parse(raw) };
      } catch (err) {
        parseFindings.push({
          ruleId: 'RAML-001',
          severity: 'error',
          evidenceStatus: 'VERIFIED',
          file: filePath,
          line: 1,
          message: `Invalid JSON example/schema: ${err instanceof Error ? err.message : String(err)}`,
          provenance: prov,
          referenceChain: activeStack,
        });
        return { value: undefined };
      }
    }

    const lineCounter = new LineCounter();
    const doc = parseDocument(raw, {
      lineCounter,
      uniqueKeys: true,
      customTags: [includeTag],
    });

    for (const err of doc.errors) {
      const pos = err.pos ? lineCounter.linePos(err.pos[0]) : { line: 1, col: 1 };
      parseFindings.push({
        ruleId: 'RAML-001',
        severity: 'error',
        evidenceStatus: 'VERIFIED',
        file: filePath,
        line: pos.line,
        column: pos.col,
        message: `RAML/YAML syntax error: ${err.message}`,
        provenance: prov,
        referenceChain: activeStack,
      });
    }

    const jsVal = doc.toJS();
    const nextStack = [...activeStack, filePath];
    const resolved = resolveIncludesInTree(jsVal, filePath, nextStack);
    return { value: resolved, lineCounter };
  };

  const resolveIncludesInTree = (
    node: unknown,
    ownerFile: string,
    activeStack: string[]
  ): unknown => {
    if (node instanceof RamlIncludeRef) {
      const res = resolveIncludeTarget(node.target, ownerFile, 1, activeStack);
      if (!res.ok || !res.resolvedPath) {
        return { __unresolvedInclude: node.target };
      }
      return loadYamlOrJsonFile(res.resolvedPath, activeStack).value;
    }
    if (Array.isArray(node)) {
      return node.map((item) => resolveIncludesInTree(item, ownerFile, activeStack));
    }
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = resolveIncludesInTree(v, ownerFile, activeStack);
      }
      return out;
    }
    return node;
  };

  // Validate root file boundary first
  if (!fs.existsSync(absRootFile)) {
    parseFindings.push({
      ruleId: 'RAML-001',
      severity: 'error',
      evidenceStatus: 'VERIFIED',
      file: absRootFile,
      line: 1,
      message: `RAML file not found: ${absRootFile}`,
      provenance: 'project',
    });
    return {
      rootFile: absRootFile,
      packageRoot: absPkgRoot,
      ramlVersion: 'missing',
      documentKind: 'unknown',
      rootSecuredBy: [],
      securitySchemes,
      types,
      traits,
      resourceTypes,
      operations,
      includedFiles,
      unresolvedDependencies,
      parseFindings,
    };
  }

  const rootRaw = fs.readFileSync(absRootFile, 'utf8');
  const header = detectRamlHeader(rootRaw);
  if (!header.supported) {
    parseFindings.push({
      ruleId: 'RAML-001',
      severity: header.kind === 'unsupported-version' ? 'warning' : 'error',
      evidenceStatus: header.kind === 'unsupported-version' ? 'UNKNOWN' : 'VERIFIED',
      file: absRootFile,
      line: 1,
      message:
        header.kind === 'unsupported-version'
          ? `Unsupported RAML version '${header.version}' — MuleGuard RAML review currently supports RAML 1.0 only (partial/unverified).`
          : 'Missing or invalid `#%RAML 1.0` header on line 1.',
      provenance: 'project',
    });
  }

  const rootLoaded = loadYamlOrJsonFile(absRootFile, []);
  const rootObj =
    rootLoaded.value && typeof rootLoaded.value === 'object' && !Array.isArray(rootLoaded.value)
      ? (rootLoaded.value as Record<string, unknown>)
      : {};

  const registerTypesFromMap = (
    typesObj: unknown,
    file: string,
    prefix = '',
    provenance: 'project' | 'dependency' = 'project'
  ) => {
    if (!typesObj || typeof typesObj !== 'object' || Array.isArray(typesObj)) return;
    for (const [name, def] of Object.entries(typesObj as Record<string, unknown>)) {
      const fullName = prefix ? `${prefix}.${name}` : name;
      if (typeof def === 'string') {
        types.set(fullName, {
          name: fullName,
          baseType: def.trim(),
          properties: new Map(),
          examples: [],
          file,
          line: 1,
          provenance,
        });
      } else if (def && typeof def === 'object' && !Array.isArray(def)) {
        const dObj = def as Record<string, unknown>;
        const baseType =
          typeof dObj.type === 'string'
            ? dObj.type.trim()
            : dObj.properties
            ? 'object'
            : 'any';
        types.set(fullName, {
          name: fullName,
          baseType,
          properties: parsePropertyMap(dObj.properties, file, 1),
          enumValues: Array.isArray(dObj.enum) ? dObj.enum : undefined,
          examples: extractExamples(dObj, file, 1),
          file,
          line: 1,
          provenance,
        });
      }
    }
  };

  // Load `uses:` libraries with namespace prefixes
  if (rootObj.uses && typeof rootObj.uses === 'object' && !Array.isArray(rootObj.uses)) {
    for (const [alias, libPath] of Object.entries(rootObj.uses as Record<string, unknown>)) {
      if (typeof libPath !== 'string') continue;
      const res = resolveIncludeTarget(libPath.trim(), absRootFile, 1, [absRootFile]);
      if (!res.ok || !res.resolvedPath) continue;
      const libLoaded = loadYamlOrJsonFile(res.resolvedPath, [absRootFile]);
      if (libLoaded.value && typeof libLoaded.value === 'object' && !Array.isArray(libLoaded.value)) {
        const libObj = libLoaded.value as Record<string, unknown>;
        const libProv: 'project' | 'dependency' = isDependencyFile(res.resolvedPath) ? 'dependency' : 'project';
        registerTypesFromMap(libObj.types, res.resolvedPath, alias, libProv);
        if (libObj.traits && typeof libObj.traits === 'object') {
          for (const [tName, tVal] of Object.entries(libObj.traits as Record<string, unknown>)) {
            if (tVal && typeof tVal === 'object') {
              traits.set(`${alias}.${tName}`, {
                name: `${alias}.${tName}`,
                raw: tVal as Record<string, unknown>,
                file: res.resolvedPath,
                line: 1,
              });
            }
          }
        }
        if (libObj.resourceTypes && typeof libObj.resourceTypes === 'object') {
          for (const [rtName, rtVal] of Object.entries(libObj.resourceTypes as Record<string, unknown>)) {
            if (rtVal && typeof rtVal === 'object') {
              resourceTypes.set(`${alias}.${rtName}`, {
                name: `${alias}.${rtName}`,
                raw: rtVal as Record<string, unknown>,
                file: res.resolvedPath,
                line: 1,
              });
            }
          }
        }
        if (libObj.securitySchemes && typeof libObj.securitySchemes === 'object') {
          for (const sName of Object.keys(libObj.securitySchemes as Record<string, unknown>)) {
            securitySchemes.add(`${alias}.${sName}`);
          }
        }
      }
    }
  }

  registerTypesFromMap(rootObj.types, absRootFile, '', 'project');
  if (header.kind === 'data-type') {
    registerTypesFromMap({ [path.basename(absRootFile, '.raml')]: rootObj }, absRootFile, '', 'project');
  }

  if (rootObj.traits && typeof rootObj.traits === 'object' && !Array.isArray(rootObj.traits)) {
    for (const [tName, tVal] of Object.entries(rootObj.traits as Record<string, unknown>)) {
      if (tVal && typeof tVal === 'object') {
        traits.set(tName, { name: tName, raw: tVal as Record<string, unknown>, file: absRootFile, line: 1 });
      }
    }
  }

  if (rootObj.resourceTypes && typeof rootObj.resourceTypes === 'object' && !Array.isArray(rootObj.resourceTypes)) {
    for (const [rtName, rtVal] of Object.entries(rootObj.resourceTypes as Record<string, unknown>)) {
      if (rtVal && typeof rtVal === 'object') {
        resourceTypes.set(rtName, { name: rtName, raw: rtVal as Record<string, unknown>, file: absRootFile, line: 1 });
      }
    }
  }

  if (rootObj.securitySchemes && typeof rootObj.securitySchemes === 'object' && !Array.isArray(rootObj.securitySchemes)) {
    for (const sName of Object.keys(rootObj.securitySchemes as Record<string, unknown>)) {
      securitySchemes.add(sName);
    }
  }

  const rootSecuredBy = parseSecuredBy(rootObj.securedBy);
  const defaultMediaType = typeof rootObj.mediaType === 'string' ? rootObj.mediaType : 'application/json';

  const extractBodies = (
    rawBody: unknown,
    file: string,
    line: number
  ): Array<{ mediaType: string; typeExpr?: string; examples: Array<{ value: unknown; line: number; file: string }>; line: number }> => {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return [];
    const bObj = rawBody as Record<string, unknown>;
    const out: Array<{ mediaType: string; typeExpr?: string; examples: Array<{ value: unknown; line: number; file: string }>; line: number }> = [];
    const keys = Object.keys(bObj);
    const hasMediaKey = keys.some((k) => k.includes('/'));
    if (!hasMediaKey && (bObj.type || bObj.example || bObj.examples)) {
      out.push({
        mediaType: defaultMediaType,
        typeExpr: typeof bObj.type === 'string' ? bObj.type.trim() : undefined,
        examples: extractExamples(bObj, file, line),
        line,
      });
      return out;
    }
    for (const [mt, mtVal] of Object.entries(bObj)) {
      if (!mt.includes('/')) continue;
      if (typeof mtVal === 'string') {
        out.push({ mediaType: mt, typeExpr: mtVal.trim(), examples: [], line });
      } else if (mtVal && typeof mtVal === 'object' && !Array.isArray(mtVal)) {
        const mObj = mtVal as Record<string, unknown>;
        out.push({
          mediaType: mt,
          typeExpr: typeof mObj.type === 'string' ? mObj.type.trim() : undefined,
          examples: extractExamples(mObj, file, line),
          line,
        });
      }
    }
    return out;
  };

  // Walk resource tree recursively
  const walkResources = (
    container: Record<string, unknown>,
    prefixPath: string,
    inheritedSecuredBy: Array<string | null>,
    inheritedTraits: string[],
    inheritedUriParams: Map<string, RamlPropertySpec>
  ) => {
    for (const [key, val] of Object.entries(container)) {
      if (!key.startsWith('/') || !val || typeof val !== 'object' || Array.isArray(val)) continue;
      const resObj = val as Record<string, unknown>;
      const fullPath = `${prefixPath}${key}`.replace(/\/+/g, '/');
      const resSecuredBy = 'securedBy' in resObj ? parseSecuredBy(resObj.securedBy) : inheritedSecuredBy;
      const resTraits = [
        ...inheritedTraits,
        ...(Array.isArray(resObj.is)
          ? resObj.is.map((t) => (typeof t === 'string' ? t : Object.keys((t as Record<string, unknown>) ?? {})[0] ?? '')).filter(Boolean)
          : []),
      ];
      const mergedUriParams = new Map(inheritedUriParams);
      for (const [upk, upv] of parsePropertyMap(resObj.uriParameters, absRootFile, 1).entries()) {
        mergedUriParams.set(upk, upv);
      }

      for (const [mKey, mVal] of Object.entries(resObj)) {
        const lowerM = mKey.toLowerCase();
        if (!HTTP_METHODS.has(lowerM) || !mVal || typeof mVal !== 'object' || Array.isArray(mVal)) {
          continue;
        }
        const mObj = mVal as Record<string, unknown>;
        const hasMethodSecuredBy = 'securedBy' in mObj;
        const effectiveSecuredBy = hasMethodSecuredBy ? parseSecuredBy(mObj.securedBy) : resSecuredBy;
        const hasAnonymousOverride =
          hasMethodSecuredBy &&
          effectiveSecuredBy.includes(null) &&
          resSecuredBy.some((s) => s !== null);

        const methodTraits = [
          ...resTraits,
          ...(Array.isArray(mObj.is)
            ? mObj.is.map((t) => (typeof t === 'string' ? t : Object.keys((t as Record<string, unknown>) ?? {})[0] ?? '')).filter(Boolean)
            : []),
        ];

        const queryParameters = parsePropertyMap(mObj.queryParameters, absRootFile, 1);
        const headers = parsePropertyMap(mObj.headers, absRootFile, 1);
        const responses = new Map<string, { status: string; bodies: ReturnType<typeof extractBodies>; line: number }>();

        // Apply trait inherited parameters & responses
        for (const tName of methodTraits) {
          const traitDef = traits.get(tName);
          if (!traitDef) continue;
          for (const [k, v] of parsePropertyMap(traitDef.raw.queryParameters, traitDef.file, traitDef.line).entries()) {
            if (!queryParameters.has(k)) queryParameters.set(k, v);
          }
          for (const [k, v] of parsePropertyMap(traitDef.raw.headers, traitDef.file, traitDef.line).entries()) {
            if (!headers.has(k)) headers.set(k, v);
          }
          if (traitDef.raw.responses && typeof traitDef.raw.responses === 'object') {
            for (const [st, rVal] of Object.entries(traitDef.raw.responses as Record<string, unknown>)) {
              if (!responses.has(st) && rVal && typeof rVal === 'object') {
                responses.set(st, {
                  status: st,
                  bodies: extractBodies((rVal as Record<string, unknown>).body, traitDef.file, traitDef.line),
                  line: traitDef.line,
                });
              }
            }
          }
        }

        if (mObj.responses && typeof mObj.responses === 'object' && !Array.isArray(mObj.responses)) {
          for (const [st, rVal] of Object.entries(mObj.responses as Record<string, unknown>)) {
            if (rVal && typeof rVal === 'object') {
              responses.set(st, {
                status: st,
                bodies: extractBodies((rVal as Record<string, unknown>).body, absRootFile, 1),
                line: 1,
              });
            }
          }
        }

        operations.push({
          method: lowerM.toUpperCase(),
          path: fullPath,
          description: typeof mObj.description === 'string' ? mObj.description : undefined,
          securedBy: effectiveSecuredBy,
          hasAnonymousOverride,
          traits: methodTraits,
          queryParameters,
          headers,
          uriParameters: new Map(mergedUriParams),
          requestBodies: extractBodies(mObj.body, absRootFile, 1),
          responses,
          file: absRootFile,
          line: 1,
        });
      }

      walkResources(resObj, fullPath, resSecuredBy, resTraits, mergedUriParams);
    }
  };

  if (header.kind === 'root-api') {
    walkResources(rootObj, '', rootSecuredBy, [], new Map());
  }

  return {
    rootFile: absRootFile,
    packageRoot: absPkgRoot,
    ramlVersion: header.version,
    documentKind: header.kind,
    title: typeof rootObj.title === 'string' ? rootObj.title : undefined,
    apiVersion: rootObj.version !== undefined ? String(rootObj.version) : undefined,
    baseUri: typeof rootObj.baseUri === 'string' ? rootObj.baseUri : undefined,
    mediaType: defaultMediaType,
    rootSecuredBy,
    securitySchemes,
    types,
    traits,
    resourceTypes,
    operations,
    includedFiles,
    unresolvedDependencies,
    parseFindings,
  };
}
