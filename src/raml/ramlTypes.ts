import { EvidenceStatus } from '../types';

export type RamlDocumentKind =
  | 'root-api'
  | 'data-type'
  | 'trait'
  | 'resource-type'
  | 'library'
  | 'security-scheme'
  | 'overlay'
  | 'extension'
  | 'named-example'
  | 'documentation-item'
  | 'unsupported-version'
  | 'unknown';

export type RamlRuleId =
  | 'RAML-001'
  | 'RAML-002'
  | 'RAML-003'
  | 'RAML-004'
  | 'RAML-005'
  | 'RAML-006'
  | 'RAML-007'
  | 'RAML-008'
  | 'RAML-009'
  | 'RAML-010';

export interface RamlSourceLocation {
  file: string;
  line: number;
  column?: number;
}

export interface RamlFinding {
  ruleId: RamlRuleId;
  severity: 'error' | 'warning' | 'info';
  evidenceStatus: EvidenceStatus;
  file: string;
  line: number;
  column?: number;
  message: string;
  provenance: 'project' | 'dependency';
  referenceChain?: string[];
  suggestedAction?: string;
}

export interface RamlUnresolvedDependency {
  ref: string;
  fromFile: string;
  line: number;
  reason: 'missing-local' | 'unresolved-remote' | 'unsafe-path' | 'cycle' | 'limit-exceeded' | 'parse-error';
  detail: string;
}

export interface RamlPropertySpec {
  name: string;
  required: boolean;
  typeExpr: string;
  enumValues?: unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  line: number;
  file: string;
}

export interface RamlTypeDefinition {
  name: string;
  baseType: string;
  properties: Map<string, RamlPropertySpec>;
  enumValues?: unknown[];
  examples: Array<{ value: unknown; line: number; file: string }>;
  file: string;
  line: number;
  provenance: 'project' | 'dependency';
}

export interface RamlOperationSpec {
  method: string;
  path: string;
  description?: string;
  securedBy: Array<string | null>;
  hasAnonymousOverride: boolean;
  traits: string[];
  queryParameters: Map<string, RamlPropertySpec>;
  headers: Map<string, RamlPropertySpec>;
  uriParameters: Map<string, RamlPropertySpec>;
  requestBodies: Array<{
    mediaType: string;
    typeExpr?: string;
    examples: Array<{ value: unknown; line: number; file: string }>;
    line: number;
  }>;
  responses: Map<
    string,
    {
      status: string;
      bodies: Array<{
        mediaType: string;
        typeExpr?: string;
        examples: Array<{ value: unknown; line: number; file: string }>;
        line: number;
      }>;
      line: number;
    }
  >;
  file: string;
  line: number;
}

export interface RamlContractModel {
  rootFile: string;
  packageRoot: string;
  ramlVersion: string;
  documentKind: RamlDocumentKind;
  title?: string;
  apiVersion?: string;
  baseUri?: string;
  mediaType?: string;
  rootSecuredBy: Array<string | null>;
  securitySchemes: Set<string>;
  types: Map<string, RamlTypeDefinition>;
  traits: Map<string, { name: string; raw: Record<string, unknown>; file: string; line: number }>;
  resourceTypes: Map<string, { name: string; raw: Record<string, unknown>; file: string; line: number }>;
  operations: RamlOperationSpec[];
  includedFiles: string[];
  unresolvedDependencies: RamlUnresolvedDependency[];
  parseFindings: RamlFinding[];
}

export interface RamlReviewResult {
  contract: RamlContractModel;
  findings: RamlFinding[];
  projectFindings: RamlFinding[];
  dependencyFindings: RamlFinding[];
  markdown: string;
  sarifJson: string;
}

export interface RamlDiffChange {
  ruleId: 'RAML-008' | 'RAML-009' | 'RAML-002';
  direction: 'request-breaking' | 'response-breaking' | 'additive-compatible' | 'not-comparable';
  operation: string;
  detail: string;
  file?: string;
  line?: number;
}

export interface RamlDiffReport {
  baseFile: string;
  targetFile: string;
  comparable: boolean;
  notComparableReasons: string[];
  changes: RamlDiffChange[];
}

export interface RamlApikitOperationMapping {
  method: string;
  path: string;
  mediaType?: string;
  matchedFlowName?: string;
  apikitConfigRef?: string;
  munitStatus?: string;
  status: 'mapped' | 'unmapped' | 'unknown';
}

export interface RamlApikitAlignmentReport {
  contractFile: string;
  muleAppRoot: string;
  apikitConfigs: string[];
  mappings: RamlApikitOperationMapping[];
  findings: RamlFinding[];
}
