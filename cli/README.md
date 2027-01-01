# GuardScan

**Catch leaked keys and risky AI agent config before you commit.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen)](https://nodejs.org)

GuardScan is an offline security check for code written with AI agents. Its pre-commit hook scans only what you stage: secrets, risky code on the lines you add, and the config and instruction files your agents read, such as `.mcp.json`, `.claude/settings.json`, `CLAUDE.md`, `AGENTS.md` and `.cursorrules`. In CI it runs the full check, including Dockerfiles and IaC, and writes SARIF for GitHub code scanning. Add `--cve` to also check dependency versions against OSV.

It is free and open source (MIT). There is no account and no GuardScan server. Scans run on your machine, and `--offline` blocks every network-backed check.

Website: <https://guardscancli.vercel.app> · Source: <https://github.com/ntanwir10/GuardScan>

## Quick start

```bash
npm install -g guardscan      # Node.js 22+
guardscan init
guardscan hook install        # scan staged changes before every commit
git commit                    # GuardScan runs first and blocks high-severity findings
```

To run the same check and blocking policy without the hook, run `guardscan security --staged --ci`, and add the hook's `--fail-on` value if you set one (`guardscan hook status` shows it). A manual run saves `guardscan-security.json` in the current directory; pass `--output` or add it to `.gitignore`. To try GuardScan without installing it, run `npx guardscan@latest <command>`.

A blocked commit prints a summary like this (GuardScan on a demo repository with a planted AWS key and an MCP server started with `curl | sh`):

```text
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

The summary lists up to 10 blocking locations. The full report is saved to `guardscan-pre-commit.json` in the Git directory (`.git/` in a normal checkout). The hook blocks at `high` by default; `guardscan hook install --fail-on medium` blocks medium findings too, which includes most agent-config rules.

## What it checks

| Check | Runs in | What it looks for |
|---|---|---|
| Secrets | hook, `security`, `scan` | 34 named patterns (cloud, Git hosting, package registry, payment and AI provider keys, Slack and Discord webhooks, private keys, JWTs, database URLs) plus an entropy check. Full scans also read the newest 100 commits of git history. |
| AI agent config | hook, `security`, `scan` | 13 rules for MCP configs, Claude and Gemini settings, and instruction files such as `CLAUDE.md`, `AGENTS.md` and `.cursorrules`: download-and-run commands, wildcard permissions, inline secrets, plain-HTTP servers, hidden or override instructions. |
| Code patterns | hook (added lines only), `security`, `scan` | SQL string building, `eval`, command injection and other OWASP-style patterns. |
| Malware markers | hook, `security`, `scan` | In code and config files: reverse shells, eval of decoded payloads, download-and-execute, cryptominer markers. |
| Dependency vulnerabilities | `vuln`, `scan --cve` | Exact versions from lockfiles, checked against OSV, with CISA KEV status, for npm, PyPI, Go, RubyGems, Cargo and Maven. Works offline from a saved snapshot. |
| Dependency insights | `scan` | Install scripts, undeclared or unused packages, and dependency changes against a base commit. |
| Dockerfile and IaC | `security`, `scan` | Dockerfiles, docker-compose, Terraform and Kubernetes manifests. |
| Licenses and SBOM | `scan --licenses`, `sbom` | License allow and deny lists; SBOMs in SPDX 2.3 or CycloneDX 1.7. |

In the hook, the secret, agent-config and malware checks read each staged file in full, and the code-pattern checks look only at the lines the commit adds.

Coding agents can run the same scans: `guardscan mcp` serves read-only, offline `scan`, `security`, `list_rules` and `explain_rule` tools over MCP (stdio).

## CI output and exit codes

```bash
guardscan security --ci --format sarif --output guardscan.sarif --fail-on high
guardscan scan --ci --format json --output guardscan.json --fail-on high
```

Reports come as Markdown, HTML, JSON (the `guardscan.scan.v1` envelope) or SARIF 2.1.0. Exit code `0` means the run and policy passed, `1` means findings broke the policy, and `2` means scanner coverage or execution failed. `--allow-partial` explicitly accepts incomplete coverage. You can suppress a finding you have reviewed, with a reason (`--suppressions`), and compare secrets and dependencies with a trusted commit (`scan --baseline-ref`).

For GitHub, the GuardScan Action runs the scan, uploads SARIF to code scanning and fails the job at your threshold. See [Offline mode and CI](https://github.com/ntanwir10/GuardScan/blob/main/docs/OFFLINE_AND_CI.md#github-action) and the [exit-code table](https://github.com/ntanwir10/GuardScan/blob/main/docs/COMMANDS.md#exit-codes).

`guardscan scan` does not run repository-controlled tests or linters by default. Use `--run-project-code` only for a trusted repository; reports record whether they are `static-analysis` or `project-code-executed`. Child processes get a scrubbed environment and an isolated home. `--isolate-project-network` also requests an OS network sandbox and fails the affected checks if the platform has none.

## Install, update and uninstall

npm, pnpm, Yarn and Bun need Node.js 22 or newer. Homebrew, Scoop, pipx (`pipx install guardscan-cli`) and the standalone binaries on GitHub Releases bundle Node.js. The npm install brings its runtime dependencies, including `typescript` for AST parsing; if you see "Cannot find module 'typescript'", reinstall GuardScan. See the [install guide](https://github.com/ntanwir10/GuardScan/blob/main/docs/INSTALL.md) for every channel.

`guardscan update` updates through the package manager that owns your installation; `guardscan update --dry-run` checks first, and `--manager npm` (or pnpm, yarn, bun, brew, scoop, pipx) picks one of several copies. Automatic updates are off by default (`guardscan update --auto on|off|status`). `guardscan uninstall --dry-run` previews removal, and `guardscan uninstall --yes` removes the installation but keeps local configuration and reports.

Every release is signed with Sigstore and has a GitHub build attestation. This npm package has npm provenance, and each binary ships with SPDX and CycloneDX SBOMs. See [Verify a download](https://github.com/ntanwir10/GuardScan/blob/main/docs/INSTALL.md#verify-a-download).

No GuardScan Docker image is published; run the npm package in a Node.js 22+ image. See the [Docker guide](https://github.com/ntanwir10/GuardScan/blob/main/docs/DOCKER_GUIDE.md).

## Optional: AI review with your own model

GuardScan does not need AI. If you want AI review, `guardscan config` sets up your own key for OpenAI, Claude, Gemini or OpenRouter, or a local Ollama or LM Studio server. Prompts go from your machine straight to that provider, and you pay the provider directly. With a local model, nothing leaves your machine. Ollama and LM Studio count as local in offline mode only at loopback addresses (`127/8` or `::1`).

| Command | Description |
|---|---|
| `guardscan run` | The local scan, with AI review added when a provider is configured |
| `guardscan review --file <path>` | AI code review |
| `guardscan explain <target>` | Explain how code works |
| `guardscan commit` | Generate a commit message |
| `guardscan docs --type <type>` | Generate documentation |
| `guardscan test-gen --file <path>` | Generate tests |
| `guardscan refactor --file <path>` | Refactoring suggestions |
| `guardscan threat-model` | STRIDE threat modeling |
| `guardscan migrate` | Migration help |
| `guardscan chat` | Questions about your codebase |

AI and chat features can cache prompts, responses and code-derived snippets in `~/.guardscan/cache` on your machine. `guardscan cache clear --repo --force` removes them for a repository.

## Other commands

`init`, `config`, `status` and `reset` manage local setup. `test`, `perf` and `mutation` run your project's tests, k6 load tests and Stryker mutation tests (k6 and Stryker are optional installs). `rules` runs custom YAML rules, `sbom` writes an SBOM, and `models`, `routing`, `budget`, `metrics`, `cache`, `telemetry` and `capabilities` manage AI models, cost, caches and telemetry. The [command reference](https://github.com/ntanwir10/GuardScan/blob/main/docs/COMMANDS.md) covers every command and flag.

## Privacy and telemetry

GuardScan has no hosted service and sends nothing to GuardScan. Telemetry is off by default. If you turn it on with `guardscan config --telemetry=true`, a strict allowlist of aggregate events (command name, duration, line count, execution mode) is queued locally and sent only when you run `guardscan telemetry sync` to an HTTPS endpoint you operate and set in `GUARDSCAN_TELEMETRY_URL`. `--no-telemetry` and offline mode suppress it. See the [privacy policy](https://github.com/ntanwir10/GuardScan/blob/main/PRIVACY.md).

## Limits

- Whole-repository scans (`security`, `scan`) use heuristic pattern checks. On an existing codebase they can report many findings, including false positives. Guesses in test and example files are capped at low severity, and `--new-since <ref>` fails only on findings a change adds. The staged scan in the hook is the most precise path. Review the findings and record suppressions before you gate CI on `high`.
- Secret detection uses patterns and entropy. It does not check whether a key is live.
- Code checks match patterns line by line. They do not follow data through the program.
- GuardScan scans source checkouts, not container images or running clusters.
- The API checks (`--api`) and the GDPR, HIPAA, PCI-DSS and SOC 2 checks (`--compliance`) are off by default. They are pattern hints, not a compliance assessment.

## Documentation

- [Getting started](https://github.com/ntanwir10/GuardScan/blob/main/docs/GETTING_STARTED.md)
- [Install, upgrade and uninstall](https://github.com/ntanwir10/GuardScan/blob/main/docs/INSTALL.md)
- [Command reference](https://github.com/ntanwir10/GuardScan/blob/main/docs/COMMANDS.md)
- [Offline mode and CI](https://github.com/ntanwir10/GuardScan/blob/main/docs/OFFLINE_AND_CI.md): pre-commit hook, suppressions, baselines, SARIF, GitHub Action
- [Dependency vulnerability scanning](https://github.com/ntanwir10/GuardScan/blob/main/docs/VULNERABILITY_SCANNING.md)
- [Chat guide](https://github.com/ntanwir10/GuardScan/blob/main/docs/CHAT_GUIDE.md) and [AI quick reference](https://github.com/ntanwir10/GuardScan/blob/main/docs/AI_QUICK_REFERENCE.md)
- [Language parsers](https://github.com/ntanwir10/GuardScan/blob/main/docs/LANGUAGE_PARSERS.md)
- [Privacy](https://github.com/ntanwir10/GuardScan/blob/main/PRIVACY.md), [Terms](https://github.com/ntanwir10/GuardScan/blob/main/TERMS.md), [Security policy](https://github.com/ntanwir10/GuardScan/blob/main/SECURITY.md)

## Contributing and support

Report bugs and request features in [GitHub Issues](https://github.com/ntanwir10/GuardScan/issues), and ask questions in [Discussions](https://github.com/ntanwir10/GuardScan/discussions). Open a focused pull request with tests and a clear rationale. Report vulnerabilities privately as described in the [security policy](https://github.com/ntanwir10/GuardScan/blob/main/SECURITY.md).

## License

MIT, see [LICENSE](https://github.com/ntanwir10/GuardScan/blob/main/LICENSE).
