# Project map: where everything lives

This is a map of the GuardScan repository. It answers "what did we set up, and where do I look for it". It is also a reference for building another CLI. Every path below is a link; if a link breaks, this page is out of date. For depth, follow the links to the docs that own each topic.

## 1. What GuardScan is

GuardScan is a TypeScript command-line tool, published to npm as [`guardscan`](../cli/package.json) (Node.js 22 or newer). It runs static security and quality scanners locally: secrets, OWASP-style code patterns, dependency vulnerabilities (OSV), licenses, SBOMs, code smells, IaC and Dockerfile checks. Offline mode (`--offline`) blocks every GuardScan network service. AI review is optional and uses the user's own key for Claude, OpenAI, Gemini or OpenRouter, or a local Ollama or LM Studio server. There is no account, no billing and no hosted service. See [README.md](../README.md) and [cli/README.md](../cli/README.md).

## 2. Top-level layout

```text
.
├── cli/                         the npm package: source, tests, scripts, schemas
├── docs/                        user docs, release docs, ADRs
├── catalog/homebrew-tap/        scaffold for the separate Homebrew/Scoop catalog repo
├── .github/                     workflows, release scripts, CODEOWNERS, ledger seed
├── action.yml                   composite GitHub Action
├── release-please-config.json   release-please settings
├── .release-please-manifest.json  current released version (read by release-please)
├── AGENTS.md                    rules for coding agents working in this repo
├── README.md, QUICKSTART.md     entry docs
└── SECURITY.md, PRIVACY.md, TERMS.md, LICENSE
```

| Path | What it is |
|---|---|
| [cli/](../cli/) | Everything that ships. `src/` is the code, `__tests__/` the tests, `scripts/` build and release tooling, `schemas/` JSON Schemas, `docs/` contributor notes. |
| [cli/package.json](../cli/package.json) | Package manifest, npm scripts, `overrides`, `engines`, the `files` allowlist (`dist/`, `schemas/`). |
| [cli/tsconfig.json](../cli/tsconfig.json), [cli/eslint.config.js](../cli/eslint.config.js), [cli/jest.config.js](../cli/jest.config.js) | Compiler, lint and test config. |
| [cli/CHANGELOG.md](../cli/CHANGELOG.md) | Written by release-please; checked by the release contract. |
| [docs/](./) | See section 10. |
| [.github/workflows/](../.github/workflows/) | CI and the release train (sections 5 and 6). |
| [.github/scripts/](../.github/scripts/) | Scripts used only by workflows (section 6). |
| [.github/CODEOWNERS](../.github/CODEOWNERS) | Owner review for release control-plane paths. |
| [.github/release-ledger/](../.github/release-ledger/) | Seed files for the `release-ledger` branch. |
| [.github/release/macos-entitlements.plist](../.github/release/macos-entitlements.plist) | Entitlements for macOS binaries (used only by the `platform` signing policy). |
| [.github/action-test-fixture/](../.github/action-test-fixture/) | Tiny project scanned by `action-test.yml`. |
| [catalog/homebrew-tap/](../catalog/homebrew-tap/README.md) | Bootstrap scaffold for the public catalog repo that holds the Homebrew formula and Scoop bucket. |
| [action.yml](../action.yml) | The GitHub Action (section 8). |
| [release-please-config.json](../release-please-config.json) | One package (`cli`), `separate-pull-requests: false`, `skip-github-release: true`; also bumps the version in `action.yml` and `docs/OFFLINE_AND_CI.md`. |
| [AGENTS.md](../AGENTS.md) | Agent rules (section 11). |

## 3. CLI source map (`cli/src`)

Entry point: [cli/src/index.ts](../cli/src/index.ts). It builds a `commander` program, loads command modules with dynamic `import()`, and registers every command.

### `commands/`: one file per CLI command

Each file exports a function that `index.ts` passes to `.action(...)`.

| File(s) | Command |
|---|---|
| [scan.ts](../cli/src/commands/scan.ts) | `scan`: the comprehensive scan; owns flags, report format and exit code. |
| [security.ts](../cli/src/commands/security.ts) | `security`: secrets, vulnerabilities, insecure patterns. |
| [vuln.ts](../cli/src/commands/vuln.ts) | `vuln`: dependency vulnerabilities and local advisory snapshots. |
| [sbom.ts](../cli/src/commands/sbom.ts) | `sbom`: CycloneDX or SPDX output. |
| [rules.ts](../cli/src/commands/rules.ts), [rules-test.ts](../cli/src/commands/rules-test.ts) | `rules`, `rules test`: custom rules and their fixtures. |
| [mcp.ts](../cli/src/commands/mcp.ts) | `mcp`: MCP server over stdio (section 8). |
| [hook.ts](../cli/src/commands/hook.ts) | `hook`: managed Git pre-commit hook for staged-change scans. |
| [run.ts](../cli/src/commands/run.ts), [test.ts](../cli/src/commands/test.ts), [perf.ts](../cli/src/commands/perf.ts), [mutation.ts](../cli/src/commands/mutation.ts) | Local review, test runner, performance and mutation testing. |
| [init.ts](../cli/src/commands/init.ts), [config.ts](../cli/src/commands/config.ts), [status.ts](../cli/src/commands/status.ts), [reset.ts](../cli/src/commands/reset.ts), [update.ts](../cli/src/commands/update.ts), [capabilities.ts](../cli/src/commands/capabilities.ts) | Setup, config, status, reset, update/uninstall, runtime capabilities. |
| [review.ts](../cli/src/commands/review.ts), [explain.ts](../cli/src/commands/explain.ts), [commit.ts](../cli/src/commands/commit.ts), [docs.ts](../cli/src/commands/docs.ts), [test-gen.ts](../cli/src/commands/test-gen.ts), [refactor.ts](../cli/src/commands/refactor.ts), [threat-model.ts](../cli/src/commands/threat-model.ts), [migrate.ts](../cli/src/commands/migrate.ts), [chat.ts](../cli/src/commands/chat.ts) | AI-assisted commands. Most call a class in `features/`. |
| [models.ts](../cli/src/commands/models.ts), [routing.ts](../cli/src/commands/routing.ts), [budget.ts](../cli/src/commands/budget.ts), [metrics.ts](../cli/src/commands/metrics.ts), [cache.ts](../cli/src/commands/cache.ts), [telemetry.ts](../cli/src/commands/telemetry.ts) | AI model, cost, cache and telemetry management. |

### `core/`: the engines (no CLI parsing here)

| File(s) | Role |
|---|---|
| [scan-engine.ts](../cli/src/core/scan-engine.ts) | Runs every scanner, merges findings into one result, and builds the JSON and SARIF output. |
| [config.ts](../cli/src/core/config.ts) | Config shape, loading, validation and saving (files plus environment). |
| [repository.ts](../cli/src/core/repository.ts), [trusted-git.ts](../cli/src/core/trusted-git.ts) | Git and repository facts; read-only git calls. |
| [secrets-detector.ts](../cli/src/core/secrets-detector.ts), [staged-secrets.ts](../cli/src/core/staged-secrets.ts), [staged-lint.ts](../cli/src/core/staged-lint.ts) | Secret scanning of the tree and of staged changes. |
| [owasp-scanner.ts](../cli/src/core/owasp-scanner.ts), [api-scanner.ts](../cli/src/core/api-scanner.ts), [compliance-checker.ts](../cli/src/core/compliance-checker.ts), [iac-scanner.ts](../cli/src/core/iac-scanner.ts), [dockerfile-scanner.ts](../cli/src/core/dockerfile-scanner.ts), [hygiene-scanner.ts](../cli/src/core/hygiene-scanner.ts) | Pattern scanners. |
| [code-smells.ts](../cli/src/core/code-smells.ts), [code-metrics.ts](../cli/src/core/code-metrics.ts), [source-analysis.ts](../cli/src/core/source-analysis.ts), [js-analysis.ts](../cli/src/core/js-analysis.ts), [loc-counter.ts](../cli/src/core/loc-counter.ts) | Quality analysis on a shared source model. |
| [dependency-scanner.ts](../cli/src/core/dependency-scanner.ts), [osv-client.ts](../cli/src/core/osv-client.ts), [cisa-kev.ts](../cli/src/core/cisa-kev.ts), [vulnerability-cache.ts](../cli/src/core/vulnerability-cache.ts), [package-inventory.ts](../cli/src/core/package-inventory.ts), [resolved-lockfiles.ts](../cli/src/core/resolved-lockfiles.ts), [dependency-insights.ts](../cli/src/core/dependency-insights.ts), [dependency-changes.ts](../cli/src/core/dependency-changes.ts) | Dependency inventory, OSV and CISA KEV lookups, offline snapshot cache. |
| [license-scanner.ts](../cli/src/core/license-scanner.ts), [license-policy.ts](../cli/src/core/license-policy.ts), [project-license.ts](../cli/src/core/project-license.ts) | Licenses and SBOM building. |
| [rule-engine.ts](../cli/src/core/rule-engine.ts) | Custom and Semgrep-style rules. |
| [scan-baseline.ts](../cli/src/core/scan-baseline.ts), [finding-occurrence.ts](../cli/src/core/finding-occurrence.ts), [reviewed-suppressions.ts](../cli/src/core/reviewed-suppressions.ts) | Baselines, stable finding identity, reviewed suppressions. |
| [new-findings.ts](../cli/src/core/new-findings.ts), [optional-checks.ts](../cli/src/core/optional-checks.ts), [test-paths.ts](../cli/src/core/test-paths.ts) | Less noise in full scans: new findings only, opt-in scanners, lower severity in tests. |
| [bounded-response.ts](../cli/src/core/bounded-response.ts) | Network endpoint allowlist (HTTPS or loopback) and size-bounded response reads. |
| [telemetry.ts](../cli/src/core/telemetry.ts), [usage-tracker.ts](../cli/src/core/usage-tracker.ts), [cost-guard.ts](../cli/src/core/cost-guard.ts), [ai-cache.ts](../cli/src/core/ai-cache.ts) | Opt-in telemetry outbox, AI cost and cache. |
| `embedding-*.ts`, [embeddings.ts](../cli/src/core/embeddings.ts), [rag-context.ts](../cli/src/core/rag-context.ts), [codebase-indexer.ts](../cli/src/core/codebase-indexer.ts), [context-builder.ts](../cli/src/core/context-builder.ts), [chatbot-engine.ts](../cli/src/core/chatbot-engine.ts), [citation-check.ts](../cli/src/core/citation-check.ts) | Codebase index, embeddings and RAG context for the AI commands. |
| [test-runner.ts](../cli/src/core/test-runner.ts), [mutation-tester.ts](../cli/src/core/mutation-tester.ts), [performance-tester.ts](../cli/src/core/performance-tester.ts), [linter-integration.ts](../cli/src/core/linter-integration.ts) | Wrappers for the project's own tools. |

### `providers/`: AI backends

| File(s) | Role |
|---|---|
| [base.ts](../cli/src/providers/base.ts) | The `AIProvider` abstract class every backend implements. |
| [claude.ts](../cli/src/providers/claude.ts), [openai.ts](../cli/src/providers/openai.ts), [gemini.ts](../cli/src/providers/gemini.ts), [ollama.ts](../cli/src/providers/ollama.ts) | One file per provider. |
| [factory.ts](../cli/src/providers/factory.ts) | Builds the configured provider and wraps it in decorators. |
| [decorators/](../cli/src/providers/decorators/) | Wrappers that add behaviour without changing the interface: `base-decorator`, `cached-provider`, `retry-provider` (backoff), `rate-limited-provider` (token bucket), `circuit-breaker-provider`, `observable-provider`. |
| `embedding-*.ts`, [embedding-factory.ts](../cli/src/providers/embedding-factory.ts) | Embedding providers (Claude, Gemini, LM Studio, Ollama, OpenAI) and their factory. |
| [model-registry.ts](../cli/src/providers/model-registry.ts), [model-router.ts](../cli/src/providers/model-router.ts), [model-validator.ts](../cli/src/providers/model-validator.ts), [token-counter.ts](../cli/src/providers/token-counter.ts) | Model catalog, routing, validation, token counts. |

### Other directories

| Directory | Role |
|---|---|
| [features/](../cli/src/features/) | AI-assisted features (code review, explainer, commit generator, docs generator, fix suggestions, migration, refactoring, test generator, threat modeling). Called by the matching command. |
| [parsers/](../cli/src/parsers/) | Lightweight parsers for C#, Go, Java, PHP, Python, Ruby and Rust. TypeScript and JavaScript use the compiler AST in `core/js-analysis.ts`. See [LANGUAGE_PARSERS.md](./LANGUAGE_PARSERS.md). |
| [utils/](../cli/src/utils/) | Shared helpers. Important ones: [reporter.ts](../cli/src/utils/reporter.ts) (result types, Markdown and HTML), [execution-policy.ts](../cli/src/utils/execution-policy.ts) (offline, cloud and cache decisions), [private-state.ts](../cli/src/utils/private-state.ts) (owner-only dirs, atomic writes), [process-runner.ts](../cli/src/utils/process-runner.ts) (sanitized child processes), [error-handler.ts](../cli/src/utils/error-handler.ts), [path-helper.ts](../cli/src/utils/path-helper.ts), [version.ts](../cli/src/utils/version.ts), [installation.ts](../cli/src/utils/installation.ts), [source-lexer.ts](../cli/src/utils/source-lexer.ts), [network.ts](../cli/src/utils/network.ts). |
| [constants/](../cli/src/constants/) | API timeouts and URLs, security thresholds, telemetry limits. |
| [types/](../cli/src/types/modelcontextprotocol-server.d.ts) | One hand-written `.d.ts` for the MCP server SDK (its types sit behind package `exports`). |

### How a command runs

1. `index.ts` calls `applyEarlyEnvironmentFlags` (from `utils/execution-policy.ts`) on the raw args, then loads command modules and creates the `commander` `Command` named `guardscan`. Global flags are `--offline`, `--no-telemetry`, `--no-cache`, `--no-auto-update`.
2. A `preAction` hook warns when GuardScan is installed twice. A `postAction` hook checks for updates unless the process already has a failing exit code or the command is `update`, `uninstall`, `config`, `init`, `reset` or `mcp`.
3. `.action(scanCommand)` hands control to `commands/scan.ts`. It resolves the execution policy (`utils/execution-policy.ts`), loads config (`core/config.ts`) and starts the scanners through `scanEngine` in `core/scan-engine.ts`, plus the license, code-quality, test and rule engines in `core/*`.
4. Output: Markdown and HTML go through `reporter.saveReport` in `utils/reporter.ts`. JSON and SARIF are built in `core/scan-engine.ts` and written by the command (`--format markdown|html|json|sarif`).
5. Exit code: `scan.ts` computes `0` (pass), `1` (policy failed, for example `--fail-on` or `--max-findings`) or `2` (operational failure, such as incomplete scanner coverage), and keeps the highest value in `process.exitCode`. The full list is in [COMMANDS.md](./COMMANDS.md).
6. Errors thrown from a command reach the `main().catch` in `index.ts`, which prints the message (a stack only with `GUARDSCAN_DEBUG=true`) and exits `1`.

## 4. Tests and quality gates

Tests live in [cli/__tests__/](../cli/__tests__/). Jest config is [cli/jest.config.js](../cli/jest.config.js): `ts-jest`, `roots: __tests__`, files `*.test.ts`, a setup file ([setup-env.ts](../cli/__tests__/setup-env.ts)), and a global coverage floor (branches 35, functions 55, lines 55, statements 55) that CI enforces on one job.

| Directory | What it tests |
|---|---|
| [core/](../cli/__tests__/core/) | Unit tests for `src/core` engines (largest group). |
| [commands/](../cli/__tests__/commands/), [features/](../cli/__tests__/features/), [providers/](../cli/__tests__/providers/), [utils/](../cli/__tests__/utils/) | Unit tests mirroring the matching `src` directory. |
| [integration/](../cli/__tests__/integration/) | Multi-module flows: baselines, suppressions, lockfiles, secret redaction, MCP server, config lifecycle. |
| [e2e/](../cli/__tests__/e2e/) | Runs the built CLI for every command. |
| [contracts/](../cli/__tests__/contracts/) | Docs match the real commands; release and telemetry contracts. |
| [scripts/](../cli/__tests__/scripts/) | Tests for `cli/scripts` and the release tooling (about 40 files). |
| [release/](../cli/__tests__/release/) | Artifact determinism and the release pull-request policy. |
| [ci/](../cli/__tests__/ci/release-gate.test.ts) | Checks the workflow's `Release gate` logic. |
| [security/](../cli/__tests__/security/), [performance/](../cli/__tests__/performance/) | Injection tests and load tests. |
| [docker/](../cli/__tests__/docker/) | Manual Alpine and Debian container test scripts, a test Dockerfile and a compose file. See [cli/scripts/DOCKER_TESTING_GUIDE.md](../cli/scripts/DOCKER_TESTING_GUIDE.md). |

Gates you run from `cli/`:

| Gate | Command | Where it lives |
|---|---|---|
| Typecheck | `npm run typecheck` (`tsc --noEmit`; `lint` is an alias) | [tsconfig.json](../cli/tsconfig.json) |
| ESLint per-file ratchet | `npm run lint:ratchet` | [eslint-ratchet.js](../cli/scripts/eslint-ratchet.js), [eslint-ratchet-lib.js](../cli/scripts/eslint-ratchet-lib.js), [eslint-baseline.json](../cli/scripts/eslint-baseline.json) |
| Release contracts | `npm run release:validate` and `npm run test:release` | [cli/scripts/release/](../cli/scripts/release/) |
| Package smoke | `npm run test:package` | [package-smoke.js](../cli/scripts/package-smoke.js) |
| Package-manager smoke | `npm run test:package-manager` | [package-manager-smoke.js](../cli/scripts/package-manager-smoke.js) |
| Full suite | `npm test` (`pretest` builds first) | [jest.config.js](../cli/jest.config.js) |

**The lint ratchet.** `eslint-baseline.json` records the error and warning count of every file that still has any. The ratchet fails if a file gets worse. When a file improves it prints a hint to lower the baseline with `npm run lint:ratchet:update`. Project convention: never raise the baseline to make a change pass; fix the code. This is a convention, not something the script enforces (`--write-baseline` will write any numbers). The pattern lets a repo with old lint debt adopt strict rules without fixing everything first.

## 5. CI

Workflows are in [.github/workflows/](../.github/workflows/). Third-party actions are pinned to full commit SHAs.

| Workflow | What it does |
|---|---|
| [ci.yml](../.github/workflows/ci.yml) | Pull-request and push checks (below). Cannot publish. |
| [action-test.yml](../.github/workflows/action-test.yml) | Runs the local `action.yml` against [.github/action-test-fixture](../.github/action-test-fixture/) in offline mode and checks that a valid SARIF file appears. Triggers on changes to `action.yml` or the workflow, and on manual dispatch. |
| [release-please.yml](../.github/workflows/release-please.yml) | Keeps the release PR up to date (section 6). |
| `release-train.yml`, `release-build.yml`, `release-publish.yml`, `release-canary.yml`, `release-credential-health.yml`, `release-first-withdrawal.yml`, `release-provider-rehearsal.yml` | The release train (section 6). |

`ci.yml` jobs:

| Job | Purpose |
|---|---|
| Source and release contract | Version, lockfile, changelog and release contracts; `npm audit --audit-level=moderate` on the locked graph. |
| Typecheck and lint ratchet | `npm run typecheck`, `npm run lint:ratchet`. |
| Test | Matrix: ubuntu and windows, Node 22.23.1, 24.18.0 and 26.5.0. One job (ubuntu, Node 24) runs with enforced coverage and uploads it. |
| Immutable npm artifact | Packs the npm tarball once so later jobs test the same bytes. |
| Offline CLI integration | Installs the build and runs `scan`, `sbom` and `--version` on a fresh fixture, offline. |
| npm package smoke | Installs the packed tarball on each OS and Node version. Full runs only. |
| Package manager smoke | npm, pnpm, yarn modern, yarn classic, bun. Full runs only. |
| Required standalone SEA | Builds and smoke-tests the standalone binary on linux x64 and arm64, macOS arm64 and x64, and Windows x64. Full runs only. |
| **Release gate** | Fan-in job. Passes only if every job above has the expected result. |

**Light versus full.** `FULL_CI` is true for pushes, for the release-please branch (`release-please--branches--main`) and for `release/*` branches. Ordinary pull requests run the light set: the test matrix drops Node 26 and Windows on Node 24 (tests run on Ubuntu with Node 22 and 24, and on Windows with Node 22), and the three "full only" jobs (npm package smoke, package manager smoke, standalone SEA) are skipped.

**One required check.** Branch protection requires only `Release gate` ([RELEASE_ONBOARDING.md](./RELEASE_ONBOARDING.md)). It runs `if: always()` and compares each job result as a string: five jobs must be `success` always, and the three full-only jobs must be `success` on full runs and `skipped` on light runs. A skipped job therefore cannot hide a failure, and a full run cannot skip them. [`cli/__tests__/ci/release-gate.test.ts`](../cli/__tests__/ci/release-gate.test.ts) tests this logic.

## 6. Release train (RC-first)

The train is fail-closed. A tag is an identity, never publication authority. General CI has no tag trigger and no registry access. Depth: [RELEASE_AUTOMATION.md](./RELEASE_AUTOMATION.md) (how it works) and [RELEASE_ONBOARDING.md](./RELEASE_ONBOARDING.md) (one-time provider setup).

### The flow, end to end

| Step | What happens | Implemented in |
|---|---|---|
| 1. Release PR | Conventional commits on `main` make release-please open or update a single release PR on branch `release-please--branches--main`, authored by the release GitHub App with a short-lived token. | [release-please.yml](../.github/workflows/release-please.yml), [release-please-config.json](../release-please-config.json), [.release-please-manifest.json](../.release-please-manifest.json) |
| 2. Owner approval | The owner approves the release PR head with `gh pr review <n> --approve`. The full `Release gate` must pass on it. Do not merge the release PR by hand: that skips the RC soak and has to be reverted. The train's App merges it after promotion (step 8). | [RELEASE_ONBOARDING.md](./RELEASE_ONBOARDING.md); PR policy in [pull-request-policy.js](../cli/scripts/release/pull-request-policy.js) |
| 3. Candidate | Only a manual run starts a candidate: `gh workflow run release-train.yml -f action=candidate -f version=<x.y.z-rc.N> -f release_pr=<n> -f expected_head=<sha>`. The `prepare` job is gated on `workflow_dispatch`, so scheduled runs only reconcile. The train makes a bot-owned commit that changes only RC identity, and the App creates the protected tag. | [release-train.yml](../.github/workflows/release-train.yml) (`prepare`), [candidate.js](../cli/scripts/release/candidate.js) |
| 4. Build | The exact tagged commit is built into the npm tarball, five standalone binaries, Python wheels, SBOMs and a manifest. Executables and `SHA256SUMS` get Sigstore signatures and build attestations. A deterministic checkpoint of the payload is stored before any publication. | [release-build.yml](../.github/workflows/release-build.yml), [checkpoint.js](../cli/scripts/release/checkpoint.js) |
| 5. Publish the RC | npm under dist-tag `next`, a GitHub prerelease, TestPyPI then PyPI, and a preview branch in the catalog repo. | [release-publish.yml](../.github/workflows/release-publish.yml) |
| 6. Canaries | Public install, run and uninstall checks for every required RC channel (below). Each result is appended to the ledger. | [release-canary.yml](../.github/workflows/release-canary.yml), [canary.js](../cli/scripts/release/canary.js) |
| 7. Soak | The RC must stay green for a full 24 hours (below). | [soak.js](../cli/scripts/release/soak.js), [promotion.js](../cli/scripts/release/promotion.js) |
| 8. Promotion | A machine decision (`promotion-decision.json`), not a click. The release App merges the unchanged release PR (`gh pr merge --match-head-commit`), tags the exact merge commit, rebuilds stable artifacts and publishes `latest`. | [release-train.yml](../.github/workflows/release-train.yml) (`reconcile`, `prepare` with `action=promote`), [promotion.js](../cli/scripts/release/promotion.js) |
| 9. Verify | Every channel must reach `verified` in the ledger before the release counts as complete. | [reconcile.js](../cli/scripts/release/reconcile.js), [ledger.js](../cli/scripts/release/ledger.js) |

**Soak thresholds** (from [promotion.js](../cli/scripts/release/promotion.js) and [RELEASE_AUTOMATION.md](./RELEASE_AUTOMATION.md)):

- Window: 24 hours after publication.
- Samples: at least 24 distinct green canary timestamps per required channel.
- Channels (8): npm, pnpm, yarn, bun, github, homebrew, scoop, pypi (`REQUIRED_RC_CHANNELS` in [lib.js](../cli/scripts/release/lib.js)).
- Timing: first sample within 90 minutes of publication, no gap over 90 minutes, newest sample at most 90 minutes old.
- Also required: the release PR head and base are unchanged, and no open incident.
- A missed gap cannot be repaired by waiting. The fix is a new `rc.N`.
- GitHub cron is unreliable, so the soak drives itself: each canary run ends by dispatching the next one ([soak.js](../cli/scripts/release/soak.js), the `continue-soak` job).

### Workflows

| Workflow | Role |
|---|---|
| [release-train.yml](../.github/workflows/release-train.yml) | Orchestrator. Manual actions: `candidate`, `reconcile`, `promote`, `rollback`. Also runs every 30 minutes (reconcile only) and on a `catalog_updated` dispatch. |
| [release-build.yml](../.github/workflows/release-build.yml) | Reusable: signed build of every artifact. |
| [release-publish.yml](../.github/workflows/release-publish.yml) | Reusable: GitHub release, npm and PyPI through OIDC trusted publishing, and the catalog PR. |
| [release-canary.yml](../.github/workflows/release-canary.yml) | Hourly cron plus the self-dispatching soak chain. |
| [release-credential-health.yml](../.github/workflows/release-credential-health.yml) | Reusable: provider credential and account health. With `release_preflight` it also requires the provider-onboarding attestation. |
| [release-provider-rehearsal.yml](../.github/workflows/release-provider-rehearsal.yml) | Rehearsal of Apple and Azure signing while publication is off (only meaningful under the `platform` signing policy). |
| [release-first-withdrawal.yml](../.github/workflows/release-first-withdrawal.yml) | Withdraws the first stable release when the ledger shows no verified predecessor. |

Behaviour is gated by repository variables, among them `RELEASE_AUTOMATION_ENABLED`, `RELEASE_PLEASE_ENABLED`, `RELEASE_PROVIDER_REHEARSAL_ENABLED`, `RELEASE_PROVIDER_ONBOARDING_ATTESTATION` and `RELEASE_APP_ID`, and by the secret `RELEASE_APP_PRIVATE_KEY`.

### `cli/scripts/release/`: the release tool

Run through [index.js](../cli/scripts/release/index.js) (`npm run release -- <command>`; `--help` is the option reference). The same code is called from the workflows.

| Stage | Modules |
|---|---|
| Entry and shared | [index.js](../cli/scripts/release/index.js) (CLI), [lib.js](../cli/scripts/release/lib.js) (channel list, bounded reads), [validators.js](../cli/scripts/release/validators.js), [deterministic.js](../cli/scripts/release/deterministic.js) (byte-order compare for identical output) |
| Candidate and source | [candidate.js](../cli/scripts/release/candidate.js), [pull-request-policy.js](../cli/scripts/release/pull-request-policy.js), [recovery-source.js](../cli/scripts/release/recovery-source.js) |
| Build artifacts | [npm-artifact.js](../cli/scripts/release/npm-artifact.js), [standalone.js](../cli/scripts/release/standalone.js), [standalone-artifact.js](../cli/scripts/release/standalone-artifact.js), [python-wheel.js](../cli/scripts/release/python-wheel.js), [artifact-sbom.js](../cli/scripts/release/artifact-sbom.js), [archive.js](../cli/scripts/release/archive.js), [runtime-artifact-policy.js](../cli/scripts/release/runtime-artifact-policy.js) |
| Manifest, checksums, signing | [manifest.js](../cli/scripts/release/manifest.js), [checksum-inventory.js](../cli/scripts/release/checksum-inventory.js), [signing-policy.js](../cli/scripts/release/signing-policy.js), [provenance.js](../cli/scripts/release/provenance.js) |
| Catalog files | [renderers.js](../cli/scripts/release/renderers.js) (Homebrew formula, Scoop manifest), [adapter-projection.js](../cli/scripts/release/adapter-projection.js) |
| Checkpoint and payload | [checkpoint.js](../cli/scripts/release/checkpoint.js), [canonical-payload.js](../cli/scripts/release/canonical-payload.js), [authenticate-payload.js](../cli/scripts/release/authenticate-payload.js), [restore-npm-payload.js](../cli/scripts/release/restore-npm-payload.js) |
| Publish and compare | [remote.js](../cli/scripts/release/remote.js), [distribution-guards.js](../cli/scripts/release/distribution-guards.js), [publication-evidence.js](../cli/scripts/release/publication-evidence.js) |
| Ledger and state | [events.js](../cli/scripts/release/events.js), [ledger.js](../cli/scripts/release/ledger.js), [active-trains.js](../cli/scripts/release/active-trains.js) |
| Canary and soak | [canary.js](../cli/scripts/release/canary.js), [canary-reports.js](../cli/scripts/release/canary-reports.js), [soak.js](../cli/scripts/release/soak.js) |
| Promotion and recovery | [promotion.js](../cli/scripts/release/promotion.js), [promotion-recovery.js](../cli/scripts/release/promotion-recovery.js), [reconcile.js](../cli/scripts/release/reconcile.js), [first-release-withdrawal.js](../cli/scripts/release/first-release-withdrawal.js) |

### `.github/scripts/`

| File | Purpose |
|---|---|
| [provider-onboarding-attestation.js](../.github/scripts/provider-onboarding-attestation.js) | Computes and checks the provider-onboarding attestation (below). |
| [resume-release-checkpoint.js](../.github/scripts/resume-release-checkpoint.js) | Restores a saved checkpoint so a failed run can resume. Test: [resume-release-checkpoint.test.js](../.github/scripts/resume-release-checkpoint.test.js). |
| [verify-artifact-download.py](../.github/scripts/verify-artifact-download.py) | Verifies a downloaded workflow artifact. Test: [verify-artifact-download.test.js](../.github/scripts/verify-artifact-download.test.js). |
| [verify-release-workflow-security.test.js](../.github/scripts/verify-release-workflow-security.test.js) | Static test of the release workflows' security properties. |

### Schemas (`cli/schemas/`)

Release data is validated against JSON Schemas shipped in [cli/schemas/](../cli/schemas/):

| Schema | Describes |
|---|---|
| [guardscan.release-event.v1](../cli/schemas/guardscan.release-event.v1.schema.json) | One append-only ledger event (sequence, previous hash, idempotency key, payload, digest). |
| [guardscan.release-state.v2](../cli/schemas/guardscan.release-state.v2.schema.json) | State materialized from events. [v1](../cli/schemas/guardscan.release-state.v1.schema.json) is the older mutable state, kept for compatibility. |
| [guardscan.release-manifest.v1](../cli/schemas/guardscan.release-manifest.v1.schema.json) | Every artifact, target and digest for a version. |
| [guardscan.release-checkpoint.v1](../cli/schemas/guardscan.release-checkpoint.v1.schema.json) | The deterministic payload checkpoint. |
| [guardscan.canary-report.v1](../cli/schemas/guardscan.canary-report.v1.schema.json) | One canary result. |
| [guardscan.promotion-decision.v1](../cli/schemas/guardscan.promotion-decision.v1.schema.json), [guardscan.release-approval.v1](../cli/schemas/guardscan.release-approval.v1.schema.json) | The promotion decision and stable approval. |
| [guardscan.channel-catalog.v1](../cli/schemas/guardscan.channel-catalog.v1.schema.json) | The lock file in the catalog repo. |

The same folder also holds the scan output schema ([guardscan.scan.v1](../cli/schemas/guardscan.scan.v1.schema.json)) and vendored third-party schemas (SARIF 2.1.0, CycloneDX 1.7, SPDX 2.3, and helpers) used by tests.

### The ledger

State lives on an orphan `release-ledger` branch, not in `main`. Workflows append `events/vVERSION.jsonl` (hash-chained events) and promotion decisions. Only the release GitHub App may write it. [.github/release-ledger/](../.github/release-ledger/README.md) holds the seed files (`active-versions.json`). Channel states move `planned -> published` or `planned -> submitted -> accepted -> verified`, and any active state can go to `failed`; rollback is expressed as new events (`withdrawn`, `superseded`), never as edits.

### Provider-onboarding attestation

Before release preflight passes, the owner attests that provider accounts and bindings are set up (npm, PyPI, GitHub App, environments, catalog).

- Script: [provider-onboarding-attestation.js](../.github/scripts/provider-onboarding-attestation.js). It hashes the files in its `ATTESTED_PATHS` list: CODEOWNERS, the release workflows and `.github/scripts`, `cli/scripts/release`, `cli/schemas`, `cli/package.json` and lockfile, the catalog verify workflow, and the two `RELEASE_*` docs.
- Variable: `RELEASE_PROVIDER_ONBOARDING_ATTESTATION` holds the printed value. [release-credential-health.yml](../.github/workflows/release-credential-health.yml) compares it with the hash computed from the checkout.
- Run `node .github/scripts/provider-onboarding-attestation.js --attestation` on a clean checkout of `main` and set the variable to the exact output.
- Any change to an attested path changes the hash, so release preflight fails until you recompute it on a clean checkout. It is valid for at most 30 days and must be re-issued before then.
- Set the variable to `false` whenever a binding, account or environment changes.

### Recovery and health

- Rollback: `release-train.yml` with `action=rollback` and a verified `known_good` version restores a known-good source through a forward-fix patch. Nothing rewrites history or overwrites a release.
- First stable release only: with no `known_good`, [release-first-withdrawal.yml](../.github/workflows/release-first-withdrawal.yml) runs instead. It keeps immutable assets, empties the catalog and records provider-owned actions.
- Retries: failed runs resume from the stored checkpoint ([resume-release-checkpoint.js](../.github/scripts/resume-release-checkpoint.js)). An identical remote digest counts as success; a different digest opens an incident and stops the train.
- Credential health: [release-credential-health.yml](../.github/workflows/release-credential-health.yml) runs as a required job inside the train.
- Rehearsal: [release-provider-rehearsal.yml](../.github/workflows/release-provider-rehearsal.yml).

## 7. Distribution channels

Selected channels come from `CHANNELS` and `REQUIRED_RC_CHANNELS` in [lib.js](../cli/scripts/release/lib.js). WinGet and Chocolatey are retired and no train selects them. Homebrew Core is a dormant option, off by default. User commands are in [INSTALL.md](./INSTALL.md).

| Channel | Defined / rendered in | Smoke-tested by |
|---|---|---|
| npm | [npm-artifact.js](../cli/scripts/release/npm-artifact.js); published by [release-publish.yml](../.github/workflows/release-publish.yml) with provenance and OIDC | `ci.yml` "npm package smoke" ([package-smoke.js](../cli/scripts/package-smoke.js)); canary `package-managers` job |
| pnpm, yarn (classic and modern), bun | Same npm package, no separate artifact | `ci.yml` "Package manager smoke" ([package-manager-smoke.js](../cli/scripts/package-manager-smoke.js)); canary `package-managers` matrix |
| GitHub Releases (standalone SEA binaries for linux x64/arm64, macOS x64/arm64, Windows x64) | [standalone.js](../cli/scripts/release/standalone.js), [standalone-artifact.js](../cli/scripts/release/standalone-artifact.js); design in [ADR 006](./adrs/006-node-sea-standalone-distribution.md) | `ci.yml` "Required standalone SEA" on five runners; the ADR requires a smoke test with Node absent from `PATH`; canary `native-and-pypi` |
| Homebrew tap | [renderers.js](../cli/scripts/release/renderers.js) renders `Formula/guardscan.rb`; scaffold in [catalog/homebrew-tap](../catalog/homebrew-tap/README.md) | Catalog [verify.yml](../catalog/homebrew-tap/.github/workflows/verify.yml) reproduces generated bytes; canary `adapters` (`homebrew-macos`, `homebrew-linux`) |
| Scoop | [renderers.js](../cli/scripts/release/renderers.js) renders `bucket/guardscan.json` into the same catalog repo | Canary `adapters` (`scoop`, Windows) |
| PyPI / pipx (`guardscan-cli`) | [python-wheel.js](../cli/scripts/release/python-wheel.js) wraps the standalone binary in per-platform wheels; trusted publishing in `release-train.yml` jobs `pypi-test` then `pypi` | TestPyPI lifecycle job `pypi-test-lifecycle` in `release-train.yml`; canary `native-and-pypi` |

Homebrew and Scoop share one catalog repo and one lock file ([channel-catalog schema](../cli/schemas/guardscan.channel-catalog.v1.schema.json)). Generated files are checked byte for byte against the release manifest ([adapter-projection.js](../cli/scripts/release/adapter-projection.js)).

## 8. Other integration surfaces

| Surface | Where | Notes |
|---|---|---|
| GitHub Action | [action.yml](../action.yml) | Composite action. Inputs: `command` (`security` or `scan`), `fail-on`, `offline`, `baseline-ref`, `sarif-file`, `upload-sarif`, `working-directory`. Validates every input, then runs GuardScan and optionally uploads SARIF to code scanning. Tested by [action-test.yml](../.github/workflows/action-test.yml). Usage: [OFFLINE_AND_CI.md](./OFFLINE_AND_CI.md). |
| JSON and SARIF output | `--format json` or `--format sarif`; built in [scan-engine.ts](../cli/src/core/scan-engine.ts) | JSON shape: [guardscan.scan.v1.schema.json](../cli/schemas/guardscan.scan.v1.schema.json). SARIF is checked against the vendored [sarif-schema-2.1.0.json](../cli/schemas/sarif-schema-2.1.0.json). SBOMs use the CycloneDX and SPDX schemas in the same folder. |
| MCP server | `guardscan mcp`, [commands/mcp.ts](../cli/src/commands/mcp.ts) | Stdio server (`@modelcontextprotocol/server`) with the tools `explain_rule`, `list_rules`, `scan` and `security`. Offline. stdout carries the protocol, so diagnostics go elsewhere. Test: [mcp-server.test.ts](../cli/__tests__/integration/mcp-server.test.ts). |
| Docker | [DOCKER_GUIDE.md](./DOCKER_GUIDE.md) | A guide only; no image is published. Manual container tests (Alpine, Debian, compose) are in [cli/__tests__/docker/](../cli/__tests__/docker/). |
| Telemetry collector | [TELEMETRY_COLLECTOR.md](./TELEMETRY_COLLECTOR.md), [ADR 007](./adrs/007-retire-hosted-cloudflare-telemetry.md) | Sync goes only to a collector the user runs. |

## 9. Supply-chain and security practices

| Practice | Where |
|---|---|
| Lockfile plus `overrides` to pin patched transitive versions | [cli/package.json](../cli/package.json) (`overrides`), [cli/package-lock.json](../cli/package-lock.json); a test checks the lock: [security-dependencies.test.ts](../cli/__tests__/scripts/security-dependencies.test.ts) |
| `npm audit --audit-level=moderate` | `source-contract` job in [ci.yml](../.github/workflows/ci.yml) |
| `npm ci` from the lockfile | CI and release workflows |
| Third-party actions pinned to commit SHAs; no dependency caches in release workflows | all workflows; [RELEASE_AUTOMATION.md](./RELEASE_AUTOMATION.md) |
| Workflow security test | [verify-release-workflow-security.test.js](../.github/scripts/verify-release-workflow-security.test.js) |
| Short-lived GitHub App tokens, App-only tags, immutable releases, protected `release-ledger` branch | [release-please.yml](../.github/workflows/release-please.yml), [release-train.yml](../.github/workflows/release-train.yml), [RELEASE_ONBOARDING.md](./RELEASE_ONBOARDING.md) |
| Checksums, Sigstore signatures, build attestations, npm provenance, SBOM per artifact | [signing-policy.js](../cli/scripts/release/signing-policy.js) (current policy `community`), [provenance.js](../cli/scripts/release/provenance.js), [artifact-sbom.js](../cli/scripts/release/artifact-sbom.js), [checksum-inventory.js](../cli/scripts/release/checksum-inventory.js) |
| OIDC trusted publishing | [release-publish.yml](../.github/workflows/release-publish.yml), [release-train.yml](../.github/workflows/release-train.yml) |
| Build fails if forbidden strings would ship in runtime files | [runtime-artifact-policy.js](../cli/scripts/release/runtime-artifact-policy.js) |
| CODEOWNERS on the release control plane | [.github/CODEOWNERS](../.github/CODEOWNERS) |
| Offline mode and network allowlist | [execution-policy.ts](../cli/src/utils/execution-policy.ts) decides; [bounded-response.ts](../cli/src/core/bounded-response.ts) allows only HTTPS or loopback endpoints and caps response size; [OFFLINE_AND_CI.md](./OFFLINE_AND_CI.md) |
| Safe local state and child processes | [private-state.ts](../cli/src/utils/private-state.ts), [process-runner.ts](../cli/src/utils/process-runner.ts) |
| Disclosure policy | [SECURITY.md](../SECURITY.md) |

## 10. Docs index

| File | What it covers |
|---|---|
| [GETTING_STARTED.md](./GETTING_STARTED.md) | First steps. |
| [INSTALL.md](./INSTALL.md) | Install, upgrade and uninstall for every channel. |
| [COMMANDS.md](./COMMANDS.md) | Every command, flag and exit code. |
| [OFFLINE_AND_CI.md](./OFFLINE_AND_CI.md) | Offline mode, `--fail-on`, SARIF, GitHub Actions. |
| [VULNERABILITY_SCANNING.md](./VULNERABILITY_SCANNING.md) | Dependency scanning with OSV and local snapshots. |
| [CHAT_GUIDE.md](./CHAT_GUIDE.md), [AI_QUICK_REFERENCE.md](./AI_QUICK_REFERENCE.md) | AI chat and provider reference. |
| [LANGUAGE_PARSERS.md](./LANGUAGE_PARSERS.md) | Which languages are parsed and how. |
| [DOCKER_GUIDE.md](./DOCKER_GUIDE.md) | Running in a container. |
| [TELEMETRY_COLLECTOR.md](./TELEMETRY_COLLECTOR.md) | Self-hosted telemetry collector protocol. |
| [FUNCTIONAL_ACCEPTANCE.md](./FUNCTIONAL_ACCEPTANCE.md) | Each public command mapped to its strongest evidence and launch gate. |
| [RELEASE_AUTOMATION.md](./RELEASE_AUTOMATION.md) | Release train design and operation. |
| [RELEASE_ONBOARDING.md](./RELEASE_ONBOARDING.md) | One-time provider setup and activation order. |
| [PROJECT_MAP.md](./PROJECT_MAP.md) | This page. |
| [adrs/README.md](./adrs/README.md) | ADR index (ADR 002 is intentionally unused). |
| [adrs/001-cloudflare-workers-backend.md](./adrs/001-cloudflare-workers-backend.md) | Historical hosted backend; superseded by ADR 007. |
| [adrs/003-privacy-first-architecture.md](./adrs/003-privacy-first-architecture.md) | Local analysis and BYOK providers. |
| [adrs/004-typescript-strict-mode.md](./adrs/004-typescript-strict-mode.md) | TypeScript strict mode. |
| [adrs/005-byok-ai-model.md](./adrs/005-byok-ai-model.md) | Bring your own AI key. |
| [adrs/006-node-sea-standalone-distribution.md](./adrs/006-node-sea-standalone-distribution.md) | Node.js SEA standalone binaries. |
| [adrs/007-retire-hosted-cloudflare-telemetry.md](./adrs/007-retire-hosted-cloudflare-telemetry.md) | Retiring the hosted telemetry backend. |
| [../cli/docs/DEBUGGING.md](../cli/docs/DEBUGGING.md) | Contributor guide: debugging. |
| [../cli/docs/PERFORMANCE.md](../cli/docs/PERFORMANCE.md) | Contributor guide: performance. |
| [../cli/docs/TESTING_TOOLS.md](../cli/docs/TESTING_TOOLS.md) | Contributor guide: testing tools. |

## 11. Developer tooling

- [AGENTS.md](../AGENTS.md) holds the rules for coding agents in this repo. Today it documents the graphify knowledge graph: query it before searching raw files, and run `graphify update .` after code changes.
- The graph lives in a local `graphify-out/` directory. It is gitignored and must not appear in pull requests.
- Commit style: conventional commits (`feat:`, `fix:`, `docs:`). release-please reads them to pick the version and write the changelog.
- Every source file opens with a one- or two-line purpose comment (JSON schemas use a top-level `description`), so `head -2` over a directory gives a quick map of it.
- Build from source: `cd cli && npm ci && npm run build && npm test` (see the README).
- `GUARDSCAN_DEBUG=true` prints stacks; see [cli/docs/DEBUGGING.md](../cli/docs/DEBUGGING.md).

## 12. Reuse checklist for a new CLI

| Pattern | Why | Copy from |
|---|---|---|
| Per-file lint ratchet with a committed baseline | Adopt strict lint on old code; stop files getting worse | [eslint-ratchet.js](../cli/scripts/eslint-ratchet.js), [eslint-ratchet-lib.js](../cli/scripts/eslint-ratchet-lib.js), [eslint-baseline.json](../cli/scripts/eslint-baseline.json), the `lint:ratchet` scripts in [package.json](../cli/package.json) |
| Light and full CI with one required `Release gate` | Fast pull requests, full proof on release paths, one name in branch protection | [ci.yml](../.github/workflows/ci.yml) (`FULL_CI`, `release-gate`), [release-gate.test.ts](../cli/__tests__/ci/release-gate.test.ts) |
| release-please for versions and changelog | No hand-edited versions; one release PR | [release-please-config.json](../release-please-config.json), [.release-please-manifest.json](../.release-please-manifest.json), [release-please.yml](../.github/workflows/release-please.yml) |
| RC first, soak, then promote; App-only tags | Stable ships only after the same bytes ran green for 24 hours | [release-train.yml](../.github/workflows/release-train.yml), [promotion.js](../cli/scripts/release/promotion.js), [soak.js](../cli/scripts/release/soak.js) |
| Append-only, hash-chained release ledger on its own branch | Auditable state; recovery by new events | [events.js](../cli/scripts/release/events.js), [ledger.js](../cli/scripts/release/ledger.js), [.github/release-ledger/](../.github/release-ledger/README.md) |
| Provider attestation bound to control-plane file hashes | Edits to release code force a recheck of provider setup | [provider-onboarding-attestation.js](../.github/scripts/provider-onboarding-attestation.js) |
| Multi-channel packaging with generated catalog files and smoke tests per channel | One manifest drives every channel | [renderers.js](../cli/scripts/release/renderers.js), [standalone.js](../cli/scripts/release/standalone.js), [python-wheel.js](../cli/scripts/release/python-wheel.js), [package-manager-smoke.js](../cli/scripts/package-manager-smoke.js), [release-canary.yml](../.github/workflows/release-canary.yml) |
| Standalone binary with Node SEA | No runtime needed on the user's machine | [ADR 006](./adrs/006-node-sea-standalone-distribution.md), [standalone.js](../cli/scripts/release/standalone.js) |
| Deterministic builds and checksums | Same input gives the same bytes; verifiable retries | [deterministic.js](../cli/scripts/release/deterministic.js), [archive.js](../cli/scripts/release/archive.js), [artifact-determinism.test.ts](../cli/__tests__/release/artifact-determinism.test.ts) |
| JSON Schemas for every machine output, validated in tests | Stable contracts for CI users and the release tool | [cli/schemas/](../cli/schemas/), [guardscan.scan.v1.schema.json](../cli/schemas/guardscan.scan.v1.schema.json) |
| Composite GitHub Action with input validation and its own test workflow | Easy CI adoption with a safe surface | [action.yml](../action.yml), [action-test.yml](../.github/workflows/action-test.yml) |
| Offline-first execution policy and an endpoint allowlist | Trust: no network unless the user allows it | [execution-policy.ts](../cli/src/utils/execution-policy.ts), [bounded-response.ts](../cli/src/core/bounded-response.ts) |
| Command / core / provider split with decorators for cross-cutting behaviour | Thin commands, testable engines, retry and cache without touching providers | [index.ts](../cli/src/index.ts), [cli/src/core/](../cli/src/core/), [providers/decorators/](../cli/src/providers/decorators/) |
| Exit codes that separate policy failure from operational failure | CI can tell "findings" from "tool broke" | [scan.ts](../cli/src/commands/scan.ts) (`0`, `1`, `2`) |
| MCP server as a thin command over the same engines | Agents get the tool without a second code path | [mcp.ts](../cli/src/commands/mcp.ts) |
| Docs-match-code contract test | Docs cannot drift from real flags | [documentation-command-contracts.test.ts](../cli/__tests__/contracts/documentation-command-contracts.test.ts) |
| CODEOWNERS on release paths; pinned actions; `npm audit` plus `overrides` | Supply-chain hygiene | [.github/CODEOWNERS](../.github/CODEOWNERS), [cli/package.json](../cli/package.json) |
| One purpose comment at the top of every file | Fast orientation, easy later mapping | any file in [cli/src/core/](../cli/src/core/) or [cli/scripts/release/](../cli/scripts/release/) |
| Agent rules in `AGENTS.md` | Consistent agent behaviour per repo | [AGENTS.md](../AGENTS.md) |
