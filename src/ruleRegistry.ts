export interface RuleDefinition {
  id: string;
  category: 'Core' | 'Best Practice' | 'Security' | 'RAML Contract';
  defaultSeverity: 'Error' | 'Warning' | 'Information';
  title: string;
  description: string;
  configOrFix: string;
}

export const RULE_REGISTRY: RuleDefinition[] = [
  {
    id: 'MG001',
    category: 'Core',
    defaultSeverity: 'Error',
    title: 'Hardcoded secrets in XML attributes',
    description:
      'Hardcoded secrets (`password`, `clientSecret`, `clientId`) in XML attributes. Recognizes `secure::`, `aws-secrets::`, `aws-s3::`, and configured `secretProviders`.',
    configOrFix: 'Configure `muleguard.secretProviders` or `.muleguard.json` `"secretProviders"`, or externalize to `${secure::<unique-key>}`.',
  },
  {
    id: 'MG002',
    category: 'Core',
    defaultSeverity: 'Warning',
    title: 'Missing flow-level error handler',
    description:
      'Flow without a flow-level `<error-handler>` (not merely inside `<try>`) or resolvable global `<error-handler ref="..."/>`. Handles sub-flows, handled APIkit routes, and non-listener flows whose callers are all verified handled.',
    configOrFix: 'Add a flow-level `<error-handler>`, suppress via `<!-- muleguard-disable MG002 -->`, or configure `"MG002": "off"`.',
  },
  {
    id: 'MG002b',
    category: 'Core',
    defaultSeverity: 'Warning',
    title: 'Unresolved or unavailable error-handler reference',
    description:
      '`<error-handler ref="X"/>` missing from local application and imported dependencies, ambiguous across dependencies, or backed by an unavailable local dependency (`unknown`).',
    configOrFix: 'Define `<error-handler name="X">` locally, install the supplying Maven dependency locally, or declare it in `externalSymbols`.',
  },
  {
    id: 'MG003',
    category: 'Core',
    defaultSeverity: 'Warning',
    title: 'Missing start-of-flow logger',
    description:
      'Flow missing an `<logger>` or accepted logging `<flow-ref>` (explicit or configured via `acceptedFlows`). Skips single-`flow-ref` APIkit route flows.',
    configOrFix: 'Configure `muleguard.logging.acceptedFlows` or `.muleguard.json` `MG003.acceptedFlows`.',
  },
  {
    id: 'MG004',
    category: 'Core',
    defaultSeverity: 'Information',
    title: 'HTTP listener without schema validation',
    description: '`<http:listener>` flow without schema validation or `<apikit:router>`.',
    configOrFix: 'Add Validation module or route through `<apikit:router>`.',
  },
  {
    id: 'MG005',
    category: 'Core',
    defaultSeverity: 'Warning',
    title: 'Missing MUnit execution evidence',
    description:
      'Flow without direct, HTTP-driven, transitive, or measured MUnit test coverage (`mock-when` declarations alone are tracked as mocked-only and do not satisfy coverage).',
    configOrFix: 'Add an MUnit test executing the flow under `src/test/munit/` or import MUnit coverage summary reports.',
  },
  {
    id: 'MG006',
    category: 'Core',
    defaultSeverity: 'Warning',
    title: 'Unguarded DataWeave member navigation',
    description:
      'Unguarded DataWeave member navigation (`payload.a.b.c` / `vars.a.b.c`). Skips guarded expressions (`default`, `?.`, `!`, `if`, `isEmpty()`, `sizeOf()`, `p()`), APIkit `attributes`, and test fixtures.',
    configOrFix: 'Configure `muleguard.dataweave.nullSafety.minDepth` (default `3`) and `maxPerFile` (default `20`). Guard optional fields explicitly.',
  },
  {
    id: 'MG007',
    category: 'Core',
    defaultSeverity: 'Error',
    title: 'Remote connector call inside foreach loop',
    description:
      'Remote connector calls (`<db:select>`, `<http:request>`) inside `<foreach>` loops can amplify latency, thread contention, and downstream request load.',
    configOrFix: 'Consider batching requests, bulk database operations, or Mule Batch processing where appropriate.',
  },
  {
    id: 'MG008',
    category: 'Core',
    defaultSeverity: 'Warning',
    title: 'Hardcoded DEBUG logger level',
    description: 'Hardcoded `level="DEBUG"` loggers in Mule flows can increase CloudHub log volume.',
    configOrFix: 'Manage debug log verbosity dynamically via `log4j2.xml` instead of hardcoding flow XML.',
  },
  {
    id: 'BP-01',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Flow name is not kebab-case',
    description: 'Flow name is not `kebab-case`. Skips APIkit generated routes and `-main` flows by default.',
    configOrFix: 'Configure `muleguard.naming.ignorePatterns` or rename flow.',
  },
  {
    id: 'BP-02',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Sub-flow name is not kebab-case',
    description: 'Sub-flow name is not `kebab-case`.',
    configOrFix: 'Rename sub-flow or set `"BP-02": "off"` in `.muleguard.json`.',
  },
  {
    id: 'BP-03',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Hardcoded port attribute',
    description: 'Hardcoded numeric `port="..."` attribute in connector configuration.',
    configOrFix: 'Externalize to `${http.port}` or a configured property.',
  },
  {
    id: 'BP-04',
    category: 'Best Practice',
    defaultSeverity: 'Information',
    title: 'HTTP request config missing responseTimeout',
    description: '`<http:request-config>` missing `responseTimeout`.',
    configOrFix: 'Set `responseTimeout="${http.timeout.response}"`.',
  },
  {
    id: 'BP-05',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Commented-out XML blocks',
    description: 'Large commented-out XML code blocks inside Mule files.',
    configOrFix: 'Remove dead commented XML blocks.',
  },
  {
    id: 'BP-06',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Flow exceeds direct child processor threshold',
    description: 'Flow has more than 15 direct child processors.',
    configOrFix: 'Refactor cohesive stages into `<sub-flow>` modules.',
  },
  {
    id: 'BP-07',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Key processor missing doc:name',
    description: 'Key processors (`http:request`, `ee:transform`, `db:*`) missing `doc:name`.',
    configOrFix: 'Add descriptive `doc:name` attribute.',
  },
  {
    id: 'BP-08',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Deprecated Mule 3 tags',
    description: 'Deprecated Mule 3 tags (`set-session-variable`, `expression-component`, `message-properties-transformer`, etc.).',
    configOrFix: 'Migrate to Mule 4 equivalents.',
  },
  {
    id: 'BP-09',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Empty flow body',
    description: 'Empty `<flow>` with no processors.',
    configOrFix: 'Remove unused flow or add processors.',
  },
  {
    id: 'BP-10',
    category: 'Best Practice',
    defaultSeverity: 'Warning',
    title: 'Unresolved or ambiguous flow-ref target',
    description:
      '`<flow-ref name="..."/>` target missing in application and imported dependencies, ambiguous across sources, or inside an uninspected dependency (`unknown`).',
    configOrFix: 'Ensure target exists locally or in an imported local Maven dependency, or declare in `externalSymbols`.',
  },
  {
    id: 'BP-11',
    category: 'Best Practice',
    defaultSeverity: 'Information',
    title: 'DataWeave environment drift',
    description: 'Same-named `.dwl` script drifts across environment folders relative to `referenceEnvironment`.',
    configOrFix: 'Configure `muleguard.referenceEnvironment` (default `production`) and compare across environments.',
  },
  {
    id: 'S-01',
    category: 'Security',
    defaultSeverity: 'Warning',
    title: 'Plaintext HTTP listener protocol',
    description: '`<http:listener-config>` using `HTTP` protocol without `<tls:context>`.',
    configOrFix: 'Configure HTTPS and `<tls:context>`.',
  },
  {
    id: 'S-02',
    category: 'Security',
    defaultSeverity: 'Error',
    title: 'Insecure TLS trust store',
    description: '`<tls:trust-store insecure="true"/>` disabling TLS certificate validation.',
    configOrFix: 'Remove `insecure="true"` and configure a trusted certificate store.',
  },
  {
    id: 'S-03',
    category: 'Security',
    defaultSeverity: 'Warning',
    title: 'Wildcard CORS policy',
    description: 'Wildcard CORS `Access-Control-Allow-Origin: *`.',
    configOrFix: 'Restrict CORS origins to approved domains.',
  },
  {
    id: 'S-04',
    category: 'Security',
    defaultSeverity: 'Error',
    title: 'Hardcoded Bearer or API key attribute',
    description: 'Hardcoded `authorization`, `bearer`, `accessToken`, or `apiKey` literals in XML attributes.',
    configOrFix: 'Externalize using `${secure::...}` or configured secret provider.',
  },
  {
    id: 'S-05',
    category: 'Security',
    defaultSeverity: 'Error',
    title: 'Deprecated TLS protocols enabled',
    description: 'Deprecated TLS protocols (`SSLv*`, `TLSv1`, `TLSv1.0`, `TLSv1.1`) in `enabledProtocols`.',
    configOrFix: 'Restrict `enabledProtocols` to `TLSv1.2,TLSv1.3`.',
  },
  {
    id: 'S-06',
    category: 'Security',
    defaultSeverity: 'Warning',
    title: 'Hardcoded basic authentication credentials',
    description: 'Hardcoded `<http:basic-authentication>` `username` or `password`.',
    configOrFix: 'Externalize credentials via property placeholders.',
  },
  {
    id: 'S-07',
    category: 'Security',
    defaultSeverity: 'Warning',
    title: 'TRACE-level logger in flow',
    description: '`<logger level="TRACE">` potentially leaking sensitive payloads.',
    configOrFix: 'Use `INFO` or configure trace logging safely via `log4j2.xml`.',
  },
  {
    id: 'RAML-001',
    category: 'RAML Contract',
    defaultSeverity: 'Error',
    title: 'RAML 1.0 syntax, header, or structural violation',
    description:
      'Invalid `#%RAML 1.0` header/fragment declaration, YAML 1.2 parse error, duplicate keys, missing required API metadata (`title`), or unsupported RAML version.',
    configOrFix: 'Fix the RAML 1.0 header, duplicate keys, or YAML structure at the reported line.',
  },
  {
    id: 'RAML-002',
    category: 'RAML Contract',
    defaultSeverity: 'Error',
    title: 'Unresolved, cyclic, or unsafe RAML `!include` / `uses` reference',
    description:
      'Missing `!include` or `uses:` library target, cyclic include, case-mismatch filename, path traversal/symlink escape outside allowed roots, or unresolved remote `https://` dependency (`UNKNOWN`).',
    configOrFix: 'Ensure included files and `exchange_modules/` packages exist locally inside the project with exact casing.',
  },
  {
    id: 'RAML-003',
    category: 'RAML Contract',
    defaultSeverity: 'Error',
    title: 'Undefined RAML DataType, trait, resourceType, or securityScheme reference',
    description:
      'Reference to an undeclared DataType, trait (`is:`), resourceType (`type:`), or `securedBy` securityScheme in the root API or imported libraries.',
    configOrFix: 'Declare the referenced type, trait, resourceType, or securityScheme locally or import it via `uses:`.',
  },
  {
    id: 'RAML-004',
    category: 'RAML Contract',
    defaultSeverity: 'Warning',
    title: 'RAML example does not match declared DataType',
    description:
      'Inline or `!include` example fails type, required-property, enum, union, or array validation against its declared RAML 1.0 DataType. Sensitive values in examples are redacted.',
    configOrFix: 'Update the example payload or DataType schema so they match without leaking real credentials.',
  },
  {
    id: 'RAML-005',
    category: 'RAML Contract',
    defaultSeverity: 'Warning',
    title: 'RAML contract governance issue (URI parameter, response, or schema hygiene)',
    description:
      'Undeclared URI template parameter, missing 2xx/4xx response contract on a method, or missing body type/example.',
    configOrFix: 'Declare all `{uriParams}`, define explicit 2xx and error responses, and specify response body types.',
  },
  {
    id: 'RAML-006',
    category: 'RAML Contract',
    defaultSeverity: 'Warning',
    title: 'Unauthenticated or explicitly anonymous (`securedBy: [null]`) RAML endpoint',
    description:
      'Endpoint has no effective `securedBy` scheme or overrides root security with `securedBy: [null]` (anonymous access).',
    configOrFix: 'Apply a declared `securityScheme` at root or method level, or explicitly document intentional public endpoints.',
  },
  {
    id: 'RAML-007',
    category: 'RAML Contract',
    defaultSeverity: 'Information',
    title: 'RAML securityScheme or transport hygiene',
    description:
      'Insecure `http://` `baseUri`, missing `securitySchemes` definition, or inline credential literal inside a RAML example.',
    configOrFix: 'Use `https://` in `baseUri`, define `securitySchemes`, and replace real-looking credentials in examples with synthetic placeholders.',
  },
  {
    id: 'RAML-008',
    category: 'RAML Contract',
    defaultSeverity: 'Error',
    title: 'Request-breaking RAML contract change',
    description:
      'Removed resource/method, newly required request property/query parameter/header, narrowed request enum/type, or tightened security compared to the baseline RAML contract.',
    configOrFix: 'Preserve backward compatibility for existing API consumers or introduce a new API version.',
  },
  {
    id: 'RAML-009',
    category: 'RAML Contract',
    defaultSeverity: 'Error',
    title: 'Response-breaking RAML contract change',
    description:
      'Removed 2xx response status/media type, removed response property, widened nullable/type incompatibly, or removed response enum value compared to the baseline RAML contract.',
    configOrFix: 'Keep response fields additive and backward-compatible, or version the contract.',
  },
  {
    id: 'RAML-010',
    category: 'RAML Contract',
    defaultSeverity: 'Warning',
    title: 'RAML-to-APIkit flow route mismatch',
    description:
      'RAML resource/method/media-type operation has no matching APIkit route flow (`method:\\path:config` or `method:\\path:media\\type:config`) in the Mule application, or an orphan APIkit flow has no RAML operation.',
    configOrFix: 'Generate or align the APIkit route flow name with the RAML contract and router configuration.',
  },
];

export function renderRulesMarkdownFromRegistry(): string {
  const renderTable = (cat: RuleDefinition['category']): string => {
    const rows = RULE_REGISTRY.filter((r) => r.category === cat);
    return [
      '| ID | Default Severity | What It Checks | How to Configure / Fix |',
      '| :--- | :--- | :--- | :--- |',
      ...rows.map(
        (r) => `| \`${r.id}\` | ${r.defaultSeverity} | ${r.description} | ${r.configOrFix} |`
      ),
    ].join('\n');
  };

  return `# MuleGuard Rules Reference

Generated from \`src/ruleRegistry.ts\` (${RULE_REGISTRY.length} deterministic rules). Every rule has a unique ID, default severity, and configuration support via \`.muleguard.json\` or VS Code settings (\`muleguard.*\`).

## Core Rules (\`MG001\` – \`MG008\`)

${renderTable('Core')}

## Best Practice Rules (\`BP-01\` – \`BP-11\`)

${renderTable('Best Practice')}

## Security Rules (\`S-01\` – \`S-07\`)

${renderTable('Security')}

## RAML 1.0 Contract Rules (\`RAML-001\` – \`RAML-010\`)

${renderTable('RAML Contract')}

## Configuration via \`.muleguard.json\`

Place a \`.muleguard.json\` file at your application root:

\`\`\`json
{
  "rules": {
    "MG006": { "severity": "info", "minDepth": 3, "maxPerFile": 20 },
    "BP-01": "off",
    "MG003": { "acceptedFlows": ["common-logging-flow", "*-logger"] }
  },
  "exclude": ["**/src/test/**", "**/.tooling-project/**"],
  "secretProviders": ["secure::", "aws-secrets::", "aws-s3::"],
  "externalSymbols": [
    {
      "kind": "flow",
      "name": "shared-logging-flow",
      "artifact": "com.example:logging-library:1.2.0",
      "reason": "Imported shared logging resource"
    }
  ]
}
\`\`\`
`;
}
