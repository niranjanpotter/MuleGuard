# 🛡️ MuleGuard -- MuleSoft Code Review

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/niranjanpotter.muleguard?label=VS%20Code%20Marketplace&color=38bdf8&logo=visual-studio-code)](https://marketplace.visualstudio.com/items?itemName=niranjanpotter.muleguard)
[![Maven Central](https://img.shields.io/maven-central/v/io.github.niranjanpotter/muleguard-maven-plugin?label=Maven%20Central&color=10b981&logo=apache-maven)](https://central.sonatype.com/artifact/io.github.niranjanpotter/muleguard-maven-plugin)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Offline Default](https://img.shields.io/badge/Privacy-Offline%20By%20Default-brightgreen.svg)](#security--privacy)

**Enterprise Code Review, Security Guardrails, Change-Impact Analysis, Offline Flow Diagrams, DataWeave Intelligence & CI/CD Quality Gates for MuleSoft Mule 4.**  
*Authored by Niranjan Kumar Potter*

📖 **[Full Rules Reference (`docs/RULES.md`)](docs/RULES.md)** • 📝 **[Changelog](CHANGELOG.md)**

---

## ⚡ Two Ways to Use MuleGuard

### 1. VS Code & Anypoint Code Builder (ACB)
1. Open **VS Code** or **Anypoint Code Builder** and press `Ctrl+Shift+X` (`Cmd+Shift+X` on macOS).
2. Search for **`MuleGuard`** or **`MuleSoft Code Review`** (by **Niranjan Potter**).
3. Click **Install** — or run:
   ```bash
   code --install-extension niranjanpotter.muleguard
   ```

### 2. Anypoint Studio 7.x & CI/CD (`muleguard-maven-plugin`)
Add MuleGuard to your Mule 4 project's `pom.xml` under `<build><plugins>`:

```xml
<plugin>
    <groupId>io.github.niranjanpotter</groupId>
    <artifactId>muleguard-maven-plugin</artifactId>
    <version>1.1.2</version>
    <executions>
        <execution>
            <goals>
                <goal>check</goal>
            </goals>
        </execution>
    </executions>
    <configuration>
        <minScore>75</minScore>
        <failOnError>false</failOnError>
    </configuration>
</plugin>
```

Run directly in **Anypoint Studio** (*Right-click project ➔ Run As ➔ Maven test*) or via terminal:
```bash
mvn muleguard:check
```
Generates:
- Colored console audit table (with secrets redacted)
- `target/muleguard-report.html` (CSP-hardened & HTML-escaped dashboard)
- `target/muleguard-report.json` (CI/SonarQube integration)
- `target/muleguard-report.sarif` (SARIF 2.1.0 for GitHub Security tab & PR annotations)
- `target/muleguard-score.svg` (health badge)

---

## 🌟 Key Features (v1.1.2)

### 1. 🔍 Honest 27+ Rule Engine & Checklist Review (`MG`, `BP`, `S`)
- **Security (`MG001`, `S-01`–`S-07`):** Hardcoded passwords/secrets, hardcoded Bearer/API keys, insecure TLS trust stores (`insecure="true"`), deprecated TLS (`TLSv1.0`/`TLSv1.1`), wildcard CORS, HTTP without TLS, `TRACE` loggers, and unencrypted YAML properties. Honors `secure::`, `aws-secrets::`, and `aws-s3::`.
- **Reliability & Enterprise Resolution (`MG002`, `MG002b`, `MG-POM01`, `BP-01`–`BP-11`):**
  - Application-isolated indexing in multi-project workspaces (no cross-app symbol leakage).
  - Offline local `.m2` Maven JAR inspection for `<import file="..."/>` shared libraries (with ZIP bounds & path-traversal rejection) plus `muleguard.externalSymbols` contracts (`local`, `dependency`, `declared-external`, `unknown`, `missing`, `ambiguous`).
  - Scope-aware `<try>` vs flow-level error handler checks, event-source enforcement, and cycle-safe caller checks.
  - Honest MUnit evidence separation: `<munit-tools:mock-when>` never falsely clears `MG005`.
- **Honest Checklist Scoring:** Unimplemented or missing-evidence rules report `NOT_EVALUATED` / `NOT_APPLICABLE` / `MANUAL_REVIEW` and never inflate scores. If zero automated checks can be evaluated, reports `insufficientEvidence` and renders a gray `insufficient` badge.

👉 See [docs/RULES.md](docs/RULES.md) for the complete generated catalog.

### 2. 🔄 Review My Changes (Git Diff, Impact Graph & SARIF)
- Run **`MuleGuard: Review My Changes`** (`Ctrl+Alt+M, C` / `Cmd+Alt+M, C`) to compare `Working Tree vs HEAD`, `Staged`, `Branch vs Merge-Base`, or `Non-Git Snapshot` (including open unsaved editor buffers).
- Classifies findings into `new`, `pre-existing` (resilient across file renames & shifted line numbers), `resolved`, or `not-comparable` (never falsely claiming resolved when base snapshot fails).
- Shows changed DataWeave scripts, `pom.xml` dependency version deltas, impacted upstream entry-point flows with MUnit coverage gaps, Mermaid diagrams, Markdown report, and **SARIF 2.1.0** export.

### 3. 🗺️ On-Demand Flow Diagrams & Offline Self-Contained HTML Guides
- Run **`MuleGuard: Generate Flow Diagram & Offline HTML Guide`** (`Ctrl+Alt+M, G` / `Cmd+Alt+M, G`) to generate deterministic flow/sub-flow/HTTP/DataWeave architecture guides.
- Produces **100% offline HTML** with inline pure SVG (zoom/pan/fit), Dark / Light / High-Contrast themes, strict CSP (`default-src 'none'`), and **Private** vs **Sharing (Redacted)** privacy modes.

### 4. 💡 Architect-Grade Connector & DataWeave Intelligence
- Offline hover tooltips for **58+ Mule connectors** and **DataWeave 2.0 functions**, including `$O(N^2)$` loop warnings, streaming memory advice, and optional click-only `[Explain with AI]` links.
- **22 `mg-` Mule XML snippets** and **8 DataWeave snippets**.

### 5. 🤖 Opt-In AI Review & DataWeave Context Explanation
- **Off by default (`muleguard.ai.enabled: false`)**. Supports OpenAI-compatible endpoints, local Ollama, or custom URLs with API keys encrypted per provider & endpoint in VS Code **SecretStorage** (never `settings.json`).
- Includes **`MuleGuard AI: Test Connection (Synthetic Prompt)`** (verifies auth, model, timeout, and connectivity with zero project code), separate **`Explain Selection`** / **`Explain Context At Cursor`** / **`Explain DataWeave Transformation`** / **`Review Selection`** actions, redacted request previews, anti-prompt-injection delimiters, deterministic deduplication, session caching, and diff-confirmed fix proposals with stale-edit abort.

### 6. 🔌 Read-Only MCP Server (`out/mcpServer.js`)
- Pure Node stdio JSON-RPC 2.0 read-only Model Context Protocol server restricted to canonicalized workspace roots (blocking symlinks and Windows junctions outside allowed roots) with mandatory secret redaction:
  - `list_projects`, `list_flows`, `resolve_symbol`, `analyze_file`, `get_finding_evidence`, `compare_environment_keys`, `get_change_impact`.

```bash
node out/mcpServer.js /path/to/mule-workspace
```

### 7. 📄 RAML 1.0 Contract Review (`muleguard.reviewRaml`)
- Run **`MuleGuard: Review RAML Contract`** (`Ctrl+Alt+M, L` / `Cmd+Alt+M, L`) on standalone RAML-only folders or Mule API projects (`src/main/resources/api/`).
- Uses a real YAML 1.2 AST parser (`yaml`) with `!include` tag resolution, `uses:` library namespaces, `exchange_modules/` support, bounded traversal, canonical symlink/junction boundary guards, and recursive DataType safety.
- Evaluates **`RAML-001` through `RAML-010`**: syntax/header/duplicate keys, unresolved/unsafe includes (`UNKNOWN` for remote `https://`), undefined types/traits/securitySchemes, example-vs-DataType validation with secret redaction, governance & `securedBy: [null]` anonymous warnings, semantic request/response breaking diffing (`RAML-008`/`RAML-009`), and optional APIkit media-type route alignment (`RAML-010`).

---

## ⌨️ Keyboard Shortcuts

MuleGuard standardizes on non-conflicting chord shortcuts (`Ctrl+Alt+M` on Windows/Linux, `Cmd+Alt+M` on macOS) and supports both VS Code (`xml`, `dataweave`, `dwl`) and Anypoint Code Builder (`mule-xml`, `data-weave`, `als` for `.raml`) language modes:

| Windows / Linux | macOS | Command |
| :--- | :--- | :--- |
| `Ctrl+Alt+M, C` | `Cmd+Alt+M, C` | Review My Changes (Git Diff & Impact) |
| `Ctrl+Alt+M, S` | `Cmd+Alt+M, S` | Scan Workspace |
| `Ctrl+Alt+M, R` | `Cmd+Alt+M, R` | Run 7-Step Code Review Audit |
| `Ctrl+Alt+M, L` | `Cmd+Alt+M, L` | Review RAML Contract (RAML 1.0) |
| `Ctrl+Alt+M, I` | `Cmd+Alt+M, I` | Show Change Impact Graph |
| `Ctrl+Alt+M, G` | `Cmd+Alt+M, G` | Generate Flow Diagram & Offline HTML Guide |
| `Ctrl+Alt+M, V` | `Cmd+Alt+M, V` | Visualize Mule Flow (XML Editor) |
| `Ctrl+Alt+M, D` | `Cmd+Alt+M, D` | Generate Flow Documentation (`docs/flows.md`) |
| `Ctrl+Alt+M, W` | `Cmd+Alt+M, W` | AI: Review Selection (XML/DataWeave) |
| `Ctrl+Alt+M, E` | `Cmd+Alt+M, E` | AI: Explain DataWeave / XML Block at Cursor |
| `Ctrl+Alt+M, A` | `Cmd+Alt+M, A` | AI: Explain DataWeave Transformation |
| `Ctrl+Alt+M, X` | `Cmd+Alt+M, X` | AI: Explain Diagnostic Finding |
| `Ctrl+Alt+M, F` | `Cmd+Alt+M, F` | AI: Propose Fix (Preview Only) |

**Migrating from v1.1.0 shortcuts:** Legacy `Ctrl+Shift+M` (Code Review), `Ctrl+Shift+G` (Scan Workspace), and `Ctrl+Shift+V` (Visualize Flow) conflicted with built-in VS Code Problems/SCM/Markdown bindings and have moved to `Ctrl+Alt+M, R`, `Ctrl+Alt+M, S`, and `Ctrl+Alt+M, V` respectively.

---

## ⚙️ Example `.muleguard.json`

```json
{
  "rules": {
    "MG006": { "severity": "info", "minDepth": 3, "maxPerFile": 20 },
    "BP-01": "off",
    "MG003": { "acceptedFlows": ["shared-logger", "*-log-flow"] }
  },
  "exclude": ["**/src/test/**", "**/.tooling-project/**"],
  "secretProviders": ["secure::", "aws-secrets::", "aws-s3::"],
  "externalSymbols": [
    { "kind": "error-handler", "name": "org-global-error-handler", "source": "shared-platform-lib" }
  ]
}
```

---

## 🔒 Security & Privacy

Deterministic scanning, flow diagrams, and reporting run **100% offline** with zero telemetry. Optional AI features never run in the background, require explicit `muleguard.ai.enabled: true` opt-in, store keys in VS Code `SecretStorage`, redact sensitive tokens, and preview sanitized payloads prior to sending.

---

## 🗺️ Retained Future Roadmap

The following roadmap capabilities remain tracked backlog items outside the code-review core:
- Multi-step interactive AI engineering workflows & general chat assistant
- Interactive flow-authoring wizards
- CloudHub vCore / runtime cost modeling engine
- Direct Confluence HTML/page publishing export

---

## 📄 License

Distributed under the **MIT License**. See [LICENSE](LICENSE) for details.
