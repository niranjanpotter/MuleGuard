import {
  buildIndexForRoots,
  evaluateFlowMUnitCoverage,
  getAppIndexForUri,
  parseApikitRouteName,
} from '../workspaceIndex';
import {
  RamlApikitAlignmentReport,
  RamlApikitOperationMapping,
  RamlContractModel,
  RamlFinding,
} from './ramlTypes';

function normalizeRamlPathForApikit(ramlPath: string): string {
  // APIkit maps `{id}` URI templates to `(id)` in generated route names
  return ramlPath
    .replace(/\{([^}]+)\}/g, '($1)')
    .replace(/^\/+/, '/')
    .toLowerCase();
}

/**
 * Optionally aligns a resolved RAML 1.0 contract against a Mule application's APIkit routes
 * (Section 5.11). Keeps contract validity strictly separate from implementation alignment.
 */
export async function alignRamlWithApikit(
  contract: RamlContractModel,
  muleAppRoot: string,
  targetApikitConfigRef?: string
): Promise<RamlApikitAlignmentReport> {
  const wsIndex = await buildIndexForRoots([muleAppRoot]);
  const appIndex = getAppIndexForUri(wsIndex, muleAppRoot);
  const mappings: RamlApikitOperationMapping[] = [];
  const findings: RamlFinding[] = [];
  const apikitConfigsSet = new Set<string>();

  if (!appIndex) {
    return {
      contractFile: contract.rootFile,
      muleAppRoot,
      apikitConfigs: [],
      mappings: contract.operations.map((op) => ({
        method: op.method,
        path: op.path,
        status: 'unknown',
      })),
      findings: [
        {
          ruleId: 'RAML-010',
          severity: 'info',
          evidenceStatus: 'UNKNOWN',
          file: contract.rootFile,
          line: 1,
          message: `Could not index Mule application at '${muleAppRoot}' for APIkit contract alignment.`,
          provenance: 'project',
        },
      ],
    };
  }

  const apikitRoutes: Array<{
    flowName: string;
    method: string;
    resourcePath: string;
    mediaType?: string;
    configRef: string;
  }> = [];

  for (const flowList of appIndex.flows.values()) {
    for (const fl of flowList) {
      if (fl.apikitRouterConfigRef) {
        apikitConfigsSet.add(fl.apikitRouterConfigRef);
      }
      const parsed = parseApikitRouteName(fl.name);
      if (parsed) {
        apikitConfigsSet.add(parsed.configRef);
        apikitRoutes.push({
          flowName: fl.name,
          method: parsed.method,
          resourcePath: parsed.resourcePath.startsWith('/')
            ? parsed.resourcePath.toLowerCase()
            : `/${parsed.resourcePath.toLowerCase()}`,
          mediaType: parsed.mediaType?.toLowerCase(),
          configRef: parsed.configRef,
        });
      }
    }
  }

  for (const op of contract.operations) {
    const normPath = normalizeRamlPathForApikit(op.path);
    const reqMediaTypes = op.requestBodies.map((b) => b.mediaType.toLowerCase());
    const candidates = apikitRoutes.filter((r) => {
      if (targetApikitConfigRef && r.configRef !== targetApikitConfigRef) return false;
      if (r.method !== op.method) return false;
      if (r.resourcePath !== normPath) return false;
      if (r.mediaType && reqMediaTypes.length > 0 && !reqMediaTypes.includes(r.mediaType)) {
        return false;
      }
      return true;
    });

    if (candidates.length > 0) {
      const matched = candidates[0];
      const munit = evaluateFlowMUnitCoverage(matched.flowName, appIndex);
      mappings.push({
        method: op.method,
        path: op.path,
        mediaType: matched.mediaType ?? reqMediaTypes[0],
        matchedFlowName: matched.flowName,
        apikitConfigRef: matched.configRef,
        munitStatus: munit.status,
        status: 'mapped',
      });
    } else {
      mappings.push({
        method: op.method,
        path: op.path,
        mediaType: reqMediaTypes[0],
        status: 'unmapped',
      });
      findings.push({
        ruleId: 'RAML-010',
        severity: 'warning',
        evidenceStatus: 'VERIFIED',
        file: op.file,
        line: op.line,
        message: `RAML operation ${op.method} ${op.path} has no matching APIkit route flow in '${muleAppRoot}'.`,
        provenance: 'project',
        suggestedAction: 'Scaffold or map the missing APIkit route flow for this contract operation.',
      });
    }
  }

  return {
    contractFile: contract.rootFile,
    muleAppRoot,
    apikitConfigs: Array.from(apikitConfigsSet),
    mappings,
    findings,
  };
}
