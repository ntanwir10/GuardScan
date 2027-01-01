# GuardScan

**Catch leaked keys and risky AI agent config before you commit.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen)](https://nodejs.org)
[![npm](https://img.shields.io/npm/v/guardscan)](https://www.npmjs.com/package/guardscan)

GuardScan is an offline security check for code written with AI agents. Its pre-commit hook scans only what you stage: secrets, risky code on the lines you add, and the config and instruction files your agents read, such as `.mcp.json`, `.claude/settings.json`, `CLAUDE.md`, `AGENTS.md` and `.cursorrules`. In CI it runs the full check, including Dockerfiles and IaC, and writes SARIF for GitHub code scanning. Add `--cve` to also check dependency versions against OSV.

There is no account and no GuardScan server. Scans run on your machine, and `--offline` blocks every network-backed check.

Website: <https://guardscancli.vercel.app>

## Quick start

```bash
npm install -g guardscan      # Node.js 22+; other install channels are below
guardscan init
guardscan hook install        # scan staged changes before every commit
git commit                    # GuardScan runs first and blocks high-severity findings
```

To run the same check and blocking policy without the hook, run `guardscan security --staged --ci`, and add the hook's `--fail-on` value if you set one (`guardscan hook status` shows it). A manual run saves `guardscan-security.json` in the current directory; pass `--output` or add it to `.gitignore`. To try GuardScan without installing it, run `npx guardscan@latest <command>`.

## What a blocked commit looks like

This is the real output of GuardScan on a small demo repository with a planted AWS key, an MCP server started with `curl | sh`, SQL built from strings, and `eval`:

```text
🛡️  GuardScan Security Scan

Repository: demo

✓ Report saved: .git/guardscan-pre-commit.json

🔒 Security Summary
  Scope: staged changes (secrets, agent config, malware, lint, code patterns)
  critical: 1
  high: 1
  medium: 2
  Coverage: complete
  Policy: policy-failed
    - 2 finding(s) at or above high severity
      critical  app.js:3  Secret Detection: AWS Access Key
      high      .mcp.json:1  Agent Config Hygiene: Download Piped to Shell
```

The summary lists up to 10 locations that block the commit, most severe first. The report also has the findings that don't block:

| Severity | Finding | Location |
|---|---|---|
| critical | Secret Detection: AWS Access Key | `app.js:3` |
| high | Agent Config Hygiene: Download Piped to Shell | `.mcp.json:1` |
| medium | Code Pattern: SQL String Building | `app.js:5` |
| medium | Code Pattern: Dynamic Code Execution | `app.js:6` |

The hook blocks at `high` by default. Use `guardscan hook install --fail-on medium` to block the medium findings too, which includes most agent-config rules.

## What it checks

| Check | Runs in | What it looks for |
|---|---|---|
| Secrets | hook, `security`, `scan` | 34 named patterns (AWS, Google Cloud, Azure, DigitalOcean, Supabase, GitHub, GitLab, npm, PyPI, Slack, Discord, Linear, Stripe, OpenAI, Anthropic, OpenRouter, Groq, xAI, Perplexity, Replicate, Hugging Face, Twilio, SendGrid, Mailchimp, private keys, JWTs, database URLs, generic API keys) plus an entropy check. Full scans also read the newest 100 commits of git history. |
| AI agent config | hook, `security`, `scan` | 13 rules for MCP configs, Claude and Gemini settings, and instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.windsurfrules`, `SKILL.md`, `.cursor/rules`, Copilot instructions): download-and-run commands, wildcard permissions, inline secrets, plain-HTTP servers, hidden or override instructions, and instructions to send data out. |
| Code patterns | hook (added lines only), `security`, `scan` | SQL string building, `eval`, command injection and other OWASP-style patterns. |
| Malware markers | hook, `security`, `scan` | In code and config files: reverse shells, eval of decoded payloads, download-and-execute, install scripts that download code, cryptominer markers. |
| Dependency vulnerabilities | `vuln`, `scan --cve` | Exact versions from lockfiles, checked against OSV, with CISA KEV status. npm, PyPI, Go, RubyGems, Cargo and Maven. Works offline from a saved snapshot. |
| Dependency insights | `scan` | Install scripts, undeclared or unused packages, and dependency changes against a base commit. |
| Dockerfile and IaC | `security`, `scan` | Dockerfiles, docker-compose, Terraform and Kubernetes manifests. |
| Licenses and SBOM | `scan --licenses`, `sbom` | License allow and deny lists; SBOMs in SPDX 2.3 or CycloneDX 1.7. |

In the hook, the secret, agent-config and malware checks read each staged file in full, and the code-pattern checks look only at the lines the commit adds.

Reports come as Markdown, HTML, JSON or SARIF 2.1.0. Exit code `0` means the run passed, `1` means findings broke your policy, and `2` means a scanner could not finish. You can suppress a finding you have reviewed, with a reason (`--suppressions`), and compare secrets and dependencies with a trusted commit (`scan --baseline-ref`). See [Offline mode and CI](docs/OFFLINE_AND_CI.md).

Coding agents can run the same scans: `guardscan mcp` serves read-only, offline `scan`, `security`, `list_rules` and `explain_rule` tools over MCP (stdio).

## In CI

```yaml
- uses: actions/checkout@v5
- uses: ntanwir10/GuardScan@v1.3.0   # use the latest release tag
  with:
    fail-on: high
```

By default the Action runs `guardscan security`, uploads the SARIF file to GitHub code scanning, and fails the job at the threshold you set. On pull requests only the findings the pull request adds count. The job needs `security-events: write`. The Action does not check dependency vulnerabilities; add a `guardscan vuln` step for that. All inputs and a complete workflow are in [Offline mode and CI](docs/OFFLINE_AND_CI.md#github-action).

## Install

npm, pnpm, Yarn and Bun need Node.js 22 or newer. Homebrew, Scoop, pipx and the standalone binaries bundle Node.js.

```bash
npm install -g guardscan                 # or: pnpm add -g, yarn global add, bun add -g
brew tap ntanwir10/tap
brew trust --formula ntanwir10/tap/guardscan   # skip if your Homebrew has no `brew trust`
brew install ntanwir10/tap/guardscan
scoop bucket add guardscan https://github.com/ntanwir10/homebrew-tap && scoop install guardscan
pipx install guardscan-cli
```

Standalone binaries for macOS, Linux and Windows are on [GitHub Releases](https://github.com/ntanwir10/GuardScan/releases). See [Install, upgrade and uninstall](docs/INSTALL.md) for every channel.

Every release is signed with Sigstore and has a GitHub build attestation. The npm package has npm provenance, and each binary ships with SPDX and CycloneDX SBOMs. To check a download, run `gh attestation verify <file> -R ntanwir10/GuardScan` ([details](docs/INSTALL.md#verify-a-download)).

## Optional: AI review with your own model

GuardScan does not need AI. If you want AI review, `guardscan config` sets up your own key for OpenAI, Claude, Gemini or OpenRouter, or a local Ollama or LM Studio server. Prompts go from your machine straight to that provider. With a local model, nothing leaves your machine.

- `guardscan run`: the local scan, with AI review added when a provider is configured
- `guardscan review --file <path>`: AI code review
- `guardscan docs --type <type>`: generate documentation
- `guardscan test-gen --file <path>`: generate tests
- `guardscan refactor --file <path>`: refactoring suggestions

See [docs/COMMANDS.md](docs/COMMANDS.md) for these and the other commands.

## Limits

- Whole-repository scans (`security`, `scan`) use heuristic pattern checks. On an existing codebase they can report many findings, including false positives. Guesses in test and example files are capped at low severity, and `--new-since <ref>` fails only on findings a change adds. The staged scan in the hook is the most precise path. Review the findings and record suppressions before you gate CI on `high`.
- Secret detection uses patterns and entropy. It does not check whether a key is live.
- Code checks match patterns line by line. They do not follow data through the program.
- GuardScan scans source checkouts, not container images or running clusters.
- The API checks (`--api`) and the GDPR, HIPAA, PCI-DSS and SOC 2 checks (`--compliance`) are off by default. They are pattern hints, not a compliance assessment.

## How it compares

GuardScan puts several checks in one offline tool and one pre-commit hook. For depth in a single area, a specialist may fit better:

- To check whether a leaked secret is still live: [TruffleHog](https://github.com/trufflesecurity/trufflehog).
- For dependency vulnerabilities in more ecosystems, OS packages and container images: [OSV-Scanner](https://github.com/google/osv-scanner).
- For code analysis with a rule language across 30+ languages: [Semgrep](https://github.com/semgrep/semgrep).
- For container images and Kubernetes clusters: [Trivy](https://github.com/aquasecurity/trivy).

## Documentation

| Topic | Page |
|---|---|
| First steps | [Getting started](docs/GETTING_STARTED.md) |
| Install, upgrade, uninstall | [docs/INSTALL.md](docs/INSTALL.md) |
| Every command, flag and exit code | [docs/COMMANDS.md](docs/COMMANDS.md) |
| Pre-commit hook, suppressions, baselines, SARIF, GitHub Action | [docs/OFFLINE_AND_CI.md](docs/OFFLINE_AND_CI.md) |
| Dependency vulnerability scanning | [docs/VULNERABILITY_SCANNING.md](docs/VULNERABILITY_SCANNING.md) |
| AI chat and providers | [Chat guide](docs/CHAT_GUIDE.md), [AI quick reference](docs/AI_QUICK_REFERENCE.md) |
| Docker | [docs/DOCKER_GUIDE.md](docs/DOCKER_GUIDE.md) |
| Language parsers | [docs/LANGUAGE_PARSERS.md](docs/LANGUAGE_PARSERS.md) |
| Self-hosted telemetry collector | [docs/TELEMETRY_COLLECTOR.md](docs/TELEMETRY_COLLECTOR.md) |
| Architecture decisions | [docs/adrs](docs/adrs/README.md) |
| Where everything lives (repo map) | [docs/PROJECT_MAP.md](docs/PROJECT_MAP.md) |
| Quick command cheat sheet | [QUICKSTART.md](QUICKSTART.md) |

The npm package page is [cli/README.md](cli/README.md). Policies: [Privacy](PRIVACY.md) · [Terms](TERMS.md) · [Security](SECURITY.md) · [License](LICENSE)

## Contributing

Report bugs and request features in [GitHub Issues](https://github.com/ntanwir10/GuardScan/issues); ask questions in [Discussions](https://github.com/ntanwir10/GuardScan/discussions). Open a focused pull request with tests and a clear rationale. To build from source:

```bash
cd cli
npm ci
npm run build
npm test
```

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
