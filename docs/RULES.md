# MuleGuard Rules Reference

Generated from `src/ruleRegistry.ts` (37 deterministic rules). Every rule has a unique ID, default severity, and configuration support via `.muleguard.json` or VS Code settings (`muleguard.*`).

## Core Rules (`MG001` – `MG008`)

| ID | Default Severity | What It Checks | How to Configure / Fix |
| :--- | :--- | :--- | :--- |
| `MG001` | Error | Hardcoded secrets (`password`, `clientSecret`, `clientId`) in XML attributes. Recognizes `secure::`, `aws-secrets::`, `aws-s3::`, and configured `secretProviders`. | Configure `muleguard.secretProviders` or `.muleguard.json` `"secretProviders"`, or externalize to `${secure::<unique-key>}`. |
| `MG002` | Warning | Flow without a flow-level `<error-handler>` (not merely inside `<try>`) or resolvable global `<error-handler ref="..."/>`. Handles sub-flows, handled APIkit routes, and non-listener flows whose callers are all verified handled. | Add a flow-level `<error-handler>`, suppress via `<!-- muleguard-disable MG002 -->`, or configure `"MG002": "off"`. |
| `MG002b` | Warning | `<error-handler ref="X"/>` missing from local application and imported dependencies, ambiguous across dependencies, or backed by an unavailable local dependency (`unknown`). | Define `<error-handler name="X">` locally, install the supplying Maven dependency locally, or declare it in `externalSymbols`. |
| `MG003` | Warning | Flow missing an `<logger>` or accepted logging `<flow-ref>` (explicit or configured via `acceptedFlows`). Skips single-`flow-ref` APIkit route flows. | Configure `muleguard.logging.acceptedFlows` or `.muleguard.json` `MG003.acceptedFlows`. |
| `MG004` | Information | `<http:listener>` flow without schema validation or `<apikit:router>`. | Add Validation module or route through `<apikit:router>`. |
| `MG005` | Warning | Flow without direct, HTTP-driven, transitive, or measured MUnit test coverage (`mock-when` declarations alone are tracked as mocked-only and do not satisfy coverage). | Add an MUnit test executing the flow under `src/test/munit/` or import MUnit coverage summary reports. |
| `MG006` | Warning | Unguarded DataWeave member navigation (`payload.a.b.c` / `vars.a.b.c`). Skips guarded expressions (`default`, `?.`, `!`, `if`, `isEmpty()`, `sizeOf()`, `p()`), APIkit `attributes`, and test fixtures. | Configure `muleguard.dataweave.nullSafety.minDepth` (default `3`) and `maxPerFile` (default `20`). Guard optional fields explicitly. |
| `MG007` | Error | Remote connector calls (`<db:select>`, `<http:request>`) inside `<foreach>` loops can amplify latency, thread contention, and downstream request load. | Consider batching requests, bulk database operations, or Mule Batch processing where appropriate. |
| `MG008` | Warning | Hardcoded `level="DEBUG"` loggers in Mule flows can increase CloudHub log volume. | Manage debug log verbosity dynamically via `log4j2.xml` instead of hardcoding flow XML. |

## Best Practice Rules (`BP-01` – `BP-11`)

| ID | Default Severity | What It Checks | How to Configure / Fix |
| :--- | :--- | :--- | :--- |
| `BP-01` | Warning | Flow name is not `kebab-case`. Skips APIkit generated routes and `-main` flows by default. | Configure `muleguard.naming.ignorePatterns` or rename flow. |
| `BP-02` | Warning | Sub-flow name is not `kebab-case`. | Rename sub-flow or set `"BP-02": "off"` in `.muleguard.json`. |
| `BP-03` | Warning | Hardcoded numeric `port="..."` attribute in connector configuration. | Externalize to `${http.port}` or a configured property. |
| `BP-04` | Information | `<http:request-config>` missing `responseTimeout`. | Set `responseTimeout="${http.timeout.response}"`. |
| `BP-05` | Warning | Large commented-out XML code blocks inside Mule files. | Remove dead commented XML blocks. |
| `BP-06` | Warning | Flow has more than 15 direct child processors. | Refactor cohesive stages into `<sub-flow>` modules. |
| `BP-07` | Warning | Key processors (`http:request`, `ee:transform`, `db:*`) missing `doc:name`. | Add descriptive `doc:name` attribute. |
| `BP-08` | Warning | Deprecated Mule 3 tags (`set-session-variable`, `expression-component`, `message-properties-transformer`, etc.). | Migrate to Mule 4 equivalents. |
| `BP-09` | Warning | Empty `<flow>` with no processors. | Remove unused flow or add processors. |
| `BP-10` | Warning | `<flow-ref name="..."/>` target missing in application and imported dependencies, ambiguous across sources, or inside an uninspected dependency (`unknown`). | Ensure target exists locally or in an imported local Maven dependency, or declare in `externalSymbols`. |
| `BP-11` | Information | Same-named `.dwl` script drifts across environment folders relative to `referenceEnvironment`. | Configure `muleguard.referenceEnvironment` (default `production`) and compare across environments. |

## Security Rules (`S-01` – `S-07`)

| ID | Default Severity | What It Checks | How to Configure / Fix |
| :--- | :--- | :--- | :--- |
| `S-01` | Warning | `<http:listener-config>` using `HTTP` protocol without `<tls:context>`. | Configure HTTPS and `<tls:context>`. |
| `S-02` | Error | `<tls:trust-store insecure="true"/>` disabling TLS certificate validation. | Remove `insecure="true"` and configure a trusted certificate store. |
| `S-03` | Warning | Wildcard CORS `Access-Control-Allow-Origin: *`. | Restrict CORS origins to approved domains. |
| `S-04` | Error | Hardcoded `authorization`, `bearer`, `accessToken`, or `apiKey` literals in XML attributes. | Externalize using `${secure::...}` or configured secret provider. |
| `S-05` | Error | Deprecated TLS protocols (`SSLv*`, `TLSv1`, `TLSv1.0`, `TLSv1.1`) in `enabledProtocols`. | Restrict `enabledProtocols` to `TLSv1.2,TLSv1.3`. |
| `S-06` | Warning | Hardcoded `<http:basic-authentication>` `username` or `password`. | Externalize credentials via property placeholders. |
| `S-07` | Warning | `<logger level="TRACE">` potentially leaking sensitive payloads. | Use `INFO` or configure trace logging safely via `log4j2.xml`. |

## RAML 1.0 Contract Rules (`RAML-001` – `RAML-010`)

| ID | Default Severity | What It Checks | How to Configure / Fix |
| :--- | :--- | :--- | :--- |
| `RAML-001` | Error | Invalid `#%RAML 1.0` header/fragment declaration, YAML 1.2 parse error, duplicate keys, missing required API metadata (`title`), or unsupported RAML version. | Fix the RAML 1.0 header, duplicate keys, or YAML structure at the reported line. |
| `RAML-002` | Error | Missing `!include` or `uses:` library target, cyclic include, case-mismatch filename, path traversal/symlink escape outside allowed roots, or unresolved remote `https://` dependency (`UNKNOWN`). | Ensure included files and `exchange_modules/` packages exist locally inside the project with exact casing. |
| `RAML-003` | Error | Reference to an undeclared DataType, trait (`is:`), resourceType (`type:`), or `securedBy` securityScheme in the root API or imported libraries. | Declare the referenced type, trait, resourceType, or securityScheme locally or import it via `uses:`. |
| `RAML-004` | Warning | Inline or `!include` example fails type, required-property, enum, union, or array validation against its declared RAML 1.0 DataType. Sensitive values in examples are redacted. | Update the example payload or DataType schema so they match without leaking real credentials. |
| `RAML-005` | Warning | Undeclared URI template parameter, missing 2xx/4xx response contract on a method, or missing body type/example. | Declare all `{uriParams}`, define explicit 2xx and error responses, and specify response body types. |
| `RAML-006` | Warning | Endpoint has no effective `securedBy` scheme or overrides root security with `securedBy: [null]` (anonymous access). | Apply a declared `securityScheme` at root or method level, or explicitly document intentional public endpoints. |
| `RAML-007` | Information | Insecure `http://` `baseUri`, missing `securitySchemes` definition, or inline credential literal inside a RAML example. | Use `https://` in `baseUri`, define `securitySchemes`, and replace real-looking credentials in examples with synthetic placeholders. |
| `RAML-008` | Error | Removed resource/method, newly required request property/query parameter/header, narrowed request enum/type, or tightened security compared to the baseline RAML contract. | Preserve backward compatibility for existing API consumers or introduce a new API version. |
| `RAML-009` | Error | Removed 2xx response status/media type, removed response property, widened nullable/type incompatibly, or removed response enum value compared to the baseline RAML contract. | Keep response fields additive and backward-compatible, or version the contract. |
| `RAML-010` | Warning | RAML resource/method/media-type operation has no matching APIkit route flow (`method:\path:config` or `method:\path:media\type:config`) in the Mule application, or an orphan APIkit flow has no RAML operation. | Generate or align the APIkit route flow name with the RAML contract and router configuration. |

## Configuration via `.muleguard.json`

Place a `.muleguard.json` file at your application root:

```json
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
```
