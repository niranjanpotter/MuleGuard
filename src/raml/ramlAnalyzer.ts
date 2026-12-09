import * as path from 'path';
import { redactSecretText } from '../types';
import { parseRamlContract } from './ramlParser';
import {
  RamlContractModel,
  RamlFinding,
  RamlReviewResult,
  RamlTypeDefinition,
} from './ramlTypes';

const BUILTIN_RAML_TYPES = new Set([
  'any',
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'date-only',
  'time-only',
  'datetime-only',
  'datetime',
  'file',
  'nil',
  'null',
]);

function splitUnionTypes(typeExpr: string): string[] {
  return typeExpr
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}

function stripArraySuffix(part: string): string {
  return part.replace(/\[\]+$/, '').replace(/^\((.*)\)$/, '$1').trim();
}

function isKnownTypeExpr(typeExpr: string, knownTypes: Map<string, RamlTypeDefinition>): boolean {
  const parts = splitUnionTypes(typeExpr);
  if (parts.length === 0) return true;
  for (const rawPart of parts) {
    const clean = stripArraySuffix(rawPart);
    if (!clean) continue;
    if (BUILTIN_RAML_TYPES.has(clean.toLowerCase())) continue;
    if (knownTypes.has(clean)) continue;
    return false;
  }
  return true;
}

function validateScalarValue(val: unknown, typeExpr: string): boolean {
  const parts = splitUnionTypes(typeExpr);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'any') return true;
    if ((lower === 'nil' || lower === 'null') && val === null) return true;
    if (lower === 'string' && typeof val === 'string') return true;
    if (lower === 'number' && typeof val === 'number' && !Number.isNaN(val)) return true;
    if (lower === 'integer' && typeof val === 'number' && Number.isInteger(val)) return true;
    if (lower === 'boolean' && typeof val === 'boolean') return true;
    if (lower === 'array' && Array.isArray(val)) return true;
    if (lower === 'object' && val !== null && typeof val === 'object' && !Array.isArray(val)) return true;
    if (
      (lower === 'date-only' || lower === 'time-only' || lower === 'datetime-only' || lower === 'datetime') &&
      typeof val === 'string'
    ) {
      return true;
    }
    if (part.endsWith('[]') && Array.isArray(val)) return true;
  }
  return false;
}

function validateExampleAgainstType(
  exampleVal: unknown,
  typeExpr: string,
  knownTypes: Map<string, RamlTypeDefinition>,
  visitedTypes = new Set<string>()
): string[] {
  const errors: string[] = [];
  if (exampleVal && typeof exampleVal === 'object' && '__unresolvedInclude' in (exampleVal as Record<string, unknown>)) {
    return errors;
  }

  const trimmed = typeExpr.trim();
  if (!trimmed) return errors;

  // Handle array type expressions `Foo[]`
  if (trimmed.endsWith('[]')) {
    if (!Array.isArray(exampleVal)) {
      errors.push(`Expected array for type '${trimmed}', received ${typeof exampleVal}.`);
      return errors;
    }
    const itemType = trimmed.slice(0, -2).trim();
    for (let i = 0; i < Math.min(exampleVal.length, 20); i++) {
      errors.push(...validateExampleAgainstType(exampleVal[i], itemType, knownTypes, new Set(visitedTypes)));
    }
    return errors;
  }

  const typeDef = knownTypes.get(trimmed);
  if (!typeDef) {
    if (BUILTIN_RAML_TYPES.has(trimmed.toLowerCase()) || trimmed.includes('|')) {
      if (!validateScalarValue(exampleVal, trimmed)) {
        errors.push(`Example value type mismatch for '${trimmed}'.`);
      }
    }
    return errors;
  }

  // Recursive DataTypes are valid in RAML 1.0: stop recursion cleanly without false error
  if (visitedTypes.has(trimmed)) {
    return errors;
  }
  visitedTypes.add(trimmed);

  if (typeDef.enumValues && typeDef.enumValues.length > 0 && !typeDef.enumValues.includes(exampleVal)) {
    errors.push(`Example value is not in allowed enum for '${trimmed}'.`);
    return errors;
  }

  if (typeDef.properties.size > 0) {
    if (!exampleVal || typeof exampleVal !== 'object' || Array.isArray(exampleVal)) {
      errors.push(`Expected object matching type '${trimmed}', received ${Array.isArray(exampleVal) ? 'array' : typeof exampleVal}.`);
      return errors;
    }
    const obj = exampleVal as Record<string, unknown>;
    for (const [propName, propSpec] of typeDef.properties.entries()) {
      const hasProp = Object.prototype.hasOwnProperty.call(obj, propName) && obj[propName] !== undefined;
      if (propSpec.required && !hasProp) {
        errors.push(`Missing required property '${propName}' for type '${trimmed}'.`);
        continue;
      }
      if (!hasProp) continue;
      const pv = obj[propName];
      if (propSpec.enumValues && !propSpec.enumValues.includes(pv)) {
        errors.push(`Property '${propName}' value is not in allowed enum.`);
      }
      if (typeof pv === 'string') {
        if (propSpec.minLength !== undefined && pv.length < propSpec.minLength) {
          errors.push(`Property '${propName}' violates minLength ${propSpec.minLength}.`);
        }
        if (propSpec.maxLength !== undefined && pv.length > propSpec.maxLength) {
          errors.push(`Property '${propName}' violates maxLength ${propSpec.maxLength}.`);
        }
      }
      if (typeof pv === 'number') {
        if (propSpec.minimum !== undefined && pv < propSpec.minimum) {
          errors.push(`Property '${propName}' violates minimum ${propSpec.minimum}.`);
        }
        if (propSpec.maximum !== undefined && pv > propSpec.maximum) {
          errors.push(`Property '${propName}' violates maximum ${propSpec.maximum}.`);
        }
      }
      errors.push(...validateExampleAgainstType(pv, propSpec.typeExpr, knownTypes, new Set(visitedTypes)));
    }
  } else if (typeDef.baseType && typeDef.baseType !== trimmed) {
    errors.push(...validateExampleAgainstType(exampleVal, typeDef.baseType, knownTypes, new Set(visitedTypes)));
  }

  return errors;
}

export function buildRamlSarifJson(contract: RamlContractModel, findings: RamlFinding[]): string {
  const sarif = {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'MuleGuard RAML Contract Review',
            version: '1.1.1',
            informationUri: 'https://github.com/niranjanpotter/MuleGuard',
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === 'error' ? 'error' : f.severity === 'info' ? 'note' : 'warning',
          message: { text: redactSecretText(f.message) },
          locations: [
            {
              physicalLocation: {
                artifactLocation: {
                  uri: path.relative(contract.packageRoot, f.file).replace(/\\/g, '/') || path.basename(f.file),
                },
                region: { startLine: Math.max(1, f.line) },
              },
            },
          ],
          properties: {
            evidenceStatus: f.evidenceStatus,
            provenance: f.provenance,
            referenceChain: f.referenceChain ?? [],
          },
        })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}

/**
 * Performs deterministic RAML 1.0 contract review (Section 5.11).
 * Works on standalone RAML folders without requiring pom.xml or src/main/mule.
 */
export function reviewRamlContract(
  rootFilePath: string,
  packageRootPath?: string
): RamlReviewResult {
  const contract = parseRamlContract(rootFilePath, packageRootPath);
  const findings: RamlFinding[] = [...contract.parseFindings];

  // RAML-002: Unresolved / unsafe dependencies
  for (const dep of contract.unresolvedDependencies) {
    const isUnknown = dep.reason === 'unresolved-remote';
    findings.push({
      ruleId: 'RAML-002',
      severity: dep.reason === 'unsafe-path' ? 'error' : isUnknown ? 'info' : 'error',
      evidenceStatus: isUnknown ? 'UNKNOWN' : 'VERIFIED',
      file: dep.fromFile,
      line: dep.line,
      message: redactSecretText(dep.detail),
      provenance: 'project',
      suggestedAction:
        dep.reason === 'unresolved-remote'
          ? 'Extract or vendor the Exchange package locally; MuleGuard does not silently download remote RAML assets.'
          : 'Fix the include path so it resolves within the contract package root.',
    });
  }

  // RAML-003 & RAML-004: Type references and examples on declared types
  for (const typeDef of contract.types.values()) {
    if (typeDef.baseType && !isKnownTypeExpr(typeDef.baseType, contract.types)) {
      findings.push({
        ruleId: 'RAML-003',
        severity: 'error',
        evidenceStatus: contract.unresolvedDependencies.length > 0 ? 'UNKNOWN' : 'VERIFIED',
        file: typeDef.file,
        line: typeDef.line,
        message: `Type '${typeDef.name}' inherits from undefined type '${typeDef.baseType}'.`,
        provenance: typeDef.provenance,
      });
    }
    for (const prop of typeDef.properties.values()) {
      if (!isKnownTypeExpr(prop.typeExpr, contract.types)) {
        findings.push({
          ruleId: 'RAML-003',
          severity: 'error',
          evidenceStatus: contract.unresolvedDependencies.length > 0 ? 'UNKNOWN' : 'VERIFIED',
          file: prop.file,
          line: prop.line,
          message: `Property '${typeDef.name}.${prop.name}' references undefined type '${prop.typeExpr}'.`,
          provenance: typeDef.provenance,
        });
      }
    }
    for (const ex of typeDef.examples) {
      const errs = validateExampleAgainstType(ex.value, typeDef.name, contract.types);
      for (const e of errs) {
        findings.push({
          ruleId: 'RAML-004',
          severity: 'warning',
          evidenceStatus: 'VERIFIED',
          file: ex.file,
          line: ex.line,
          message: redactSecretText(`Example validation failed for type '${typeDef.name}': ${e}`),
          provenance: typeDef.provenance,
        });
      }
    }
  }

  // Operations: traits (RAML-005), security inheritance & null overrides (RAML-006), bodies/examples (RAML-003/004), descriptions (RAML-007)
  for (const op of contract.operations) {
    for (const tName of op.traits) {
      if (!contract.traits.has(tName)) {
        findings.push({
          ruleId: 'RAML-005',
          severity: 'error',
          evidenceStatus: contract.unresolvedDependencies.length > 0 ? 'UNKNOWN' : 'VERIFIED',
          file: op.file,
          line: op.line,
          message: `Operation ${op.method} ${op.path} references undefined trait '${tName}'.`,
          provenance: 'project',
        });
      }
    }

    for (const sec of op.securedBy) {
      if (sec !== null && !contract.securitySchemes.has(sec)) {
        findings.push({
          ruleId: 'RAML-006',
          severity: 'error',
          evidenceStatus: contract.unresolvedDependencies.length > 0 ? 'UNKNOWN' : 'VERIFIED',
          file: op.file,
          line: op.line,
          message: `Operation ${op.method} ${op.path} references undefined securityScheme '${sec}'.`,
          provenance: 'project',
        });
      }
    }

    if (op.hasAnonymousOverride) {
      findings.push({
        ruleId: 'RAML-006',
        severity: 'warning',
        evidenceStatus: 'VERIFIED',
        file: op.file,
        line: op.line,
        message: `Operation ${op.method} ${op.path} explicitly overrides inherited security with anonymous \`securedBy: [null]\` — confirm public access is intentional.`,
        provenance: 'project',
      });
    }

    if (!op.description) {
      findings.push({
        ruleId: 'RAML-007',
        severity: 'info',
        evidenceStatus: 'VERIFIED',
        file: op.file,
        line: op.line,
        message: `Operation ${op.method} ${op.path} has no description.`,
        provenance: 'project',
      });
    }

    const allBodies = [
      ...op.requestBodies,
      ...Array.from(op.responses.values()).flatMap((r) => r.bodies),
    ];
    for (const body of allBodies) {
      if (body.typeExpr && !isKnownTypeExpr(body.typeExpr, contract.types)) {
        findings.push({
          ruleId: 'RAML-003',
          severity: 'error',
          evidenceStatus: contract.unresolvedDependencies.length > 0 ? 'UNKNOWN' : 'VERIFIED',
          file: op.file,
          line: body.line,
          message: `Operation ${op.method} ${op.path} (${body.mediaType}) references undefined type '${body.typeExpr}'.`,
          provenance: 'project',
        });
      }
      if (body.typeExpr) {
        for (const ex of body.examples) {
          const errs = validateExampleAgainstType(ex.value, body.typeExpr, contract.types);
          for (const e of errs) {
            findings.push({
              ruleId: 'RAML-004',
              severity: 'warning',
              evidenceStatus: 'VERIFIED',
              file: ex.file,
              line: ex.line,
              message: redactSecretText(
                `Example validation failed on ${op.method} ${op.path} (${body.mediaType}): ${e}`
              ),
              provenance: 'project',
            });
          }
        }
      }
    }
  }

  const projectFindings = findings.filter((f) => f.provenance === 'project');
  const dependencyFindings = findings.filter((f) => f.provenance === 'dependency');

  const markdown = [
    '# MuleGuard RAML 1.0 Contract Review Report',
    '',
    `- **Root Document:** \`${path.relative(contract.packageRoot, contract.rootFile).replace(/\\/g, '/') || path.basename(contract.rootFile)}\``,
    `- **RAML Version / Kind:** ${contract.ramlVersion} (${contract.documentKind})`,
    `- **API Title:** ${contract.title ?? '(unnamed)'}${contract.apiVersion ? ` (v${contract.apiVersion})` : ''}`,
    `- **Operations Parsed:** ${contract.operations.length} | **Types:** ${contract.types.size} | **Included Files:** ${contract.includedFiles.length}`,
    `- **Findings:** ${findings.length} (${projectFindings.length} project, ${dependencyFindings.length} dependency)`,
    `- **Unresolved Dependencies:** ${contract.unresolvedDependencies.length}`,
    '',
    '> Contract validity is evaluated separately from Mule application implementation and API gateway policy enforcement. A RAML error-response fragment is not a runtime Mule `<error-handler>`.',
    '',
    '## Operation Inventory',
    '| Method | Path | Effective `securedBy` | Responses |',
    '| :--- | :--- | :--- | :--- |',
    ...(contract.operations.length > 0
      ? contract.operations.map(
          (o) =>
            `| \`${o.method}\` | \`${o.path}\` | ${
              o.securedBy.length > 0 ? o.securedBy.map((s) => (s === null ? '`null` (anonymous)' : `\`${s}\``)).join(', ') : '(none)'
            } | ${Array.from(o.responses.keys()).join(', ') || '(none)'} |`
        )
      : ['| — | (No operations; fragment or empty contract) | — | — |']),
    '',
    '## Findings',
    ...(findings.length > 0
      ? findings.map(
          (f) =>
            `- **[${f.ruleId}]** (${f.severity.toUpperCase()} / ${f.evidenceStatus} / ${f.provenance}) \`${path.basename(f.file)}:${f.line}\`: ${redactSecretText(f.message)}`
        )
      : ['*No RAML contract findings detected.*']),
  ].join('\n');

  return {
    contract,
    findings,
    projectFindings,
    dependencyFindings,
    markdown,
    sarifJson: buildRamlSarifJson(contract, findings),
  };
}
