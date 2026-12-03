import { RamlContractModel, RamlDiffChange, RamlDiffReport, RamlOperationSpec } from './ramlTypes';

function opKey(op: RamlOperationSpec): string {
  return `${op.method} ${op.path}`;
}

/**
 * Compares two resolved RAML 1.0 contract snapshots (Section 5.11).
 * Analyzes request compatibility and response compatibility directions separately.
 * If either side has unresolved dependencies, marks comparison `comparable: false`
 * rather than reporting a false clean diff.
 */
export function diffRamlContracts(
  baseContract: RamlContractModel,
  targetContract: RamlContractModel
): RamlDiffReport {
  const notComparableReasons: string[] = [];
  if (baseContract.unresolvedDependencies.length > 0) {
    notComparableReasons.push(
      `Base contract has ${baseContract.unresolvedDependencies.length} unresolved dependency reference(s).`
    );
  }
  if (targetContract.unresolvedDependencies.length > 0) {
    notComparableReasons.push(
      `Target contract has ${targetContract.unresolvedDependencies.length} unresolved dependency reference(s).`
    );
  }

  const changes: RamlDiffChange[] = [];
  const comparable = notComparableReasons.length === 0;
  if (!comparable) {
    changes.push({
      ruleId: 'RAML-002',
      direction: 'not-comparable',
      operation: '*',
      detail: `Contract diff is incomplete because dependencies could not be resolved: ${notComparableReasons.join(' ')}`,
      file: targetContract.rootFile,
      line: 1,
    });
  }

  const baseOps = new Map<string, RamlOperationSpec>();
  for (const op of baseContract.operations) baseOps.set(opKey(op), op);

  const targetOps = new Map<string, RamlOperationSpec>();
  for (const op of targetContract.operations) targetOps.set(opKey(op), op);

  // 1. Removed operations -> request-breaking (RAML-008)
  for (const [k, bOp] of baseOps.entries()) {
    if (!targetOps.has(k)) {
      changes.push({
        ruleId: 'RAML-008',
        direction: 'request-breaking',
        operation: k,
        detail: `Operation ${k} was removed from the contract.`,
        file: bOp.file,
        line: bOp.line,
      });
    }
  }

  // 2. Added operations -> additive-compatible
  for (const [k, tOp] of targetOps.entries()) {
    if (!baseOps.has(k)) {
      changes.push({
        ruleId: 'RAML-008',
        direction: 'additive-compatible',
        operation: k,
        detail: `New operation ${k} added.`,
        file: tOp.file,
        line: tOp.line,
      });
    }
  }

  // 3. Compare shared operations
  for (const [k, bOp] of baseOps.entries()) {
    const tOp = targetOps.get(k);
    if (!tOp) continue;

    // Newly required query parameters -> request-breaking (RAML-008)
    for (const [pName, tParam] of tOp.queryParameters.entries()) {
      const bParam = bOp.queryParameters.get(pName);
      if (tParam.required && (!bParam || !bParam.required)) {
        changes.push({
          ruleId: 'RAML-008',
          direction: 'request-breaking',
          operation: k,
          detail: `Query parameter '${pName}' became required on ${k}.`,
          file: tParam.file,
          line: tParam.line,
        });
      } else if (!bParam && !tParam.required) {
        changes.push({
          ruleId: 'RAML-008',
          direction: 'additive-compatible',
          operation: k,
          detail: `Optional query parameter '${pName}' added to ${k}.`,
          file: tParam.file,
          line: tParam.line,
        });
      }
    }

    // Request body required property additions -> request-breaking (RAML-008)
    for (const tBody of tOp.requestBodies) {
      const bBody = bOp.requestBodies.find((b) => b.mediaType === tBody.mediaType);
      const tType = tBody.typeExpr ? targetContract.types.get(tBody.typeExpr) : undefined;
      const bType = bBody?.typeExpr ? baseContract.types.get(bBody.typeExpr) : undefined;
      if (tType && bType) {
        for (const [propName, tProp] of tType.properties.entries()) {
          const bProp = bType.properties.get(propName);
          if (tProp.required && (!bProp || !bProp.required)) {
            changes.push({
              ruleId: 'RAML-008',
              direction: 'request-breaking',
              operation: k,
              detail: `Request body property '${propName}' became required on ${k} (${tBody.mediaType}).`,
              file: tProp.file,
              line: tProp.line,
            });
          } else if (!bProp && !tProp.required) {
            changes.push({
              ruleId: 'RAML-008',
              direction: 'additive-compatible',
              operation: k,
              detail: `Optional request property '${propName}' added to ${k} (${tBody.mediaType}).`,
              file: tProp.file,
              line: tProp.line,
            });
          }
        }
      }
    }

    // Response status or promised 2xx response property removals -> response-breaking (RAML-009)
    for (const [status, bResp] of bOp.responses.entries()) {
      if (!status.startsWith('2')) continue;
      const tResp = tOp.responses.get(status);
      if (!tResp) {
        changes.push({
          ruleId: 'RAML-009',
          direction: 'response-breaking',
          operation: k,
          detail: `Promised ${status} response removed from ${k}.`,
          file: bOp.file,
          line: bResp.line,
        });
        continue;
      }
      for (const bBody of bResp.bodies) {
        const tBody = tResp.bodies.find((tb) => tb.mediaType === bBody.mediaType);
        const bType = bBody.typeExpr ? baseContract.types.get(bBody.typeExpr) : undefined;
        const tType = tBody?.typeExpr ? targetContract.types.get(tBody.typeExpr) : undefined;
        if (bType && tType) {
          for (const [propName, bProp] of bType.properties.entries()) {
            if (!tType.properties.has(propName)) {
              changes.push({
                ruleId: 'RAML-009',
                direction: 'response-breaking',
                operation: k,
                detail: `Promised response property '${propName}' removed from ${k} (${status} ${bBody.mediaType}).`,
                file: tOp.file,
                line: tResp.line,
              });
            }
            void bProp;
          }
        }
      }
    }
  }

  return {
    baseFile: baseContract.rootFile,
    targetFile: targetContract.rootFile,
    comparable,
    notComparableReasons,
    changes,
  };
}
