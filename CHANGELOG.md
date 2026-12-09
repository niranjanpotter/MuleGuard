# Changelog

All notable changes to **MuleGuard** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
### Added
- **RAML 1.0 Contract Review (`src/raml/`, `muleguard.reviewRaml`, `Ctrl+Alt+M, L` / `Cmd+Alt+M, L`):**
  - Standalone RAML-only workspace support (no `pom.xml` or `src/main/mule` required) plus Mule API projects.
  - Real YAML 1.2 AST parser (`yaml`) with `!include` tag resolution, `uses:` library namespaces, `exchange_modules/` package-root support, duplicate-key detection, bounded file/depth/byte limits, canonical symlink/junction boundary guards, and recursive DataType safety.
  - Added deterministic rules `RAML-001` through `RAML-010` to `src/ruleRegistry.ts` and `docs/RULES.md`, including semantic contract diffing (`RAML-008` request-breaking, `RAML-009` response-breaking, `not-comparable` on missing dependencies), secret redaction in examples/reports/SARIF, and optional APIkit media-type route alignment (`RAML-010`).

### Fixed
- **Secret Redaction Across JSON, YAML, Properties & AI Payloads (`V120-01`):** Extended `redactSecretText` (`src/types.ts`) and Maven `ReportGenerator.redactSecrets` to redact quoted JSON/DWL keys, unquoted YAML keys, and properties assignments while preserving `${...}`, `#[...]`, and `![...]` expressions. Assembled and redacted full AI prompts before preview (`aiReviewService.ts`).
- **MCP Canonical Path & Junction Guard (`V120-02`):** Canonicalized `allowedRoots` and candidate paths via `fs.realpathSync` in `src/mcpServer.ts` so symlinks and Windows directory junctions cannot escape workspace boundaries.
- **AI Fix Preview Stale-Edit Protection & Full Diff (`V120-03`):** Captured `initialVersion` and `initialRangeText` before AI dispatch in `proposeAiFixWithPreview`, opened a full `vscode.diff` before confirmation, and aborted cleanly if the document changed concurrently.
- **Change-Review 1-to-1 Occurrence Matching & Base/Target Isolation (`V120-04`, `V120-05`, `V120-06`, `V120-10`):** Replaced set membership with 1-to-1 consumed base finding matching, built separate `baseAppIndex` and `targetAppIndex` snapshots from git refs/staged index/working tree, expanded review scope to unchanged callers when shared flows or error handlers are deleted/modified, and exposed the comparison mode picker on `muleguard.reviewChanges` and `muleguard.showChangeImpact`.
- **Recursive XML Branch Graph for `<choice>` & `<scatter-gather>` (`V120-07`, `V120-13`):** Replaced flat tag scanning with balanced recursive XML scope walking in `src/flowDiagramGenerator.ts` so conditional and parallel branches never chain serially, and added environment selection plus honest application-scoped / unresolved-external labeling.
- **Imported Dependency Error-Handler Checklist & Strict `<import>` Visibility (`V120-08`, `V120-14`):** Wired `buildIndexForRoots` into `codeReviewEngine.ts` so checklist rows 24 & 25 honor imported dependency error handlers, and restricted `dependencyResolver.ts` so dependency JAR XML is only exposed when explicitly imported via `<import file="..."/>`.
- **Maven Zero-Evaluated Score Guard (`V120-09`):** Tracked `evaluatedFileCount` in `RuleEngine.java` and `CheckMojo.java` so `ReportGenerator.calculateQualityScore` returns `-1` (`insufficient` gray badge) when zero files are evaluated.
- **AI Full Transformation Context & Endpoint-Scoped Credentials (`V120-11`, `V120-12`):** Included same-file DataWeave headers/functions/imports and complete `<ee:transform>` blocks in `explainTransformationWithAi`, scoped `SecretStorage` keys per endpoint URL, validated HTTPS/localhost endpoints, and included prompt version + endpoint + range in AI cache keys.
- **APIkit Media-Type Route Parsing (`V120-15`):** Added `parseApikitRouteName` across TypeScript (`workspaceIndex.ts`, `diagnostics.ts`) and Java (`WorkspaceIndex.java`) to support both `method:\path:config` and `method:\path:media\type:config` route flows.

## [1.2.0] - 2026-12-01
### Security & Trust Fixes
- **Honest Checklist & Scoring (`codeReviewEngine.ts`, `executiveReview.ts`, `badgeGenerator.ts`):** Unimplemented checklist rows now report `NOT_EVALUATED`, inapplicable checks report `NOT_APPLICABLE`, and scoring excludes both (`insufficient` gray badge when zero rules evaluated). Removed `"Production Ready"` overclaims, escaped all HTML values, and set `enableScripts: false` + strict CSP on Executive Dashboard.
- **Safe Quick Fix & Batch Fix Preview (`fixProvider.ts`, `extension.ts`):** Derived unique connector-scoped secret keys (`deriveConnectorSecretKey`) to prevent collisions, removed silent plaintext secret YAML writes, validated YAML structure (`validateYamlStructure`) before edits, preserved `![...]` encrypted values, enforced preview + confirmation on single/multi-file Fix All with version-mismatch abort, and excluded heuristic `MG006`/`MG008` rewrites from blind batch Fix All.
- **Secret Redaction (`tooling.ts`, `types.ts`, Maven `ReportGenerator.java`):** Masked credential literals/tokens/keys across secret scan reports, executive reports, review exports, AI prompts, and MCP tool responses.

### Added
- **Application-Isolated Indexing & Offline Custom Dependency Resolution (`workspaceIndex.ts`, `dependencyResolver.ts`):** Isolated multi-app symbol tables per Mule root, inspected local `.m2` dependency JARs safely (25 MB / 2000-entry / 2 MB bounds, path-traversal rejection), added `<import file="..."/>` matching, `muleguard.externalSymbols` contracts, and 6-state provenance (`local`, `dependency`, `declared-external`, `unknown`, `missing`, `ambiguous`).
- **Honest MUnit & Scope-Aware Error Handler Checks:** Excluded `<munit-tools:mock-when>` from clearing `MG005`, separated `<try>` error handlers from flow-level handlers, detected independent event sources, and fixed caller-cycle handling.
- **Review My Changes (`reviewChanges.ts`, `Ctrl+Alt+M C`):** Git comparison across Working Tree, Staged Index, Branch Merge-Base, and Non-Git modes with rename-resilient fingerprinting, `pom.xml` dependency deltas, upstream impact graph, Mermaid diagram, and SARIF 2.1.0 export.
- **On-Demand Flow Diagrams & Offline HTML Guides (`flowDiagramGenerator.ts`, `Ctrl+Alt+M G`):** Pure inline SVG diagrams + 10-section self-contained offline HTML guides supporting Light, Dark, and High-Contrast themes and `private` vs `sharing-redacted` privacy modes.
- **Opt-In AI Review & DataWeave Context Explanation (`src/ai/`):** SecretStorage credentials, redacted request previews, anti-prompt-injection framing, DataWeave cursor context extraction, deterministic finding deduplication, session cache, cancellation, stale markers, and confirmation-gated fix previews.
- **Read-Only MCP Server (`src/mcpServer.ts`):** Pure Node stdio JSON-RPC 2.0 server exposing 7 read-only workspace-scoped tools (`list_projects`, `list_flows`, `resolve_symbol`, `analyze_file`, `get_finding_evidence`, `compare_environment_keys`, `get_change_impact`).
- **Shortcut Chords & Migration:** Non-conflicting `Ctrl+Alt+M, <key>` (`Cmd+Alt+M, <key>` on macOS) bindings replacing `Ctrl+Shift+M/G/V`.
- **Maven Plugin Parity (`muleguard-maven-plugin`):** Aligned `ConfigLoader`, `WorkspaceIndex`, `RuleEngine`, and `ReportGenerator` for single-pass globs, `externalSymbols`, `<munit:execution>` isolation, `<try>` scope awareness, `.yml` config scanning, HTML escaping, strict CSP, and secret redaction.

## [1.1.0] - 2026-11-28
### Fixed
- **BP-10 Broken Flow-Ref False Positives:** Fixed attribute boundary regex (`(?<![\w:-])name=`) so `doc:name` is never captured as the target, and resolved `<flow-ref>` targets across the entire workspace via `WorkspaceIndex`.
- **MG005 MUnit Coverage Accuracy:** Added workspace-wide parsing of `<munit:execution>` `flow-ref` targets, `<munit-tools:mock-when processor="flow-ref">` attributes, and transitive BFS caller coverage.
- **BP-01 APIkit Flow Naming:** Excluded APIkit generated route flows (`get:\...`, `post:\...`) and `-main` flows via configurable `muleguard.naming.ignorePatterns`.
- **MG002 APIkit & Transitive Error Handling:** Treated APIkit route flows as covered when their parent router flow is handled, recognized transitive caller error handling, and added `MG002b` for unresolved `<error-handler ref="..."/>`.
- **MG003 Logging Plugin Support:** Added `muleguard.logging.acceptedFlows` glob matching and skipped single-`<flow-ref>` APIkit route flows.
- **MG006 DataWeave Null-Safety Noise Reduction:** Raised default `minDepth` to `3`, skipped guarded expressions (`if`, `default`, `?.`, `!`, `isEmpty()`, `sizeOf()`, `p()`), skipped APIkit `attributes.(headers|queryParams|uriParams)`, capped findings per file (`maxPerFile: 20`), and excluded test fixtures by default.
- **Excluded `.tooling-project` & `src/test`:** Eliminated Anypoint Code Builder cache duplication in the Problems panel.
- **Legible Activity Bar Icon:** Replaced the 256px dark PNG in the activity bar with a crisp 24x24 monochrome SVG (`resources/activity-icon.svg`).
- **Implemented Advertised Rules:** Added `BP-04` (HTTP `responseTimeout`), `S-04` (hardcoded Bearer/API keys), and `S-05` (deprecated TLS protocols).

### Added
- **Workspace Index (`src/workspaceIndex.ts`):** Fast async multi-root index across all `workspaceFolders` with 500ms debounced XML save rebuilds.
- **Rule Configuration (`.muleguard.json`) & Secret Providers:** Per-rule severity overrides (`off`, `info`, `warning`, `error`), custom excludes, and `secretProviders` (`secure::`, `aws-secrets::`, `aws-s3::`).
- **Diagnostic Baseline (`muleguard.createBaseline`):** Writes `.muleguard-baseline.json` with line SHA-1 hashes so existing findings stay suppressed across line shifts.
- **Fix All Diff Preview:** Opens a `vscode.diff` preview with confirmation before applying `fixAll`, and never injects `MG002`/`MG003` into APIkit route flows.
- **Environment-Grouped DataWeave Explorer & Drift Detection (`BP-11`):** Groups `.dwl` scripts by detected environment, separates `Test Fixtures & Samples`, and adds `Compare Across Environments`.
- **Flow Documentation Generator (`muleguard.generateFlowDocs`) & Score Badge (`muleguard.generateBadge`):** Emits `docs/flows.md` with Mermaid diagrams and `muleguard-score.svg` for READMEs.
- **Regression Fixtures & Rules Reference:** Added `test/fixtures/apikit-enterprise/` regression suite and `docs/RULES.md`.

## [1.0.3] - 2026-11-26
### Added & Improved
- **Architect-Grade DataWeave Hover & Logic Explainer:** Hovering over any DataWeave function (`map`, `filter`, `reduce`, `groupBy`, `distinctBy`, `flatMap`, `flatten`, `pluck`, `mapObject`, `filterObject`, `sizeOf`, `isEmpty`, `write`, `read`, `sum`, `avg`, `min`, `max`, `update`, `do`, `p`, etc.) now reveals:
  - 📖 **Core Logic & Purpose**: Exact calculation and transformation behavior.
  - 💡 **Plain-English Explanation**: Easy-to-understand summary for junior and senior devs.
  - 🎯 **Why & When To Use (Architect Perspective)**: Enterprise integration use-cases.
  - 🚀 **Performance Optimization & Code Quality Advice**: Prevents O(N²) nested loops, preserves streaming, avoids OutOfMemory errors on `sizeOf()`, and provides memory safety tips.
  - 💡 **Pro Patterns & Cleaner Alternatives**: Modern idiomatic alternatives (positional shortcuts `$`, `sum()`, `valuesOf()`, `update`, Elvis patterns).
- **XML DataWeave Hover Integration:** DataWeave hover tooltips now work seamlessly inside Mule XML files (inside `<ee:transform>`, `<ee:set-payload>`, and `#[...]` MEL/DW expressions) as well as standalone `.dwl` files.
- **Context Variables & Operator Intelligence:** Rich hover explanations for `payload` (streaming & memory), `vars` (scoping), `attributes` (metadata preservation), `error`, `correlationId`, `default`, `if/else`, and `as`.
- **Clean Natural Mule Project Structure:** Reverted Flow Explorer to the clean, familiar 4-category layout (`Mule Flows & Sub-Flows`, `DataWeave Transformations`, `MUnit Test Suites`, `Environment Configs`) that automatically adapts to the project's actual XML files without artificial layers.
- **Strict Deduplication:** Eliminated duplicate configuration files and repeated flows using canonical path hashing and filename deduplication.

## [1.0.2] - 2026-11-26
### Fixed
- **Eliminated Duplicate Explorer Items:** Fixed glob matching in Flow Explorer to ensure environment YAML configs, flows, and test suites are strictly deduplicated with zero repeated entries.

## [1.0.1] - 2026-11-26
### Added
- **API-Led Architecture & Module Hierarchy in Flow Explorer:** Automatically organizes the project by API Modules and MuleSoft API-Led Connectivity layers (Experience APIs `eAPI`, Process APIs `pAPI`, and System APIs `sAPI`).
- **Interactive UI Architecture & Flow Inspector:** Clicking any connector or message processor in the Flow Visualizer (`Ctrl+Shift+V`) displays a live side inspector with full XML attribute properties, threading & runtime model, plain-English summary, and payload code blocks.
- **DataWeave Hover Intelligence & Logic Explainer:** Hovering over any DataWeave function (`map`, `filter`, `reduce`, `groupBy`, `distinctBy`, `pluck`, `sizeOf`, `isEmpty`, `uuid`, etc.) or context variable (`payload`, `vars`, `attributes`, `default`, `if/else`) displays a human-readable explanation, type signature, and live example.
- **Executive Architecture & Delivery Review Dashboard (`muleguard.showExecutiveDashboard`):** Tailored views for Integration Architects (security posture, thread concurrency, NFRs) and Delivery Managers (automated pass rate, release readiness gates, tech debt).
- **Enriched Connector Symbols & In/Out Payload Contracts:** Real-time hover tooltips now feature Anypoint Studio component symbols, technical classifications, and exact Input/Output message payload contracts.
- **Brand New Premium Logo:** High-tech cyber shield with glowing cyan MuleSoft integration circuits and "MuleGuard by Niranjan" branding.

## [1.0.0] - 2026-11-26
### Added
- Enterprise 7-step Code Review engine and 45-row quality checklist (`code-review-report.md`).
- Offline Connector Intelligence and rich hover tooltips for 58 Mule connectors.
- Interactive Flow Visualizer WebView panel (`Ctrl+Shift+V`).
- Mule Project Explorer TreeView sidebar.
- 22 `mg-` Mule 4 XML snippets and 8 DataWeave snippets.
- DataWeave 2.0 TextMate syntax highlighting.
- Environment YAML Config Diff (`muleguard.diffEnvConfigs`).
- Workspace Secret Scanner (`muleguard.scanSecrets`).
- Flow Complexity and Maintainability Metrics (`muleguard.showComplexityMetrics`).

## [0.2.0] - 2026-11-24

### Added
- **One-Click Quick Fixes (`CodeActionProvider`):**
  - Replace hardcoded secrets (`MG001`) with `${secure::<key>}` and automatically create/update `src/main/resources/secure.yaml`.
  - Insert `<error-handler>` with `<on-error-propagate>` at the end of flows missing error handling (`MG002`).
  - Insert `<logger level="INFO" message="Flow started" />` at the start of flows missing loggers (`MG003`).
  - Append ` default ''` (String) or ` default 0` (Number) to unguarded DataWeave expressions (`MG006`) with field-type inference.
  - Convert `<logger level="DEBUG">` (`MG008`) to `INFO` or remove the logger line.
- **DataWeave Null Safety (`MG006`):** Scan standalone `.dwl` files and inline DataWeave inside `<ee:transform>` blocks for unguarded `payload.*.*`, `vars.*.*`, and `attributes.*.*` accesses without `default` or `if`.
- **vCore Cost Guard:**
  - Flag `<db:select>` or `<http:request>` inside `<foreach>` (`MG007`) as an Error recommending Batch processing.
  - Flag `<logger level="DEBUG">` (`MG008`) as a Warning due to increased CloudHub log cost.
- **Batch Fixing Command:** Added `MuleGuard Pro: Fix All Auto-Fixable Issues` (`muleguard.fixAll`).
- **Marketplace Metadata:** Added `LICENSE`, `CHANGELOG.md`, `icon.png`, and repository links.

## [0.1.0] - 2026-11-24

### Added
- Initial **MuleGuard** MVP static analysis engine for MuleSoft XML files:
  - `MG001`: Hardcoded secrets check (`password`, `clientSecret`, `clientId`).
  - `MG002`: Missing `<error-handler>` / `<on-error-propagate>` / `<on-error-continue>` check.
  - `MG003`: Missing `<logger>` check.
  - `MG004`: Missing validation on `<http:listener>` flows.
  - `MG005`: Missing MUnit test coverage in `src/test/munit/`.
- Live status bar indicator (`MuleGuard: X Issues`), `muleguard.scanWorkspace` command, and `muleguard.enable` configuration toggle.
