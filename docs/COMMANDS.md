# Command reference

Generated from `guardscan --help` of the built CLI (GuardScan 1.1.x). Run `guardscan <command> --help` for the same text on your machine.

## Global options

```text
Usage: guardscan [options] [command]

GuardScan - Offline security checks for commits and CI: secrets, AI agent
config, dependencies, Dockerfiles and IaC

Options:
  -V, --version               output the version number
  --update                    Update GuardScan (alias for the update command)
  --no-auto-update            Skip automatic updates for this command
  --no-telemetry              Disable telemetry for this command
  --no-cache                  Disable response, semantic, and advisory caches
                              for this command
  --offline                   Block cloud and GuardScan network services for
                              this command
  --no-cloud                  Deprecated alias for --offline
  -h, --help                  display help for command

```

## Exit codes

One table for every command. Values come from the CLI source (`cli/src/commands/scan.ts`, `security.ts`, `vuln.ts`, `run.ts`, `utils/error-handler.ts`).

| Code | Meaning | Where it applies |
|---|---|---|
| `0` | The command completed and, where a policy applies, the policy passed. | All commands |
| `1` | Findings violated the policy (`--fail-on`, `--max-findings`, `--max-vulnerabilities`). Other commands also use `1` for errors such as invalid input or missing configuration. | Policy: `scan`, `security`, `vuln`. Errors: most other commands |
| `2` | A required scanner or coverage step failed, or the command itself failed (for example an invalid option value or report format). CVE coverage that is missing, stale or incomplete also exits `2` unless `--allow-partial` is given. | `scan`, `security`, `vuln`, `run` |

When several results apply in one run, the highest code wins. Use `--ci` to opt in to the CI exit-code policy and see [Offline mode and CI](OFFLINE_AND_CI.md).

## Commands

- [`init`](#guardscan-init)
- [`run`](#guardscan-run)
- [`scan`](#guardscan-scan)
- [`security`](#guardscan-security)
- [`test`](#guardscan-test)
- [`sbom`](#guardscan-sbom)
- [`perf`](#guardscan-perf)
- [`mutation`](#guardscan-mutation)
- [`rules`](#guardscan-rules)
- [`config`](#guardscan-config)
- [`status`](#guardscan-status)
- [`reset`](#guardscan-reset)
- [`commit`](#guardscan-commit)
- [`explain`](#guardscan-explain)
- [`test-gen`](#guardscan-test-gen)
- [`docs`](#guardscan-docs)
- [`chat`](#guardscan-chat)
- [`refactor`](#guardscan-refactor)
- [`threat-model`](#guardscan-threat-model)
- [`migrate`](#guardscan-migrate)
- [`review`](#guardscan-review)
- [`models`](#guardscan-models)
- [`routing`](#guardscan-routing)
- [`budget`](#guardscan-budget)
- [`metrics`](#guardscan-metrics)
- [`cache`](#guardscan-cache)
- [`telemetry`](#guardscan-telemetry)
- [`capabilities`](#guardscan-capabilities)
- [`vuln`](#guardscan-vuln)
- [`update`](#guardscan-update)
- [`uninstall`](#guardscan-uninstall)
- [`hook`](#guardscan-hook)
- [`mcp`](#guardscan-mcp)

### `guardscan update`

`guardscan --update` is an alias. Updates use the detected installation's package manager and respect offline mode.

```text
Usage: guardscan update [options]

Options:
  --check               List installations and check the latest stable version
  --auto <mode>         Configure automatic updates: on, off, status (default: off)
  --manager <manager>   Select npm, pnpm, yarn, bun, brew, scoop, or pipx
  --dry-run             Preview the installation and update command
  -h, --help            Display help
```

Use `--auto` separately from the other update options. Automatic updates require a successful interactive command, one recognized installation, and online mode. Use the global `--no-auto-update` to suppress them for one command. See [installation behavior and limits](INSTALL.md#update-and-uninstall-from-guardscan).

### `guardscan uninstall`

```text
Usage: guardscan uninstall [options]

Options:
  --manager <manager>   Select the package manager when multiple copies exist
  --dry-run             Preview the installation and uninstall command
  -y, --yes             Confirm removal of the selected installation
  -h, --help            Display help
```

Local configuration and reports are kept. Multiple installations require explicit selection; unmanaged copies and locked Windows native installations display manual instructions.

### `guardscan init`

```text
Usage: guardscan init [options]

Initialize GuardScan local configuration

Options:
  -h, --help  display help for command
```

### `guardscan run`

```text
Usage: guardscan run [options]

Run local code review with optional AI enhancement from your configured
provider

Options:
  -f, --files <patterns...>  Specific files or patterns to review
  --with-ai                  Use AI enhancement when a provider is configured
                             (default: true)
  --offline                  Block cloud providers for this run
  --no-cloud                 Deprecated alias for --offline
  --cve                      Opt in to exact-version dependency vulnerability
                             scanning
  --allow-partial            Allow incomplete scanner or CVE coverage
  -h, --help                 display help for command
```

### `guardscan scan`

```text
Usage: guardscan scan [options]

Comprehensive scan - runs security and quality checks in parallel

Options:
  --skip-tests               Skip test execution
  --skip-perf                Skip performance testing
  --skip-mutation            Skip mutation testing
  --skip-ai                  Skip AI code review
  --api                      Also run the broad API heuristics
  --compliance               Also run the GDPR, HIPAA, PCI-DSS and SOC 2
                             pattern hints
  --new-since <ref>          Apply the exit-code policy only to findings added
                             since a Git ref
  --full-test-severity       Keep full severity for heuristic findings in test
                             and example files
  --rules                    Scan repository rules from .guardscan/rules
  --no-rules                 Disable configured custom rules
  --require-rules            Run custom rules and fail on incomplete rule coverage
  --run-project-code         Run repository tests and linters (disabled by
                             default)
  --isolate-project-network  Run project code in an OS network sandbox (fails
                             if unavailable)
  --coverage                 Include code coverage analysis
  --licenses                 Include license compliance scanning
  --cve                      Include exact-version dependency vulnerability
                             scanning
  --no-cve                   Skip dependency vulnerability scanning
  --scope <scope>            Dependency scope for CVE scanning (all or runtime)
  --allow-partial            Allow incomplete scanner coverage without an
                             operational failure
  --concurrency <number>     Maximum number of scanners to run concurrently
                             (default: "4")
  --ci                       Enable CI-friendly output and exit-code policy
  --offline                  Skip network-backed checks for this run
  --no-cloud                 Deprecated alias for --offline
  --no-cache                 Disable response, semantic, and vulnerability
                             snapshot caches
  --format <format>          Report format (markdown, html, json, sarif)
  -o, --output <path>        Output file path
  --fail-on <severity>       Fail when findings meet severity (critical, high,
                             medium, low, info)
  --baseline-ref <ref>       Compare committed secrets and dependencies at a trusted Git ref
  --baseline-file <path>     Compare working-tree secrets with a trusted saved baseline
  --write-baseline <path>    Capture a redacted working-tree secrets baseline
  --suppressions             Apply reviewed working-tree suppressions in local scans
  --suppressions-ref <ref>   Read reviewed suppressions from a trusted Git ref
  --license-policy           Apply the working-tree license allow and deny lists in local scans
  --license-policy-ref <ref> Read the license allow and deny lists from a trusted Git ref
  --max-findings <number>    Fail when finding count exceeds this number
  --no-dependency-insights   Skip dependency hygiene and install-script checks
  -h, --help                 display help for command
```

`scan` also runs the optional `dependency-insights` scanner. It reads files only and runs no package manager:

- Category `Dependency hygiene`. A package that is imported but not declared (`guardscan.dependency-hygiene.missing`) is low. A package that is declared but not used (`guardscan.dependency-hygiene.unused`) is info. These are heuristic findings: they are always reported, but they fail the severity threshold only when `--fail-on` is set at or below their level. `--max-findings` applies independently: it counts every finding, hygiene findings included, whatever `--fail-on` is. Results it cannot determine are grouped into one info finding per manifest (`guardscan.dependency-hygiene.uncertain`), with the reasons in `metadata.items`.
- Category `Dependency install script`. Each package that runs an install script according to `package-lock.json` v2/v3 `hasInstallScript`, or that pnpm marks with `requiresBuild` as needing a build, is low (`guardscan.dependency.install-script`); the finding says which. Only the lockfile npm reads counts as checked (`npm-shrinkwrap.json` wins over `package-lock.json`). A lockfile that cannot answer the question (`yarn.lock`, npm lockfile v1, or pnpm lockfile v9+ with no `requiresBuild` entries) gets one info finding (`guardscan.dependency.install-script-undetermined`).

The scanner is `required: false`, so its own errors never fail a scan. Its findings still count toward `--fail-on` and `--max-findings`: `--fail-on low` fails on a missing dependency or an install script, and `--fail-on info` also fails on an unused dependency or an uncertain result. With the default policy or `--fail-on medium` or higher, these heuristic findings never fail the severity threshold; `--max-findings` still counts them on its own. Use `--no-dependency-insights` to turn the scanner off.

JSON reports always include `sbom.services`, the services and SDKs found in direct dependencies. They include `sbom.dependencyInsights`, the scanner's coverage, only when dependency insights ran; it is omitted with `--no-dependency-insights`. Markdown reports show both in the summary. See [Dependency insights](VULNERABILITY_SCANNING.md#dependency-insights).

`--baseline-ref` also reviews dependency changes. GuardScan builds the package inventory from the dependency files committed at the ref (read through Git, never executed) and compares it with the working tree. The scan result gains an optional `dependencyChanges` section (JSON) and a "Dependency changes" table (Markdown) listing packages added, removed, upgraded, downgraded, or changed (a version that cannot be ordered, such as a non-semver pre-release), with the ecosystem, versions, direct or transitive, and scope. Version changes never fail a scan. A package whose active lockfile newly records an install script (`package-lock.json` v2/v3 `hasInstallScript` or pnpm `requiresBuild`) is also reported as a low finding, `guardscan.dependency.install-script-added`, worded as review evidence, not a verdict; it reaches SARIF like any finding. No claim is made when either lockfile cannot record scripts (`yarn.lock`, `bun.lock`, npm lockfile v1). If either inventory has errors (a lockless manifest, an unsupported format), `status` is `incomplete`, the reasons are listed, and the advisory `dependency-changes` scanner reports `DEPENDENCY_CHANGES_INCOMPLETE` without changing the exit code; an empty list is then not proof of no changes. Only a lockfile-backed inventory is compared fully; the comparison needs no full history and works with `--offline`.

Choose one baseline option per scan. Use static analysis and keep baseline files outside the checkout. An incomplete baseline operation exits `2`, including with `--allow-partial`. Comparison labels are report-only. [Secrets baseline comparison](OFFLINE_AND_CI.md#secrets-baseline-comparison)

`scan`, `security`, and `vuln` can apply reviewed suppressions. Use `--suppressions` locally or `--suppressions-ref <ref>` with a trusted Git commit. The reports retain suppressed findings, and the severity and count gates evaluate active findings. [Reviewed suppressions](OFFLINE_AND_CI.md#reviewed-suppressions)

`scan` and `security` can enforce license allow and deny lists with `--licenses`. Use `--license-policy` locally or `--license-policy-ref <ref>` with a trusted Git commit; CI needs the ref. A denied license is high severity and a license off the allow list is medium. [License policy](OFFLINE_AND_CI.md#license-policy)

### `guardscan security`

```text
Usage: guardscan security [options]

Run local heuristic security checks

Options:
  -f, --files <patterns...>  Specific files or patterns to scan
  --staged                   Scan only content staged for the next commit, for
                             secrets, agent config, malware, lint, and code
                             patterns
  --suppressions             Apply reviewed working-tree suppressions in local scans
  --suppressions-ref <ref>   Read reviewed suppressions from a trusted Git ref
  --license-policy           Apply the working-tree license allow and deny lists in local scans
  --license-policy-ref <ref> Read the license allow and deny lists from a trusted Git ref
  --api                      Also run the broad API heuristics
  --compliance               Also run the GDPR, HIPAA, PCI-DSS and SOC 2
                             pattern hints
  --new-since <ref>          Apply the exit-code policy only to findings added
                             since a Git ref
  --full-test-severity       Keep full severity for heuristic findings in test
                             and example files
  --rules                    Scan repository rules from .guardscan/rules
  --no-rules                 Disable configured custom rules
  --require-rules            Run custom rules and fail on incomplete rule coverage
  --licenses                 Include license compliance scanning
  --cve                      Include exact-version dependency vulnerability
                             scanning
  --no-cve                   Skip dependency vulnerability scanning
  --scope <scope>            Dependency scope for CVE scanning (all or runtime)
  --allow-partial            Allow incomplete scanner coverage without an
                             operational failure
  --concurrency <number>     Maximum number of scanners to run concurrently
                             (default: "4")
  --ai-fix                   Generate AI-powered fix suggestions
  --interactive              Interactively review and apply fixes
  --debug                    Enable verbose debug logging
  --ci                       Enable CI-friendly output and exit-code policy
  --offline                  Skip network-backed checks for this run
  --no-cloud                 Deprecated alias for --offline
  --no-cache                 Disable response, semantic, and vulnerability
                             snapshot caches
  --format <format>          Report format (markdown, html, json, sarif)
  -o, --output <path>        Output file path
  --fail-on <severity>       Fail when findings meet severity (critical, high,
                             medium, low, info)
  --max-findings <number>    Fail when finding count exceeds this number
  -h, --help                 display help for command
```

Three defaults keep full scans (`security` and `scan`) readable:

- **The API and compliance checks are opt-in.** They are broad heuristics, so they run only with `--api` and `--compliance`, or with `optionalChecks.api: true` and `optionalChecks.compliance: true` in the GuardScan config. The summary names the ones that did not run. `guardscan run` follows the config.
- **Heuristic findings in test and example files are at most `low`.** This covers code patterns, OWASP, API, compliance, Dockerfile and IaC findings, and the generic-key and entropy guesses of the secrets check. Recognised credential formats, malware markers, agent-config rules, vulnerable dependencies and custom rules keep their severity everywhere. A lowered finding keeps its first severity in `metadata.originalSeverity`. Test and example files are those in directories such as `test`, `__tests__`, `spec`, `e2e`, `fixtures`, `examples` and `samples`, and files named like `a.test.ts`, `a_test.go` or `test_a.py`. Use `--full-test-severity` to turn this off. It does not apply to `--staged`.
- **`--new-since <ref>` gates only what a change adds.** [New findings only](OFFLINE_AND_CI.md#new-findings-only)

The security checks in `security` and `scan`, and the dependency inventory that `sbom` also uses, skip two kinds of subdirectory below the directory being scanned (`scan`'s smell and metric checks skip neither):

- **Nested Git repositories.** A directory holding a `.git` directory (a nested clone) or a `.git` file (a worktree or an initialized submodule). Its files belong to another repository, so run GuardScan inside it to scan it.
- **Ignored directories.** A directory that `.gitignore` excludes, such as generated output or a tool's cache. Outside a Git repository, `.gitignore` is applied as written. If Git cannot list the tracked files, ignored directories are scanned.

Either kind is still scanned when the scanned repository's Git index holds a file inside it, so committed files stay in scope even when `.gitignore` now covers them. There are exceptions:

- The compliance check and dependency insights skip both kinds whether or not Git tracks files there.
- The code-pattern checks of `security` skip every path `.gitignore` covers, tracked or not.

Files that `.gitignore` excludes one by one are still read, so the secrets check still finds a local `.env` or `config.local.yaml`. A secret inside an ignored directory is not found: for example, `vercel env pull` writes `.vercel/.env.development.local`, which is skipped when `.vercel/` is ignored. Only `.gitignore` files at or below the scanned directory count; `.git/info/exclude` and global excludes do not. The directory being scanned is never skipped, even when it is itself a worktree or ignored by a parent repository.

`--staged` scans only what the next commit would contain. It reads each staged blob from the Git index by object ID and never reads the working tree, so a partially staged file is judged by its staged version. It also runs the agent-config, instruction-file, and malware hygiene checks on each staged blob (the payment checks need the whole dependency inventory and stay off). Git history is not scanned. Results report the scope as "staged changes (secrets, agent config, malware, lint, code patterns)".

- Secrets are checked in the whole staged blob.
- Lint and code-pattern rules check only the lines the commit adds: every line of a new file, and the added lines of a modified file. An issue already in a touched file is not reported. When Git shows no text diff for a modified file (it was binary before, or `.gitattributes` sets `-diff`), every line is checked.
- Symlinks, submodules, binary blobs (a NUL byte in the first 8000 bytes), and blobs larger than 2 MiB are not scanned, for secrets or line checks. Each one is listed as excluded in the console summary, the Markdown summary, and the `secrets` scanner's `metadata.excluded` in JSON. Exclusions do not fail the run.
- An index with unmerged paths, a directory outside a Git work tree, or a Git failure exits `2`.
- `--staged` cannot be combined with `--files`, `--licenses`, `--cve`, `--ai-fix`, `--interactive`, `--rules`, `--require-rules`, `--api`, `--compliance`, or `--new-since`.

When findings meet the `--fail-on` threshold, with or without `--staged`, the summary lists up to 10 of their locations as `severity  file:line  finding`, most severe first. The report has the rest. The list never includes matched values, and control characters in file names are escaped.

License checks (`--licenses` on `scan` and `security`, and `sbom`) judge dependencies against the project's own license: the `projectLicense` setting in the configuration file if set, else the license declared in `package.json`, `pyproject.toml`, `Cargo.toml`, `composer.json`, `pom.xml` (`<licenses>`), or a `*.gemspec`. A GPL-family project is also checked against GPL and AGPL dependencies by version (a GPL-2.0-only dependency in a GPL-3.0 project is an incompatibility; `-or-later` forms are honored). With none declared, GuardScan warns and assumes `proprietary`. When license scanning runs, the license it used is recorded in the `licenses` scanner metadata of the scan results.

Line checks run in the same `secrets` scanner task and are told apart by rule ID. Rules are chosen by file extension: JS/TS (`.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`), Python (`.py`), Ruby (`.rb`), PHP (`.php`), Go (`.go`), and Java (`.java`). The first two rules apply to every text file.

| Rule ID | Severity | Files | Flags an added line with |
| --- | --- | --- | --- |
| `guardscan.lint.merge-conflict-marker` | high | All text | `<<<<<<< ` or `>>>>>>> ` at line start, or a line of exactly `=======` when the file's added lines also hold one of the other two markers |
| `guardscan.lint.trailing-whitespace` | info | All text | Spaces or tabs at the end of the line; a CRLF line ending alone is not flagged |
| `guardscan.lint.todo-comment` | info | Code | `TODO`, `FIXME`, or `XXX` after a comment opener (`//`, `/*`, `*`, or `#` in Python, Ruby, and PHP) |
| `guardscan.lint.debug-statement` | low | Code | JS/TS `debugger;`, `console.log`, `console.debug`, `console.trace`; Python `breakpoint()`, `pdb.set_trace()`, `ipdb.set_trace()`, `import pdb`; Ruby `binding.pry`, `byebug`; PHP `var_dump(`, `dd(`, `dump(`; Go `spew.Dump(`; Java `System.out.println(`, `printStackTrace()` |
| `guardscan.pattern.dynamic-code-execution` | medium | Code | JS/TS `eval(`, `new Function(`; Python `eval(`, `exec(`; PHP `eval(`; Ruby `eval` |
| `guardscan.pattern.unsafe-yaml-load` | medium | Python | `yaml.load(` or `yaml.load_all(` without `SafeLoader` on the same line |
| `guardscan.pattern.unsafe-deserialization` | medium | Python | `pickle.loads(` or `pickle.load(` |
| `guardscan.pattern.sql-string-building` | medium | Code | A string literal that opens an upper-case `SELECT ... FROM`, `INSERT INTO`, `UPDATE ... SET`, or `DELETE FROM`, joined with `+` (PHP: `. $var`) or interpolated: a JS/TS template `${`, a Python f-string, `%`, or `.format(`, Ruby `#{`, or a PHP `"$var"` |
| `guardscan.pattern.shell-command-injection` | medium | Python, JS/TS | `subprocess.*(..., shell=True)` on one line; `exec(` or `execSync(` (bare, or on `child_process`) with a template or concatenated string |

- Rules other than `todo-comment` skip a line that is a full-line comment.
- Code rules skip lines longer than 4096 characters, which are usually minified or generated.
- Findings never quote the flagged line, so a secret on it stays out of reports.

`guardscan security --staged --ci` exits `1` for high or critical findings, because `--ci` defaults `--fail-on` to `high`. So by default merge-conflict markers and high or critical findings block, such as most secrets and an agent config that pipes a download to a shell. Code patterns, debug statements, TODO comments, trailing whitespace, medium secrets such as JWTs, and most agent-config rules are reported without blocking. Pass `--fail-on medium` to also block code patterns, medium secrets and medium agent-config rules; for the pre-commit hook, install it with `guardscan hook install --fail-on medium`. Like any `--ci` run, it writes `guardscan-security.json` to the current directory unless you pass `--output`. The hook that `guardscan hook install` adds writes its report to `guardscan-pre-commit.json` in the Git directory instead, so the report can never be committed.

#### Hygiene checks in `scan` and `security`

Working-tree runs of `scan` and `security` (not `--staged`) include a built-in `hygiene` scanner. It walks the repository once, with the same exclusions, symlink handling, and 2 MiB per-file cap as the `secrets` scanner, and needs no custom rules. These are hygiene checks that point a reviewer at risky patterns. They do not detect every malicious file, and they do not protect against prompt injection. Findings never quote the matched text.

Under `--ci` the default threshold is `high`; without `--ci`, no severity blocks unless you pass `--fail-on`. Only three rules are `high`, because their match is high confidence; every other rule is `medium` or lower and is reported without blocking.

| Family | Rule IDs (severity) | Applies to |
| --- | --- | --- |
| Malware and obfuscation | `guardscan.malware.decoded-payload-eval` (**high**), `guardscan.malware.reverse-shell` (**high**), `guardscan.malware.cryptominer-marker` (medium), `guardscan.malware.download-execute` (medium), `guardscan.malware.install-script-download` (medium), `guardscan.malware.env-dump-to-network` (medium), `guardscan.malware.bidi-control-in-source` (medium), `guardscan.malware.quarantine-flag-removal` (low), `guardscan.obfuscation.charcode-sequence` (low), `guardscan.obfuscation.hex-escape-run` (low), `guardscan.exfil.credential-file-with-network` (low) | Source, scripts, Dockerfiles, and config files; `package.json` install scripts |
| Payments | `guardscan.payments.webhook-without-signature-check`, `guardscan.payments.missing-idempotency-key`, `guardscan.payments.unvalidated-refund-amount`, `guardscan.payments.card-number-in-log-or-storage`, `guardscan.payments.cvv-in-log-or-storage`, `guardscan.payments.card-number-in-client-state` (all medium) | Source files outside test directories, and only when a payment SDK (Stripe, Braintree, PayPal, or Adyen) is a declared dependency in the package inventory |
| Agent configuration | `guardscan.agent-config.download-pipe-shell` (**high**), `guardscan.agent-config.inline-secret`, `guardscan.agent-config.insecure-remote-http`, `guardscan.agent-config.shell-command`, `guardscan.agent-config.wildcard-permission` (all medium) | `.mcp.json`, `mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json` (JSON with comments), `claude_desktop_config.json`, `mcp_config.json`, `mcp-config.json`, Claude and Gemini `settings.json` and `settings.local.json` |
| Agent instructions | `guardscan.agent-instructions.hidden-unicode`, `.send-data-external`, `.download-execute`, `.bypass-approvals`, `.unattended-destructive`, `.hidden-comment-directive`, `.untrusted-install` (medium), `.override-phrase` (low) | `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `GEMINI.md`, `SKILL.md`, `.cursorrules`, `.windsurfrules`, `copilot-instructions.md`, `.cursor/rules/*.mdc`, `.claude/{agents,commands,rules,skills}/**/*.md`, `.github/instructions/**/*.instructions.md` |
| Gap fillers | `guardscan.xss.dangerously-set-inner-html`, `guardscan.auth.jwt-none-algorithm`, `guardscan.auth.jwt-hardcoded-secret`, `guardscan.crypto.hardcoded-key-or-iv` (medium) | JS/TS and other source files, including `.jsx` and `.tsx` |

Notes:

- Agent checks report literal secret options, remote plain HTTP, shell launchers, blanket tool grants, and risky instruction text. The high-severity download rule requires a pipe into a shell in a supported POSIX shell's inline command. Unreadable or malformed agent configs mark hygiene coverage partial.
- `--staged` runs the agent-config, instruction-file, and malware checks on the staged blob content only; the payment checks stay off.
- Every pattern is linear time: it finds a literal marker, then checks a bounded window around it. Each rule reports at most 25 hits per file.
- Files over 2 MiB and files containing a NUL byte are skipped. A symlink is skipped and marks the scanner's coverage partial, as for the other scanners.
- A repository that names a payment SDK only in a manifest that GuardScan cannot parse gets no payment findings.

### `guardscan hook`

```text
Usage: guardscan hook [options] [command]

Install, remove, or check the GuardScan Git pre-commit hook

Options:
  -h, --help      display help for command

Commands:
  install [options]  Scan staged changes for secrets, agent config, malware,
                     lint, and code patterns before each commit
  uninstall          Remove only GuardScan's block from the pre-commit hook
  status             Show the pre-commit hook path, whether GuardScan is
                     installed, and its threshold
  help [command]     display help for command
```

```text
Usage: guardscan hook install [options]

Scan staged changes for secrets, agent config, malware, lint, and code patterns
before each commit

Options:
  --fail-on <severity>  Block commits on findings at or above this severity
                        (default: high); reinstalling without it restores high
                        (choices: "critical", "high", "medium", "low", "info")
  -h, --help            display help for command
```

`guardscan hook install` adds this block to `<hooks>/pre-commit`, where `<hooks>` is `git rev-parse --git-path hooks`. That path honors `core.hooksPath` and linked worktrees.

```sh
# >>> guardscan >>>
guardscan security --staged --ci --output "$(git rev-parse --git-dir)/guardscan-pre-commit.json"
guardscan_status=$?
if [ "$guardscan_status" -ne 0 ]; then [ "$guardscan_status" -le 2 ] || guardscan_status=2; exit "$guardscan_status"; fi
# <<< guardscan <<<
```

`guardscan hook install --fail-on <severity>` writes the threshold into the scan line, for example `guardscan security --staged --ci --fail-on medium --output ...`. Only `critical`, `high`, `medium`, `low`, and `info` are accepted. Without `--fail-on`, the block above is written and `--ci` blocks at `high`, so running `guardscan hook install` again without the flag resets a chosen threshold.

The block fails closed: any status above `2`, including `127` when `guardscan` is not on `PATH`, becomes `2`. On success it falls through, so the rest of an existing hook still runs.

- `install` creates `#!/bin/sh` plus the block, executable, when no hook exists. In an existing `sh`, `bash`, `zsh`, or `dash` hook, or one with no shebang, it inserts the block right after the shebang line. Running it again replaces the block in place.
- `install` refuses, and prints the block for you to add by hand, when the hook is not a shell script, when the hook is a symlink, or when the hooks path is inside `.husky`. Husky regenerates its hooks, so add the line to `.husky/pre-commit` yourself.
- `uninstall` removes only GuardScan's block. It deletes the hook if nothing but a shebang and whitespace remains, and leaves all other content byte for byte.
- `status` prints the hook path, whether the block is installed, and, when it is, the threshold (`Fail on: medium`, or `Fail on: high (default)`).

None of these commands runs the hook or changes repository state through Git.

### `guardscan mcp`

```text
Usage: guardscan mcp

Serve read-only offline scan, security, and rule tools over MCP (stdio)
```

Runs a [Model Context Protocol](https://modelcontextprotocol.io) server on stdin and stdout, for an MCP client such as an editor or coding agent. It serves the 2026-07-28 revision and, for older clients, 2025-11-25. Logs go to stderr only.

```json
{ "mcpServers": { "guardscan": { "command": "guardscan", "args": ["mcp"] } } }
```

Run the client from the repository root: the working directory is the working tree the tools scan.

| Tool | What it does |
|---|---|
| `explain_rule` | Describes one rule by `id`. |
| `list_rules` | Lists the built-in and `.guardscan/rules` custom rules, sorted by id. |
| `scan` | The offline `guardscan scan` report (JSON). Optional `minSeverity`. |
| `security` | The offline `guardscan security` report (JSON). Optional `files` and `minSeverity`. |

- Every tool is read-only. `scan` and `security` run as `--offline` child processes: no network, no CVE lookup, no AI, no telemetry, and no project code. There are no network tools.
- `files` accepts relative paths and globs only. Absolute paths, `..` segments, and values starting with `-` are rejected, and the scanners' existing symlink rules still apply.
- Invalid input returns a tool error (`isError`), not a protocol error.
- Reports use GuardScan's existing redaction, so they never contain raw secret values. Each report returns at most 200 findings; `findingsMatching` gives the full count.
- The server SDK loads only for this command.

### `guardscan test`

```text
Usage: guardscan test [options]

Run tests and code quality analysis

Options:
  --coverage  Include code coverage analysis
  --metrics   Analyze code metrics only
  --smells    Detect code smells only
  --lint      Run linters only
  --all       Run all quality checks
  -h, --help  display help for command
```

`--smells` and `--metrics` (also run by `scan` and `run`) analyze `.js`, `.ts`, `.py`, `.go`, `.java`, `.rb`, `.php`, `.c`, `.cpp` and `.cs` files up to 5 MiB, skipping symlinks.

`--metrics` also skips test files named `*.test.js` and `*.spec.ts`; `--smells` still analyzes them, so a repository holding only such files can report smells but no metrics.

- JavaScript and TypeScript are parsed with the TypeScript compiler (syntax only, no type checking). Unused locals, empty catch blocks, unreachable code, parameter and return counts, and cyclomatic and cognitive complexity come from the syntax tree.
- Other languages are first passed through a small linear-time lexer that blanks comments and string literals, so code-like text inside either no longer produces findings. Commented-out code is detected from comment text only.
- A catch block that contains only a comment is treated as intentional and is not reported.
- Cyclomatic complexity is a per-file total: 1 plus every decision point. Thresholds, severities, and output field names are unchanged.

### `guardscan sbom`

```text
Usage: guardscan sbom [options]

Generate Software Bill of Materials (SBOM)

Options:
  -o, --output <path>    Output file path
  -f, --format <format>  SBOM format (spdx or cyclonedx) (default: "spdx")
  --offline              Skip network-backed checks for this command
  --services             List detected services and SDKs instead of writing an
                         SBOM
  -h, --help             display help for command
```

`guardscan sbom --services` lists the payment, cloud, AI, auth, messaging, observability and data-store SDKs in the project's direct dependencies, with package, exact version, manifest and scope. With `--output`, it writes `{"services": [...]}` as JSON instead of an SBOM.

### `guardscan perf`

```text
Usage: guardscan perf [options]

Run performance testing

Options:
  --load                 Run load test (default)
  --stress               Run stress test (increasing load)
  --web <url>            Run Lighthouse audit on URL
  --baseline             Save results as baseline
  --compare              Compare with baseline
  --duration <duration>  Test duration (e.g., 30s, 1m) (default: "30s")
  --vus <number>         Virtual users (default: "10")
  --url <url>            Target URL for load/stress test
  -h, --help             display help for command
```

### `guardscan mutation`

```text
Usage: guardscan mutation [options]

Run mutation testing to assess test quality

Options:
  --framework <framework>      Mutation framework (stryker, mutmut, pitest,
                               auto) (default: "auto")
  --threshold <number>         Minimum mutation score (0-100) (default: "80")
  --files <files>              Comma-separated list of files to mutate
  --test-command <command>     Custom mutmut test command
  --allow-unsafe-test-command  Allow mutmut to run a custom test command string
                               from --test-command
  --timeout <ms>               Timeout per test in milliseconds (default:
                               "5000")
  -h, --help                   display help for command
```

### `guardscan rules`

```text
Usage: guardscan rules [options]

Run custom rule engine with YAML-based rules

Options:
  --list                List all available rules
  --run                 Run rules (default) (default: true)
  --fix                 Apply supported regex rule fixes
  --rule-ids <ids>      Comma-separated list of rule IDs to run
  --files <files>       Comma-separated list of files to scan
  --custom-rules <dir>  Directory containing custom YAML rules
  --export <rule:path>  Export a rule to file (format: ruleId:outputPath)
  -h, --help            display help for command
```

Run `guardscan scan --rules` or `guardscan security --rules` to include YAML
rules from `.guardscan/rules`. Findings from enabled rules count toward
`--fail-on` and `--max-findings`. Set `customRules.enabled: true` in your
GuardScan config to enable the scanner by default. Use `--no-rules` to override
that setting for one run. Staged scans accept only index-based checks.

Incomplete rule coverage exits 2 by default. `--allow-partial` allows optional
rule failures. Use `--require-rules` or `customRules.required: true` to require
rule coverage even with `--allow-partial`. Regex and Semgrep inputs have a
2 MiB limit per source file. The rule scanner runs locally and reads source
without applying fixes. `guardscan rules --fix` applies supported whole-line
regex fixes. Review and apply Semgrep suggestions manually.

Use `guardscan rules test <dir>` to check custom rules against source fixtures.
Place consecutive comments containing `guardscan: expect <rule-id>` or
`guardscan: ok <rule-id>` directly above the line you want to check. The runner
reports missed and unexpected findings by file and line. It exits 1 for mismatched
expectations and 2 for incomplete coverage or invalid fixtures. Pass
`--custom-rules <dir>` to use a different rule directory.

### `guardscan config`

```text
Usage: guardscan config [options]

Configure AI provider, privacy controls, and local settings

Options:
  -p, --provider <provider>  Set AI provider (openai, claude, gemini, ollama,
                             lmstudio, openrouter, none)
  -k, --key <key>            Set API key
  --telemetry <enabled>      Enable or disable telemetry (true or false)
  --offline <enabled>        Enable or disable offline mode (true or false)
  --show                     Show current configuration
  -h, --help                 display help for command
```

### `guardscan status`

```text
Usage: guardscan status [options]

Show provider, repository, and local configuration status

Options:
  --check-network  Check internet connectivity
  -h, --help       display help for command
```

### `guardscan reset`

```text
Usage: guardscan reset [options]

Clear local context and cache

Options:
  --all       Reset all local configuration and state
  --force     Skip confirmation prompts
  -h, --help  display help for command
```

### `guardscan commit`

```text
Usage: guardscan commit [options]

Generate AI-powered commit messages

Options:
  --ai             Use AI to generate commit message (default: true)
  --auto           Automatically commit with generated message
  --scope <scope>  Specify commit scope
  --type <type>    Specify commit type (feat, fix, docs, etc.)
  --no-body        Skip commit body (subject only)
  -h, --help       display help for command
```

### `guardscan explain`

```text
Usage: guardscan explain [options] <target>

Explain code using AI (function, class, file, or theme)

Options:
  -l, --level <level>  Explanation level: brief, detailed, comprehensive
                       (default: "detailed")
  -t, --type <type>    Target type: function, class, file, module (default:
                       "function")
  -o, --output <path>  Save explanation to file
  -h, --help           display help for command
```

### `guardscan test-gen`

```text
Usage: guardscan test-gen [options]

Generate tests using AI

Options:
  --function <name>        Generate tests for a specific function
  --class <name>           Generate tests for a specific class
  --file <path>            Generate tests for all exports in a file
  --framework <framework>  Test framework (jest, vitest, mocha, pytest, auto)
                           (default: "auto")
  -o, --output <path>      Custom output path for test file
  --coverage               Show coverage estimation
  -h, --help               display help for command
```

### `guardscan docs`

```text
Usage: guardscan docs [options]

Generate documentation using AI

Options:
  -t, --type <type>      Documentation type: readme, api, architecture,
                         contributing (default: "readme")
  -o, --output <path>    Custom output path
  --diagrams             Include architecture diagrams (Mermaid) (default:
                         true)
  --examples             Include code examples (default: true)
  --audience <audience>  Target audience: developer, user, contributor
                         (default: "user")
  -h, --help             display help for command
```

### `guardscan chat`

```text
Usage: guardscan chat [options]

Interactive AI chat about your codebase

Options:
  -m, --model <model>              Override AI model
  -t, --temperature <temp>         Temperature 0-1 (default: "0.7")
  --rebuild                        Rebuild embeddings index
  --embedding-provider <provider>  Embedding provider: openai, gemini, ollama,
                                   claude, or lmstudio (auto-selected when
                                   omitted)
  --session <path>                 Load existing session from file
  --export <path>                  Export conversation to file
  -h, --help                       display help for command
```

### `guardscan refactor`

```text
Usage: guardscan refactor [options]

AI-powered refactoring suggestions

Options:
  -f, --file <path>    Specific file to analyze
  --function <name>    Analyze specific function
  --class <name>       Analyze specific class
  --smell <type>       Target specific code smell type
  --pattern <pattern>  Suggest specific design pattern
  --analyze            Analyze code smells only
  --apply              Generate refactored code
  -i, --interactive    Interactive refactoring mode
  --report             Generate full refactoring report
  -o, --output <path>  Save report to file
  -h, --help           display help for command
```

### `guardscan threat-model`

```text
Usage: guardscan threat-model [options]

AI-powered threat modeling with STRIDE analysis

Options:
  -f, --file <path>          Specific file to analyze
  -c, --category <category>  Focus on specific STRIDE category (spoofing,
                             tampering, repudiation, information-disclosure,
                             denial-of-service, elevation-of-privilege)
  --flows                    Include data flow mapping (default: true)
  --diagram                  Generate threat model diagram
  --focus <area>             Focus area: authentication, data-protection,
                             api-security, or all
  -s, --severity <level>     Minimum severity level: low, medium, high,
                             critical
  --report                   Generate full threat model report
  -o, --output <path>        Save report to file
  -h, --help                 display help for command
```

### `guardscan migrate`

```text
Usage: guardscan migrate [options]

AI-powered code migration assistant

Options:
  -t, --type <type>    Migration type: framework, language, modernization,
                       dependency
  --target <target>    Migration target (e.g., react-class-to-hooks,
                       typescript, es5-to-es6)
  --from <source>      Source framework/language (e.g., react, es5)
  --to <target>        Target framework/language (e.g., vue, es6)
  -f, --file <path>    Specific file to migrate
  --dry-run            Preview changes without applying them (default: true)
  --auto-fix           Automatically apply fixes
  --backup             Create backups of original files (default: true)
  --report             Generate migration report
  -o, --output <path>  Save report to file
  -h, --help           display help for command
```

### `guardscan review`

```text
Usage: guardscan review [options]

AI-powered code review for git changes

Options:
  --base <ref>               Base git reference (default: HEAD) (default:
                             "HEAD")
  --head <ref>               Head git reference for comparison
  -f, --file <path>          Review specific file only
  -s, --severity <level>     Minimum severity level: critical, high, medium,
                             low, info
  -c, --category <category>  Filter by category: bug, security, performance,
                             maintainability, style, documentation, testing,
                             accessibility, best-practice
  --report                   Generate full detailed report
  -o, --output <path>        Save report to file
  -h, --help                 display help for command
```

### `guardscan models`

```text
Usage: guardscan models [options] [command]

Manage AI models

Options:
  -h, --help                 display help for command

Commands:
  list [options]             List all available models
  info <model>               Get detailed information about a model
  search [options]           Search models by name or tag
  compare <model1> <model2>  Compare two models
  recommend [options]        Get model recommendation for your provider
  help [command]             display help for command
```

#### `guardscan models list`

```text
Usage: guardscan models list [options]

List all available models

Options:
  --provider <provider>  Filter by provider
  --tag <tag>            Filter by tag
  --active-only          Show only non-deprecated models
  -h, --help             display help for command
```

#### `guardscan models info`

```text
Usage: guardscan models info [options] <model>

Get detailed information about a model

Options:
  -h, --help  display help for command
```

#### `guardscan models search`

```text
Usage: guardscan models search [options]

Search models by name or tag

Options:
  --query <query>        Search query
  --tag <tag>            Filter by tag
  --provider <provider>  Filter by provider
  -h, --help             display help for command
```

#### `guardscan models compare`

```text
Usage: guardscan models compare [options] <model1> <model2>

Compare two models

Options:
  -h, --help  display help for command
```

#### `guardscan models recommend`

```text
Usage: guardscan models recommend [options]

Get model recommendation for your provider

Options:
  --priority <priority>  Priority: cost, quality, speed, balanced (default:
                         "balanced")
  -h, --help             display help for command
```

### `guardscan routing`

```text
Usage: guardscan routing [options] [command]

Manage model routing for tasks

Options:
  -h, --help              display help for command

Commands:
  list                    List routing configuration for all tasks
  set [options] <task>    Set routing for a specific task
  test <task>             Test routing for a specific task (dry run)
  clear [options] [task]  Clear routing override for a task (or all with --all)
  help [command]          display help for command
```

#### `guardscan routing list`

```text
Usage: guardscan routing list [options]

List routing configuration for all tasks

Options:
  -h, --help  display help for command
```

#### `guardscan routing set`

```text
Usage: guardscan routing set [options] <task>

Set routing for a specific task

Options:
  --model <model>        Override model for this task
  --priority <priority>  Override priority (cost, quality, speed, balanced)
  -h, --help             display help for command
```

#### `guardscan routing test`

```text
Usage: guardscan routing test [options] <task>

Test routing for a specific task (dry run)

Options:
  -h, --help  display help for command
```

#### `guardscan routing clear`

```text
Usage: guardscan routing clear [options] [task]

Clear routing override for a task (or all with --all)

Options:
  --all       Clear all overrides
  -h, --help  display help for command
```

### `guardscan budget`

```text
Usage: guardscan budget [options] [command]

Manage AI spending budgets

Options:
  -h, --help        display help for command

Commands:
  status            Show current budget status
  set [options]     Set budget limits
  report [options]  Generate budget usage report
  help [command]    display help for command
```

#### `guardscan budget status`

```text
Usage: guardscan budget status [options]

Show current budget status

Options:
  -h, --help  display help for command
```

#### `guardscan budget set`

```text
Usage: guardscan budget set [options]

Set budget limits

Options:
  --daily <amount>                 Daily budget limit in USD
  --monthly <amount>               Monthly budget limit in USD
  --per-request <amount>           Per-request budget limit in USD
  --warning-threshold <threshold>  Warning threshold (0-1)
  -h, --help                       display help for command
```

#### `guardscan budget report`

```text
Usage: guardscan budget report [options]

Generate budget usage report

Options:
  --days <days>    Number of days to report (default: "30")
  --export <path>  Export to CSV file
  -h, --help       display help for command
```

### `guardscan metrics`

```text
Usage: guardscan metrics [options] [command]

View AI operation metrics

Options:
  -h, --help        display help for command

Commands:
  show [options]    Show aggregated metrics
  export [options]  Export metrics to file
  clear [options]   Clear all collected metrics
  help [command]    display help for command
```

#### `guardscan metrics show`

```text
Usage: guardscan metrics show [options]

Show aggregated metrics

Options:
  --provider <provider>  Filter by provider
  --days <days>          Time range in days (default: "7")
  -h, --help             display help for command
```

#### `guardscan metrics export`

```text
Usage: guardscan metrics export [options]

Export metrics to file

Options:
  --format <format>  Export format: json, csv (default: "json")
  --output <path>    Output file path (default: "metrics.json")
  --days <days>      Time range in days (default: "30")
  -h, --help         display help for command
```

#### `guardscan metrics clear`

```text
Usage: guardscan metrics clear [options]

Clear all collected metrics

Options:
  --force     Skip confirmation
  -h, --help  display help for command
```

### `guardscan cache`

```text
Usage: guardscan cache [options] [command]

Manage repository-local AI, semantic, embedding, and advisory caches

Options:
  -h, --help       display help for command

Commands:
  stats            Show cache statistics
  info             Show cache configuration
  clear [options]  Clear cached source-derived data for this repository or all
                   repositories
  help [command]   display help for command
```

#### `guardscan cache stats`

```text
Usage: guardscan cache stats [options]

Show cache statistics

Options:
  -h, --help  display help for command
```

#### `guardscan cache info`

```text
Usage: guardscan cache info [options]

Show cache configuration

Options:
  -h, --help  display help for command
```

#### `guardscan cache clear`

```text
Usage: guardscan cache clear [options]

Clear cached source-derived data for this repository or all repositories

Options:
  --repo      Clear the current repository cache (default)
  --all       Clear every repository cache
  --force     Skip confirmation
  -h, --help  display help for command
```

### `guardscan telemetry`

```text
Usage: guardscan telemetry [options] [command]

Inspect and explicitly synchronize opt-in telemetry

Options:
  -h, --help       display help for command

Commands:
  status           Show telemetry consent, suppression, endpoint, and outbox
                   status
  sync             Explicitly send the oldest pending telemetry batch
  clear [options]  Delete all locally queued telemetry events
  help [command]   display help for command
```

#### `guardscan telemetry status`

```text
Usage: guardscan telemetry status [options]

Show telemetry consent, suppression, endpoint, and outbox status

Options:
  -h, --help  display help for command
```

#### `guardscan telemetry sync`

```text
Usage: guardscan telemetry sync [options]

Explicitly send the oldest pending telemetry batch

Options:
  -h, --help  display help for command
```

#### `guardscan telemetry clear`

```text
Usage: guardscan telemetry clear [options]

Delete all locally queued telemetry events

Options:
  --force     Confirm deletion
  -h, --help  display help for command
```

### `guardscan capabilities`

```text
Usage: guardscan capabilities [options]

Inspect optional runtime capabilities and safe fallback modes

Options:
  --json      Emit compact machine-readable JSON
  -h, --help  display help for command
```

### `guardscan vuln`

```text
Usage: guardscan vuln|cve [options] [command] [path]

Scan exact dependency versions for known vulnerabilities using OSV

Arguments:
  path                            Repository to scan (default: ".")

Options:
  --ecosystem <names...>          Limit scanning to npm, pip, go, ruby, cargo,
                                  or maven
  --scope <scope>                 Dependency scope (all or runtime)
  --offline                       Use a matching local vulnerability snapshot
                                  without network access
  --no-cloud                      Deprecated alias for --offline
  --refresh                       Bypass prior coverage and atomically replace
                                  the vulnerability snapshot
  --allow-partial                 Allow missing, stale, or incomplete
                                  vulnerability coverage
  --concurrency <number>          Maximum concurrent advisory detail requests
                                  (default: "4")
  --format <format>               Output format (table, json, or sarif)
                                  (default: "table")
  -o, --output <path>             Write output to a file
  --ci                            Use CI failure defaults
  --suppressions                  Apply reviewed working-tree suppressions locally
  --suppressions-ref <ref>         Read reviewed suppressions from a trusted Git ref
  --fail-on <severity>            Fail at or above critical, high, medium, or
                                  low
  --max-vulnerabilities <number>  Fail when the vulnerability count exceeds
                                  this value
  --no-cache                      Disable vulnerability snapshot reads and
                                  writes
  -h, --help                      display help for command

Commands:
  db                              Manage repository vulnerability coverage
                                  snapshots
```

#### `guardscan vuln db`

```text
Usage: guardscan vuln db [options] [command]

Manage repository vulnerability coverage snapshots

Options:
  -h, --help               display help for command

Commands:
  update [options] [path]  Fetch OSV coverage for the current exact dependency
                           inventory
  status [path]            Show vulnerability snapshot coverage and freshness
  clear [options] [path]   Delete vulnerability coverage snapshots
  help [command]           display help for command
```

##### `guardscan vuln db update`

```text
Usage: guardscan vuln db update [options] [path]

Fetch OSV coverage for the current exact dependency inventory

Options:
  --concurrency <number>  Maximum concurrent advisory detail requests (default:
                          "4")
  -h, --help              display help for command
```

##### `guardscan vuln db status`

```text
Usage: guardscan vuln db status [options] [path]

Show vulnerability snapshot coverage and freshness

Options:
  -h, --help  display help for command
```

##### `guardscan vuln db clear`

```text
Usage: guardscan vuln db clear [options] [path]

Delete vulnerability coverage snapshots

Options:
  --repo      Clear the selected repository snapshot
  --all       Clear every vulnerability snapshot
  --force     Confirm destructive deletion
  -h, --help  display help for command
```
