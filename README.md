# 🛡️ MuleGuard -- MuleSoft Code Review

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/niranjanpotter.muleguard?label=VS%20Code%20Marketplace&color=38bdf8&logo=visual-studio-code)](https://marketplace.visualstudio.com/items?itemName=niranjanpotter.muleguard)
[![Maven Central](https://img.shields.io/maven-central/v/io.github.niranjanpotter/muleguard-maven-plugin?label=Maven%20Central&color=10b981&logo=apache-maven)](https://central.sonatype.com/artifact/io.github.niranjanpotter/muleguard-maven-plugin)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![100% Offline](https://img.shields.io/badge/Privacy-100%25%20Offline-brightgreen.svg)](#security--privacy)

**Enterprise Code Review, Security Guardrails, DataWeave Intelligence & CI/CD Quality Gates for MuleSoft Mule 4.**  
*Authored by [Niranjan Kumar Potter](https://niranjanprofile.vercel.app/)*

📘 **[Complete Interactive Guide & Tutorials](https://niranjanpotter.dpdns.org/muleguard.html)** • 📖 **[Full Rules Reference (`docs/RULES.md`)](docs/RULES.md)** • 📝 **[Changelog](CHANGELOG.md)**

---

## ⚡ Two Ways to Use MuleGuard

### 1. VS Code & Anypoint Code Builder (ACB)
1. Open **VS Code** or **Anypoint Code Builder** and press `Ctrl+Shift+X` (`Cmd+Shift+X` on Mac).
2. Search for **`MuleGuard`** or **`MuleSoft Code Review`** (by **Niranjan Potter**).
3. Click **Install** — or run:
   ```bash
   code --install-extension niranjanpotter.muleguard
   ```

### 2. Anypoint Studio 7.x & CI/CD (`muleguard-maven-plugin`)
Add MuleGuard to your Mule 4 project's `pom.xml` under `<build><plugins>` — zero local installation required:

```xml
<plugin>
    <groupId>io.github.niranjanpotter</groupId>
    <artifactId>muleguard-maven-plugin</artifactId>
    <version>1.1.0</version>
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
- Colored console audit table
- `target/muleguard-report.html` (interactive dashboard)
- `target/muleguard-report.json` (CI/SonarQube integration)
- `target/muleguard-report.sarif` (SARIF 2.1.0 for GitHub Security tab & PR annotations)
- `target/muleguard-score.svg` (shields.io-style health badge)

---

## 🌟 Key Features (v1.1.0)

### 1. 🔍 30+ Mule-Specific Code Review & Security Rules
- **Security (`MG001`, `S-01`–`S-07`):** Hardcoded passwords/secrets, hardcoded Bearer/API keys, insecure TLS trust stores (`insecure="true"`), deprecated TLS (`TLSv1.0`/`TLSv1.1`), wildcard CORS, HTTP without TLS, `TRACE` loggers, and unencrypted YAML properties. Honors `secure::`, `aws-secrets::`, and `aws-s3::`.
- **Reliability & Architecture (`MG002`, `MG002b`, `BP-01`–`BP-11`):** Workspace-wide `<flow-ref>` resolution (`BP-10`), APIkit-aware error-handler & naming checks, HTTP `responseTimeout` (`BP-04`), remote calls inside `<foreach>` (`MG007`), MUnit coverage (`MG005`), and DWL environment drift (`BP-11`).
- **DataWeave Null Safety (`MG006`):** Flags unguarded 3+ level navigation (`payload.a.b.c`) while skipping `default`, `?.`, `if`, `isEmpty()`, `sizeOf()`, `p()`, APIkit attributes, and test fixtures.

👉 See [docs/RULES.md](docs/RULES.md) for the complete rule catalog.

### 2. 💡 Architect-Grade Connector & DataWeave Hover Intelligence
- Hover over **58+ Mule connectors** (`<http:request>`, `<db:select>`, `<ee:transform>`, `<scatter-gather>`) to see execution models, attribute tables, and payload contracts.
- Hover over **DataWeave functions** (`map`, `filter`, `reduce`, `groupBy`, `sizeOf`, `update`, `p`, etc.) inside both `.dwl` and Mule XML files for plain-English explanations, $O(N^2)$ loop warnings, and streaming memory tips.

### 3. 📂 Smart Mule Project Explorer (Sidebar)
- Organizes projects naturally into **Mule Flows & Sub-Flows**, **DataWeave Transformations (grouped by environment: `production`, `uat`, `sit`, etc.)**, **Test Fixtures & Samples**, **MUnit Test Suites**, and **Environment Configs**.
- Right-click any `.dwl` script ➔ **Compare Across Environments** to inspect byte-level drift.

### 4. 🛠️ Team Configuration, Baseline & Shareable Docs
- **`.muleguard.json`:** Configure rule severities (`off`, `info`, `warning`, `error`), custom excludes, logging flows, and secret providers.
- **Diagnostic Baseline:** Run `MuleGuard: Create Diagnostic Baseline` (`.muleguard-baseline.json`) so legacy repos only surface **new** issues.
- **Flow Documentation Generator:** Run `MuleGuard: Generate Flow Documentation` to export `docs/flows.md` + per-flow pages with Mermaid `flowchart LR` diagrams and an APIkit routing table.
- **Health Score Badge:** Run `MuleGuard: Generate Health Score Badge` to write `muleguard-score.svg` and copy the README snippet.
- **Interactive Flow Visualizer (`Ctrl+Shift+V`)** & **7-Step Code Review Audit (`Ctrl+Shift+M`)** with safe **Fix All** diff previews.

---

## ⚙️ Example `.muleguard.json`

```json
{
  "rules": {
    "MG006": { "severity": "info", "minDepth": 3, "maxPerFile": 20 },
    "BP-01": "off",
    "MG003": { "acceptedFlows": ["mule-logging-utilFlow", "*-logger"] }
  },
  "exclude": ["**/src/test/**", "**/.tooling-project/**"],
  "secretProviders": ["secure::", "aws-secrets::", "aws-s3::"]
}
```

---

## 🔒 Security & Privacy

MuleGuard runs **100% offline** with zero telemetry and zero external network calls. Your Mule XML flows, DataWeave scripts, YAML configs, and credentials never leave your machine or CI runner.

---

## 📄 License

Distributed under the **MIT License**. See [LICENSE](LICENSE) for details.
