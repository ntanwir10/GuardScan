# Changelog


## [1.4.0-rc.1] - 2027-01-01

Release candidate derived from stable release PR #115 at f76a03a2b1f222a6ab4d22a0422c85416a8e0745.

All notable changes to GuardScan will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0](https://github.com/ntanwir10/GuardScan/compare/v1.3.2...v1.4.0) (2027-01-01)


### Features

* **action:** fail pull requests only on findings they add. Set the `new-only` input to `false` to count every finding ([#114](https://github.com/ntanwir10/GuardScan/issues/114)) ([e0e4b9f](https://github.com/ntanwir10/GuardScan/commit/e0e4b9f88160873cc064f64fb188b742f77cdf2c))
* **cli:** add `--new-since` to `scan` and `security`, to fail only on findings added since a Git ref ([#114](https://github.com/ntanwir10/GuardScan/issues/114)) ([e0e4b9f](https://github.com/ntanwir10/GuardScan/commit/e0e4b9f88160873cc064f64fb188b742f77cdf2c))
* **cli:** cap pattern guesses in test and example files at low severity. Recognised keys, malware markers and vulnerable packages keep their severity, and `--full-test-severity` restores the old behavior ([#114](https://github.com/ntanwir10/GuardScan/issues/114)) ([e0e4b9f](https://github.com/ntanwir10/GuardScan/commit/e0e4b9f88160873cc064f64fb188b742f77cdf2c))
* **cli:** turn the API and compliance checks off by default. Turn them on with `--api` and `--compliance`. Pipelines that failed only on these findings will now pass ([#114](https://github.com/ntanwir10/GuardScan/issues/114)) ([e0e4b9f](https://github.com/ntanwir10/GuardScan/commit/e0e4b9f88160873cc064f64fb188b742f77cdf2c))


### Bug Fixes

* **cli:** stop blaming a commit for an old secret in Git history that is only next to a changed line ([#114](https://github.com/ntanwir10/GuardScan/issues/114)) ([e0e4b9f](https://github.com/ntanwir10/GuardScan/commit/e0e4b9f88160873cc064f64fb188b742f77cdf2c))

## [1.3.2](https://github.com/ntanwir10/GuardScan/compare/v1.3.1...v1.3.2) (2026-12-31)


### Bug Fixes

* **cli:** show blocking findings and detect more leaked tokens ([#111](https://github.com/ntanwir10/GuardScan/issues/111)) ([c0ec825](https://github.com/ntanwir10/GuardScan/commit/c0ec825269f59002d2bc308fed6977aedeb4cc9d))
* **deps:** update axios, js-yaml and semver to patched versions ([#112](https://github.com/ntanwir10/GuardScan/issues/112)) ([235fb90](https://github.com/ntanwir10/GuardScan/commit/235fb905ddbb11c097a239f7beb05ee49997e275))

## [1.3.1](https://github.com/ntanwir10/GuardScan/compare/v1.3.0...v1.3.1) (2026-12-14)


### Bug Fixes

* **cli:** name agent-config and malware checks in the staged scan scope ([#108](https://github.com/ntanwir10/GuardScan/issues/108)) ([e77efc6](https://github.com/ntanwir10/GuardScan/commit/e77efc69faa31c789e8f865a561ec32424d1c0b0))

## [1.3.0](https://github.com/ntanwir10/GuardScan/compare/v1.2.0...v1.3.0) (2026-12-07)


### Features

* **cli:** add --format html to scan and security ([#90](https://github.com/ntanwir10/GuardScan/issues/90)) ([c108373](https://github.com/ntanwir10/GuardScan/commit/c10837304e2b93c10e5f3664de84af9ccefc57cb))
* **cli:** add an MCP server mode (guardscan mcp) ([#91](https://github.com/ntanwir10/GuardScan/issues/91)) ([88525df](https://github.com/ntanwir10/GuardScan/commit/88525df303db52a70818ddfd4d413a64f15dd7db))
* **cli:** check AI explanations against the cited code ([#92](https://github.com/ntanwir10/GuardScan/issues/92)) ([78f541e](https://github.com/ntanwir10/GuardScan/commit/78f541e7b0cb8a1cd45694aeb120fef044c887a7))
* **cli:** license allow and deny policy ([#94](https://github.com/ntanwir10/GuardScan/issues/94)) ([a9f88e8](https://github.com/ntanwir10/GuardScan/commit/a9f88e89d5a213ae7105de178689550f0aaaf057))
* **cli:** review dependency changes against a base ref ([#88](https://github.com/ntanwir10/GuardScan/issues/88)) ([c776fe0](https://github.com/ntanwir10/GuardScan/commit/c776fe0ea55706b79f040ce6247b6226b44bc093))


### Bug Fixes

* **cli:** address review findings on license, API and compliance scanners ([#98](https://github.com/ntanwir10/GuardScan/issues/98)) ([924da73](https://github.com/ntanwir10/GuardScan/commit/924da73a0db3188814f8f4dd8f155805e12cb8cf))
* **cli:** cut false high and critical findings from the heuristic scanners ([#85](https://github.com/ntanwir10/GuardScan/issues/85)) ([369f1c1](https://github.com/ntanwir10/GuardScan/commit/369f1c1a0078c376f8fcc44c5bf1731bd3edd8db))
* **cli:** match .gitignore case like git in loc-counter and dependency-insights ([#100](https://github.com/ntanwir10/GuardScan/issues/100)) ([4e0f9c1](https://github.com/ntanwir10/GuardScan/commit/4e0f9c19ab21657f0bd15380ef44874ebe687627))
* **cli:** post-1.2 follow-ups ([#93](https://github.com/ntanwir10/GuardScan/issues/93)) ([c088e50](https://github.com/ntanwir10/GuardScan/commit/c088e50347492f8b114a377a18221e3be18c52c2))
* **cli:** scan huge one-line routes instead of dropping them ([#101](https://github.com/ntanwir10/GuardScan/issues/101)) ([8d9f8df](https://github.com/ntanwir10/GuardScan/commit/8d9f8df18c3c32c85d96e60198496368488f35a3))
* **cli:** skip nested repositories and untracked gitignored directories in security walkers ([#102](https://github.com/ntanwir10/GuardScan/issues/102)) ([0a4306b](https://github.com/ntanwir10/GuardScan/commit/0a4306b2ea7c84dc0c960a9ee1d6f61467704a5f))
* **deps:** resolve npm audit advisories blocking CI ([#96](https://github.com/ntanwir10/GuardScan/issues/96)) ([dd3398e](https://github.com/ntanwir10/GuardScan/commit/dd3398e31c303c54c69e20177a098dace5fe76a0))
* **release:** pin pipx 1.19.2 and retry transient canary network calls ([#105](https://github.com/ntanwir10/GuardScan/issues/105)) ([4c2f8dd](https://github.com/ntanwir10/GuardScan/commit/4c2f8dd9ec4cb1a38e07d3ad733a512240811f61))

## [1.2.0](https://github.com/ntanwir10/GuardScan/compare/v1.1.2...v1.2.0) (2026-11-29)


### Features

* add a GitHub Action for GuardScan ([#79](https://github.com/ntanwir10/GuardScan/issues/79)) ([c3e7646](https://github.com/ntanwir10/GuardScan/commit/c3e764635eadec0f987e8886b481e2da454a5ed0))
* **cli:** accurate code-smell and complexity checks ([#75](https://github.com/ntanwir10/GuardScan/issues/75)) ([e2ea77b](https://github.com/ntanwir10/GuardScan/commit/e2ea77b77cfe27ae1f068f1409feecda94677df9))
* **cli:** add dependency insights to scan ([#74](https://github.com/ntanwir10/GuardScan/issues/74)) ([cdc39e9](https://github.com/ntanwir10/GuardScan/commit/cdc39e964b2fa1b96ca654549631038d54515325))
* **cli:** agent-configuration rule pack ([847f5ce](https://github.com/ntanwir10/GuardScan/commit/847f5ce3ac39ceb27b39c553487dcca6f0b85fda))
* **cli:** built-in payment, agent-config and malware pattern checks ([#76](https://github.com/ntanwir10/GuardScan/issues/76)) ([96c84c3](https://github.com/ntanwir10/GuardScan/commit/96c84c3a6d099c6c2ad7d7445ac7a0a21729f5b9))
* **cli:** coverage follow-ups ([#81](https://github.com/ntanwir10/GuardScan/issues/81)) ([7e22e66](https://github.com/ntanwir10/GuardScan/commit/7e22e662f82c2b1e92a0503266213de463077584))
* **cli:** lint and code-pattern checks on staged added lines ([#73](https://github.com/ntanwir10/GuardScan/issues/73)) ([3e4badc](https://github.com/ntanwir10/GuardScan/commit/3e4badca97c5e4dd96ca083b6b6f684335228514))
* **cli:** opt-in custom rules for scan and security ([847f5ce](https://github.com/ntanwir10/GuardScan/commit/847f5ce3ac39ceb27b39c553487dcca6f0b85fda))
* **cli:** read Bun text and uv lockfiles ([847f5ce](https://github.com/ntanwir10/GuardScan/commit/847f5ce3ac39ceb27b39c553487dcca6f0b85fda))
* **cli:** report-only secrets baseline ([847f5ce](https://github.com/ntanwir10/GuardScan/commit/847f5ce3ac39ceb27b39c553487dcca6f0b85fda))
* **cli:** reviewed finding suppressions ([847f5ce](https://github.com/ntanwir10/GuardScan/commit/847f5ce3ac39ceb27b39c553487dcca6f0b85fda))
* **cli:** scan staged changes for secrets and manage a pre-commit hook ([#72](https://github.com/ntanwir10/GuardScan/issues/72)) ([2475945](https://github.com/ntanwir10/GuardScan/commit/2475945298c801dbe96dbd53772d8935665a8b8f))
* **cli:** update and uninstall through the owning package manager ([#69](https://github.com/ntanwir10/GuardScan/issues/69)) ([2f8f36b](https://github.com/ntanwir10/GuardScan/commit/2f8f36b441c46b188e4d4f95a4a66d066b8346d7))
* **cli:** versioned finding identity for scan findings ([847f5ce](https://github.com/ntanwir10/GuardScan/commit/847f5ce3ac39ceb27b39c553487dcca6f0b85fda))
* **cli:** warn when GuardScan is installed more than once ([#71](https://github.com/ntanwir10/GuardScan/issues/71)) ([88dbaba](https://github.com/ntanwir10/GuardScan/commit/88dbaba24bb7b66279f0ad922cbefa34bedc1953))


### Bug Fixes

* **cli:** make OWASP checks linear-time and validate sbom and license inputs ([#80](https://github.com/ntanwir10/GuardScan/issues/80)) ([8b9d3ea](https://github.com/ntanwir10/GuardScan/commit/8b9d3ea801513a4605ff850e6e0f4f8ba7d4615c))
* **cli:** remove scanner hangs and false high findings ([#77](https://github.com/ntanwir10/GuardScan/issues/77)) ([2821774](https://github.com/ntanwir10/GuardScan/commit/28217740e52c804506093c4801a931501e6db8af))

## [1.1.2](https://github.com/ntanwir10/GuardScan/compare/v1.1.1...v1.1.2) (2026-11-16)


### Bug Fixes

* **release:** drop WinGet and Chocolatey channels ([#62](https://github.com/ntanwir10/GuardScan/issues/62)) ([66d2683](https://github.com/ntanwir10/GuardScan/commit/66d268375ba7ab71326e6683cf96fb50dc0419ac))
* **release:** find the WinGet PR by the title the workflow gives it ([#56](https://github.com/ntanwir10/GuardScan/issues/56)) ([91f4206](https://github.com/ntanwir10/GuardScan/commit/91f4206b7ff9bee04138304ef771d3c8652287d7))
* **release:** finish stable-only channel publication ([#53](https://github.com/ntanwir10/GuardScan/issues/53)) ([06cb366](https://github.com/ntanwir10/GuardScan/commit/06cb366c659de969754ba53cedfe585327d65e46))
* **release:** give wingetcreate the documented WinGet token ([#55](https://github.com/ntanwir10/GuardScan/issues/55)) ([d63fc85](https://github.com/ntanwir10/GuardScan/commit/d63fc85e4117549d1c78a306b07a04ada9b211a5))
* **release:** run PyPI and ledger jobs on a resumed promote ([#58](https://github.com/ntanwir10/GuardScan/issues/58)) ([12fc696](https://github.com/ntanwir10/GuardScan/commit/12fc696a769e53e6186c6ccd39521c27dd53058c))
* **release:** stop WinGet and Chocolatey moderation from blocking the next release ([#61](https://github.com/ntanwir10/GuardScan/issues/61)) ([20d51b5](https://github.com/ntanwir10/GuardScan/commit/20d51b594177f99a27b1a37108e6d51fd6aedce7))
* **release:** uninstall the local WinGet manifest by manifest ([#54](https://github.com/ntanwir10/GuardScan/issues/54)) ([1f9edf3](https://github.com/ntanwir10/GuardScan/commit/1f9edf386b3779bcdcf4d49ff0a5efa2223c9cde))
* **scanners:** stop flagging lockfile checksums and license metadata ([#57](https://github.com/ntanwir10/GuardScan/issues/57)) ([712d972](https://github.com/ntanwir10/GuardScan/commit/712d972792ae05b67b845afe16ac3de5bc61e592))
* **scanner:** stop scanning GuardScan's own earlier reports ([#59](https://github.com/ntanwir10/GuardScan/issues/59)) ([6de3113](https://github.com/ntanwir10/GuardScan/commit/6de3113741614be2dbec8f7b1cc571a194875f18))

## [1.1.1](https://github.com/ntanwir10/GuardScan/compare/v1.1.0...v1.1.1) (2026-11-14)


### Features

* **release:** drive the 24-hour RC soak from a self-dispatching canary chain ([#48](https://github.com/ntanwir10/GuardScan/issues/48)) ([17a71db](https://github.com/ntanwir10/GuardScan/commit/17a71db522209eaebc910eb39cd9581726a15156))


### Bug Fixes

* **models:** current registry and prices, provider params for new models, CVE label ([#50](https://github.com/ntanwir10/GuardScan/issues/50)) ([9b6423b](https://github.com/ntanwir10/GuardScan/commit/9b6423bd41f16c1fea2a459756ee4387afd50bc4))
* **release:** add a community signing policy for unsigned native channels ([#38](https://github.com/ntanwir10/GuardScan/issues/38)) ([4b9d458](https://github.com/ntanwir10/GuardScan/commit/4b9d458a791538526eb8d4192463015a1dac98f1))
* **release:** make the Homebrew, Scoop and Yarn canaries pass on current tooling ([#47](https://github.com/ntanwir10/GuardScan/issues/47)) ([788b01f](https://github.com/ntanwir10/GuardScan/commit/788b01fcdc938172288d5832d53febac787fd14c))
* **release:** pass a merge SHA to promotion only for a merged release PR ([#52](https://github.com/ntanwir10/GuardScan/issues/52)) ([6475e1d](https://github.com/ntanwir10/GuardScan/commit/6475e1db47d14a69e46c8696fe8ad04bb4ca272d))
* **release:** record glibc in Linux standalone prototype metadata ([#43](https://github.com/ntanwir10/GuardScan/issues/43)) ([da805da](https://github.com/ntanwir10/GuardScan/commit/da805da69d291e8f403a9474b235afb686bd3702))
* **release:** resolve canary incidents left by a transient report gap ([#51](https://github.com/ntanwir10/GuardScan/issues/51)) ([6096910](https://github.com/ntanwir10/GuardScan/commit/60969103eb0cae236ba4ff79c05358175d1fae43))
* **release:** stop flaky Windows smoke timeouts and a permanently red health monitor ([#42](https://github.com/ntanwir10/GuardScan/issues/42)) ([9620dae](https://github.com/ntanwir10/GuardScan/commit/9620dae1a11e034bce0912de9975cdb9dd86ce36))

## [1.1.0] - 2026-11-08

### Added

- Added fail-closed release-train and catalog-integrity tooling.
- Static-safe `guardscan scan` execution with explicit `--run-project-code` trust capability, scrubbed child environments, report execution-mode metadata, and optional OS-backed network isolation.
- Official SPDX 2.3 and CycloneDX 1.7 serializers with vendored schema validation.
- Exact vulnerability snapshot validation and tri-state CISA KEV coverage metadata.
- Versioned release-manifest and release-state contracts with deterministic planning, dry-run, preparation, status, and resume tooling.
- Manifest-bound stable-promotion approval evidence, atomic publication-ledger transitions, and deterministic native package adapter validation.
- A fail-closed host-native Node.js SEA prototype builder and five-target non-publishable CI feasibility matrix.
- Packed-artifact compatibility gates for npm, pnpm, Yarn Modern, Yarn Classic, and Bun.
- Native OSV-backed dependency vulnerability scanning with `guardscan vuln`, `cve`, and `audit` commands.
- Exact-version inventory support across JavaScript, Python, Go, Rust, Ruby, and Maven projects.
- Offline vulnerability coverage snapshots and explicit database status/update/clear commands.
- Stable finding fingerprints, deterministic scanner execution, comprehensive versioned JSON, and schema-valid SARIF.
- Explicit telemetry status, sync, and clear commands with a strict privacy allowlist.
- Repository-scoped and global cache clearing.
- Windows and expanded Node.js CI coverage plus installed-package smoke tests.
- A machine-readable `guardscan capabilities --json` diagnostic that exercises
  optional token-counting and chart-rendering boundaries and reports observed
  safe fallback behavior.

### Changed

- Improved scan coverage reporting, offline safeguards, and privacy-safe local state handling.
- `guardscan run` now always executes required local scanners before optional AI enrichment and records incomplete coverage as operational exit code `2`.
- Offline Ollama and LM Studio endpoints now require literal loopback IPs. Remote self-hosted endpoints require online mode and `allowRemoteSelfHosted: true`.
- Telemetry and metrics retention, clearing, status, and migration now process the complete state directory with journaled rollback.
- Self-hosted telemetry delivery requires an explicit `GUARDSCAN_TELEMETRY_URL`; consent only queues allowlisted events locally until the user runs `guardscan telemetry sync`.
- Configuration parsing is size-, depth-, node-, alias-, and schema-bounded; read-modify-write updates are lease-serialized across processes.
- The supported Node.js runtime floor is now 22, with package smoke coverage on Node 22 and 24 across Linux, macOS, and Windows.
- Scanner failures and incomplete vulnerability coverage now fail closed with typed exit code `2` unless partial execution is explicitly allowed.
- CVE scanning is enabled by default when supported dependency manifests are present.
- Offline policy is enforced centrally for cloud AI, embeddings, update checks, telemetry, and advisory lookups.
- Environment-only cloud credentials and keyless Ollama/LM Studio configurations are supported.
- LM Studio endpoints are normalized to the documented `/v1` base path.
- Telemetry is opt-in and delivered only through an explicit sync command.
- License, SBOM, and vulnerability features share local dependency inventory.

### Removed

- The GuardScan-hosted Cloudflare telemetry service at
  `api.guardscancli.com`, its implicit default endpoint, and the legacy
  `GUARDSCAN_API_URL` setting. The service was deleted in November 2026, and
  GuardScan no longer controls the `guardscancli.com` domain, so a future owner
  could receive requests sent there. Users of `1.0.5` and earlier who enabled
  telemetry should upgrade, or set `GUARDSCAN_NO_TELEMETRY=true` until they can
  (1.0.5 has no `config --telemetry` option);
  self-hosted operators must use `GUARDSCAN_TELEMETRY_URL`. Existing queues
  remain local.

### Fixed

- Telemetry clearing and retention leaving events stranded beyond the former directory scan limit.
- Stale lease owners deleting a newer owner’s lease under normal ownership checks.
- Partially committed telemetry or metrics migrations after metadata or identity conflicts.
- Redirect-following provider and telemetry transports.
- Deleted lint-baseline source files bypassing baseline review.
- Yarn installation failing on an unresolvable stale optional tokenizer package.
- Persisted metrics can no longer poison aggregation or crash `metrics show` through malformed optional fields.
- Telemetry status, retention, and synchronization now quarantine invalid or future-dated events before use.
- Legacy metrics and telemetry migrations validate completely before publishing any migrated event.
- Local metrics, telemetry, vulnerability, and CISA state now share bounded reads, atomic private writes, and bounded quarantine retention.
- Concurrent telemetry synchronization and conflicting same-identity metrics writes are serialized or rejected explicitly.
- Partial configuration sections are normalized against defaults, while unknown keys and unsafe values are rejected.
- Clean-checkout lint ratchet packaging.
- Fail-open dependency and security scanners.
- Empty offline SBOMs.
- Incomplete comprehensive JSON reports.
- Invalid SARIF pseudo-fixes.
- Semantic caching continuing under `--no-cache`.
- Expired cache entries remaining on disk.
- Release publishing without every quality gate.
- Windows `npm`/`npx` command resolution and shell-dependent child processes.

The strict ESLint gate remains a per-file non-regression ratchet; this release does not claim that the existing codebase is lint-clean.
1.1.0 was published to npm by hand on 2026-11-08, outside the release train; it has no npm provenance and no release-ledger record.

## [1.0.5] - 2025-12-09

### Added

#### AI Model Selection
- **Model Selection in Configuration**: Added ability to select specific AI models during `guardscan config`:
  - **OpenAI**: Choose from `gpt-5.1`, `gpt-4o`, `gpt-4.1-mini`, `gpt-3.5-turbo`
  - **Claude**: Choose from `claude-opus-4.5`, `claude-sonnet-4.5`, `claude-haiku-4.5`
  - **Gemini**: Choose from `gemini-3-pro`, `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`
- **Model Override**: Added `--model` flag to override AI model for individual commands

#### Enhanced Chat Experience
- **Improved Chat Output Formatting**: Enhanced `guardscan chat` with rich terminal formatting:
  - Colored file paths (cyan) for better visibility
  - Highlighted inline code snippets (yellow)
  - Formatted code blocks with language labels and borders
  - Bold text styling for emphasis
  - Word wrapping for better readability
  - Structured statistics display with clear formatting
- **Chat Export Functionality**: Added `/export` command to save conversations:
  - Exports to markdown format with full conversation history
  - Automatically saves to parent directory with timestamped filename
  - Includes session metadata and relevant files referenced
  - Format: `guardscan-chat-{sessionId}-{timestamp}.md`
- **Interactive Chat Commands**: Enhanced chat interface with commands:
  - `/help` - Display available commands and example questions
  - `/clear` - Clear conversation history
  - `/stats` - Show session statistics (messages, tokens, duration)
  - `/export` - Export conversation to markdown
  - `/exit` or `/quit` - Exit chat session

#### Documentation
- **Comprehensive Chat Guide**: Added detailed `docs/CHAT_GUIDE.md` covering:
  - RAG (Retrieval-Augmented Generation) explanation
  - Interactive commands and usage
  - CLI options and customization
  - Example use cases and best practices
  - Troubleshooting guide
  - Privacy and security information
- **Updated Getting Started Guide**: Enhanced `docs/GETTING_STARTED.md` with interactive chat section
- **Updated Quick Start**: Added chat commands and export functionality to `QUICKSTART.md`
- **Updated README**: Added references to chat features and new documentation

### Changed

#### AI Provider Updates
- **Updated OpenAI Models**: 
  - Added `gpt-5.1`, `gpt-4o`, `gpt-4.1-mini`
  - Removed deprecated models (`gpt-4-turbo-preview`, `gpt-4-vision-preview`, `gpt-4-32k`)
  - Updated default model to `gpt-4o`
  - Updated pricing for current models
- **Updated Claude Models**:
  - Added `claude-opus-4.5`, `claude-sonnet-4.5`, `claude-haiku-4.5`
  - Removed deprecated models (`claude-3-opus`, `claude-3-sonnet`, `claude-3-haiku`, `claude-2.1`)
  - Updated default model to `claude-sonnet-4.5`
  - Updated pricing for current models
- **Updated Gemini Models**:
  - Added `gemini-3-pro`, `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`
  - Removed deprecated models (`gemini-1.5-pro`, `gemini-1.5-flash`, `gemini-pro`)
  - Updated `testConnection()` to try multiple models in priority order
  - Enhanced error handling with specific error messages for API key validation
  - Updated pricing for current models

#### Configuration Improvements
- **Enhanced Config Display**: Improved `guardscan config` output with:
  - Numbered section headings for better organization
  - Detailed descriptions for each configuration option
  - Clear status indicators for enabled/disabled features
  - Better visual hierarchy and readability
- **Better Error Messages**: Enhanced error reporting for AI provider connection issues:
  - Specific error messages for invalid API keys
  - Model availability checking with fallback logic
  - Clear instructions for troubleshooting

#### CI/CD Improvements
- **Simplified NPM Publishing**: Updated GitHub Actions workflow:
  - Publish job now only runs on version tags (not on every main branch push)
  - Removed unnecessary dry-run step
  - Simplified conditional logic for better maintainability
- **Updated Node.js Testing**: Changed test matrix to only test on Node.js 20 (removed Node.js 18)

### Fixed

#### Test Suite
- **Fixed Embedding Search Tests**: Resolved TypeScript errors in `embedding-search.test.ts`:
  - Added missing `loadIndex()` method to `MockEmbeddingStore`
  - Added missing `checkCompatibility()` method to `MockEmbeddingStore`
  - Updated `saveEmbeddings()` signature to match interface
- **Fixed Empty Store Handling**: Improved `embedding-search.ts` to properly handle empty embedding stores:
  - Returns empty results instead of throwing error for empty stores
  - Only throws error when embeddings exist but have incompatible dimensions
  - Better error messages for dimension mismatch scenarios

#### Embedding Provider Factory
- **Fixed TypeScript Compilation**: Resolved type error in `embedding-factory.ts`:
  - Fixed `embeddingFallback` type checking logic
  - Improved fallback selection for Claude provider

#### Chat Engine
- **Fixed Model Parameter Passing**: Ensured model selection is properly passed through the entire call chain:
  - Updated `ChatOptions` to include `model` parameter
  - Modified `callAI()` to pass model to AI provider
  - Updated all command files to pass `config.model` to provider factory
  - Fixed `assistantMsg.metadata.modelUsed` to use actual model from API response

### Technical Improvements

#### Code Quality
- All 327 tests passing across 25 test suites
- Improved type safety with proper TypeScript interfaces
- Enhanced error handling throughout the codebase
- Better separation of concerns in provider implementations

#### Architecture
- Consistent model parameter handling across all AI providers
- Improved factory pattern for provider instantiation
- Better metadata tracking for AI responses
- Enhanced session management for chat feature

## [1.0.4] - 2025-11-26

### Fixed

#### TypeScript Compilation Errors

- **Fixed 65 TypeScript Build Errors**: Resolved all TypeScript compilation errors in `ast-parser.ts`:
  - Added proper type imports (`import type * as ts from "typescript"`) for type annotations without runtime dependency
  - Fixed lazy loading return type handling in `getTypeScript()` function
  - Added explicit type annotations to 20+ arrow function parameters (`.some()`, `.forEach()`, `.map()`, `.find()` callbacks)
  - Fixed `ModifierLike` vs `Modifier` type issues by using `ts.isModifier()` checks to handle both `Modifier` and `Decorator` types
  - Fixed JSDoc type from `ts.JSDocComment` to `ts.JSDoc` to match actual return types
  - All methods now properly call `getTypeScript()` before using TypeScript runtime APIs

#### Docker Testing

- **Alpine Docker Installation**: Fixed Alpine Docker tests by automatically installing build dependencies (python3, make, g++, cairo-dev, pango-dev, libjpeg-turbo-dev, giflib-dev, pixman-dev, freetype-dev, build-base, git) before `npm install`. This resolves native module compilation issues with `canvas` dependency from `chartjs-node-canvas`.
- **Docker Path Handling**: Fixed Docker volume mount path issues in test scripts by ensuring proper absolute path resolution and log output redirection to stderr.

#### CLI Options

- **Unknown Option Error**: Fixed "unknown option '--debug'" error when using `guardscan security --debug`. The command now properly accepts and processes the debug flag.
- **Commit Command Flag Mismatch**: Fixed `--no-body` flag not working in `guardscan commit` command. Commander.js converts `--no-body` to `body: false`, but the handler was checking for `includeBody` property. The command now correctly handles both the `body` property (from `--no-body`) and maintains backward compatibility with `includeBody`.

### Added

#### Comprehensive Testing Infrastructure

- **Test All Commands Script**: Created `cli/scripts/test-all-commands.sh` - comprehensive test script that:
  - Tests all 21 CLI commands with various flag combinations locally (37 tests)
  - Tests commands in Docker (Alpine and Debian environments, 14 tests)
  - Generates JSON test reports (`test-all-commands-results.json`)
  - Supports `--verbose`, `--local-only`, and `--docker-only` flags
  - Validates 51+ test scenarios across all environments
  - Properly handles Alpine build dependencies and path resolution

#### Docker Testing Infrastructure

- **Enhanced Docker Test Scripts**: Improved Docker test infrastructure:
  - Automatic build dependency detection and installation for Alpine
  - Support for both Alpine (`node:lts-alpine`) and Debian (`node:lts`) Linux distributions
  - Proper error handling and binary path resolution
  - Comprehensive test coverage for all major commands

#### Documentation

- **Docker Testing Guide**: Added `cli/scripts/DOCKER_TESTING_GUIDE.md` with:
  - Step-by-step instructions for testing in Alpine and Debian
  - Troubleshooting guide for common Docker issues (path errors, build dependencies)
  - Quick test scripts for manual testing
  - Comparison table (Alpine vs Debian characteristics)
  - Examples for both environments
- **WSL/SSH Testing Documentation**: Added comprehensive testing documentation for:
  - WSL (Windows Subsystem for Linux) environments
  - SSH into Docker containers/VMs (simulated via `docker exec`)
  - Remote server testing scenarios
- Updated `DOCKER_GUIDE.md` to document the new `--debug` flag option alongside the existing `GUARDSCAN_DEBUG` environment variable
- Updated `GETTING_STARTED.md` to mention the `--debug` flag for security scans
- Added troubleshooting section with both environment variable and flag-based debug options
- Added comprehensive "Command Flags and Options" section to `GETTING_STARTED.md` documenting flag naming conventions (kebab-case in CLI, camelCase in code) and negated flag behavior

#### Debug Flag Support

- **Security Command Debug Flag**: Added `--debug` flag to `guardscan security` command for verbose debug logging. This provides an alternative to setting the `GUARDSCAN_DEBUG` environment variable.
  - Usage: `guardscan security --debug`
  - Automatically sets `GUARDSCAN_DEBUG=true` when the flag is used
  - Provides user confirmation when debug mode is enabled

### Technical Details

- **Breaking Changes**: None
- **Migration**: No migration required from v1.0.3
- **Dependencies**: No new dependencies added
- **Build**: All TypeScript compilation errors resolved, `npm run build` and `npm pack` now succeed without errors
- **Test Coverage**: 51+ tests passing (37 local + 14 Docker) across all environments
- **Docker Support**: Full support for Alpine and Debian Linux distributions with automatic build dependency handling

---

## [1.0.0] - 2024-11-17

### Initial Release

GuardScan - 100% Free & Open Source Privacy-First Security Scanning and AI Code Review CLI

#### Features

**Security Scanning (FREE, Offline)**

- Secrets detection with 20+ patterns (API keys, passwords, tokens)
- Dependency vulnerability scanning (npm, pip, Maven, Cargo)
- OWASP Top 10 detection (SQL injection, XSS, CSRF, XXE, etc.)
- Docker security scanning
- Infrastructure as Code security (Terraform, CloudFormation, Kubernetes)
- API security analysis (REST and GraphQL)

**Code Quality & Analysis (FREE, Offline)**

- Code metrics (cyclomatic complexity, Halstead metrics, maintainability index)
- Code smell detection (30+ anti-patterns)
- License compliance checking
- Compliance scanning (GDPR, HIPAA, PCI-DSS)
- Linter integration (ESLint, Pylint, RuboCop)
- LOC counter (20+ languages)

**Testing & Performance (FREE, Offline)**

- Test runner integration (Jest, pytest, JUnit)
- Mutation testing
- Performance testing and benchmarking
- SBOM generation (CycloneDX, SPDX formats)

**AI-Enhanced Features (BYOK - Bring Your Own Key)**

- Code explainer (`guardscan explain`)
- AI code review (`guardscan review`)
- Commit message generator (`guardscan commit`)
- Documentation generator (`guardscan docs`)
- Test generator (`guardscan test-gen`)
- Refactoring suggestions (`guardscan refactor`)
- Threat modeling (`guardscan threat-model`)
- Migration assistant (`guardscan migrate`)
- Interactive RAG-powered chat (`guardscan chat`)

**Supported AI Providers**

- OpenAI (GPT-4, GPT-3.5)
- Anthropic Claude (Claude 3 Opus, Sonnet, Haiku)
- Google Gemini
- Ollama (local/offline models)

#### Technical Details

- Node.js >= 18.0.0 required
- Privacy-first architecture (never uploads source code)
- Works completely offline for static analysis
- MIT License

---

## [1.0.3] - 2025-11-23

### Fixed

#### Version Checking

- **Version Comparison Bug**: Fixed incorrect update notification showing "Current: 1.0.2 → Latest: 1.0.1" when current version was actually newer. Replaced string comparison with proper semantic version comparison using the `semver` library.
- **Version Source**: Changed version check to use npm registry instead of GitHub releases, ensuring we check against what's actually published and available to users via npm.

### Changed

#### Version Management

- **Semantic Versioning**: Now uses the `semver` library for proper version comparison, handling edge cases like pre-release versions, build metadata, and invalid versions.
- **Update Source**: Version checks now query `https://registry.npmjs.org/guardscan/latest` instead of GitHub releases API for more accurate version information.

#### Backend Configuration

- **Production Deployment**: Updated deployment script to use `--env production` flag when deploying to production, ensuring the API always runs in production mode.

### Technical Details

- **Dependencies**: Added `semver@^7.7.3` and `@types/semver@^7.7.1` for proper semantic version comparison
- **Breaking Changes**: None
- **Migration**: No migration required from v1.0.2

---

## [1.0.2] - 2025-11-22

### Fixed

#### Critical Bug Fixes

- **Config Loading**: Fixed `TypeError: Cannot set properties of undefined (setting 'lastUsed')` when loading empty or invalid YAML configuration files. The system now gracefully reinitializes corrupted config files instead of crashing.
- **Provider Factory Errors**: Fixed "Unknown provider: none" errors across all AI-dependent commands. All commands now properly check for `'none'` provider before attempting to create ProviderFactory instances:
  - `guardscan run`
  - `guardscan docs`
  - `guardscan refactor`
  - `guardscan commit`
  - `guardscan chat`
  - `guardscan test-gen`
  - `guardscan explain`
  - `guardscan review`
  - `guardscan threat-model`
  - `guardscan security`
  - `guardscan migrate`
- **Code Explainer**: Fixed "Class not found" errors in code explanation tests. The `CodebaseIndexer` now caches the index in memory for immediate access after building, eliminating race conditions and disk I/O delays.
- **Directory Creation**: Fixed `ENOENT` errors when writing cache/index files. Both `CodebaseIndexer` and `AICache` now ensure directories exist before writing files using `fs.mkdirSync` with recursive option.

#### Test Fixes

- Fixed Singleton pattern detection test in code-explainer
- Fixed OWASP scanner tests for path traversal, command injection, and insecure random detection
- Fixed injection tests for Windows path traversal and numeric validation
- Fixed refactoring suggestions tests for complexity detection and report generation
- Fixed config lifecycle integration tests
- Fixed E2E tests for non-interactive mode handling
- All 300 tests now passing

### Added

#### Documentation

- **Testing Tools Guide**: Added comprehensive `TESTING_TOOLS.md` documentation explaining:
  - When and why to use k6 for performance testing
  - When and why to use Stryker for mutation testing
  - Installation instructions for all platforms (macOS, Windows, Linux)
  - Decision guides and use case matrices
  - FAQ section addressing common questions
- **Docker Documentation**: Added comprehensive Docker guides:
  - `DOCKER_GUIDE.md` - Complete guide for Linux, macOS, and Windows
  - `DOCKER_ALPINE_GUIDE.md` - Alpine Linux-specific quick reference
- **Performance Guide**: Added `PERFORMANCE.md` with performance profiling, optimization tips, and k6 integration details
- **Debugging Guide**: Added `DEBUGGING.md` with debug logging instructions

#### Developer Experience

- **Debug Logging**: Added comprehensive debug logging utilities for both CLI and backend
- **Performance Tracking**: Added performance profiler to track execution times and memory usage
- **Error Handling**: Added centralized error handling with `handleCommandError` function for consistent error reporting
- **Path Helper**: Added `path-helper.ts` for safe home directory resolution, especially for Docker/Alpine environments
- **Global Options**: Added `--no-telemetry` global option to disable telemetry for any command
- **Command Options**:
  - Added `--force` option to `guardscan reset` command
  - Added `--from` and `--to` options to `guardscan migrate` command

#### Infrastructure

- **Non-Interactive Mode**: All commands now gracefully handle non-interactive environments (CI/CD) without requiring TTY
- **Config Management**: Improved config lifecycle with `loadOrInit()` pattern for safer configuration handling
- **Cache Management**: Enhanced cache directory creation with proper error handling and recursive directory creation

### Changed

#### Code Quality

- Standardized error handling across all 21 CLI commands
- Improved TypeScript type safety with better null/undefined checks
- Enhanced AST parser to correctly handle more TypeScript export syntaxes
- Improved JSDoc comment parsing to capture both main descriptions and tags
- Refined OWASP scanner detection patterns for better accuracy

#### Performance

- Index caching in `CodebaseIndexer` for faster searches
- Improved directory creation with try-catch error handling
- Better memory management in cache operations

### Technical Details

- **Node.js**: Requires >= 18.0.0 (unchanged)
- **TypeScript**: Strict mode enabled
- **Test Coverage**: 300 tests, all passing
- **Breaking Changes**: None
- **Migration**: No migration required from v1.0.1

---

## Future Releases

See [GitHub Releases](https://github.com/ntanwir10/GuardScan/releases) for upcoming versions.
