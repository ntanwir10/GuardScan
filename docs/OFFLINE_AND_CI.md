# Offline mode and CI

How to run GuardScan with no network access, and how to gate a pipeline on its results.

## Offline mode

Offline mode blocks GuardScan's cloud AI providers, cloud embeddings, advisory lookups, update checks and telemetry. Ollama and LM Studio keep working only at loopback addresses (`127.0.0.0/8` or `::1`).

Apply it to one invocation or persist it:

```bash
guardscan --offline security          # one command
guardscan config --offline=true       # persistent
GUARDSCAN_OFFLINE=true guardscan scan # environment variable
```

`--no-cloud` is a deprecated alias for `--offline`.

### Dependency vulnerabilities offline

The built-in static checks need no network. Dependency CVE scanning needs advisory data. Either skip it, or prepare a snapshot while online and reuse it offline:

```bash
# Static checks only, guaranteed no network
guardscan security --offline --no-cve

# Prepare a snapshot online, then scan offline
guardscan config --offline=false
guardscan vuln db update .
guardscan vuln . --offline
```

An offline CVE scan requires a fresh snapshot matching the repository's dependency inventory. A missing, stale or mismatched snapshot is an operational failure (exit code `2`) unless you pass `--allow-partial`. See [Dependency Vulnerability Scanning](VULNERABILITY_SCANNING.md) for coverage limits, and [PRIVACY.md](https://github.com/ntanwir10/GuardScan/blob/main/PRIVACY.md) for exactly what each mode sends.

## Failing a build

`scan`, `security` and `vuln` accept `--ci`, `--fail-on <severity>` and a count limit:

| Option | Effect |
|---|---|
| `--ci` | CI-friendly output and exit-code policy |
| `--fail-on <severity>` | Fail at or above `critical`, `high`, `medium`, `low` (`info` too for `scan` and `security`) |
| `--max-findings <n>` | `scan` and `security`: fail when the finding count exceeds `n` |
| `--max-vulnerabilities <n>` | `vuln`: fail when the vulnerability count exceeds `n` |
| `--new-since <ref>` | `scan` and `security`: count only findings added since a Git ref |
| `--allow-partial` | Accept incomplete scanner or CVE coverage instead of exiting `2` |

Exit codes are `0` (passed), `1` (policy violated) and `2` (a required scanner or coverage step failed). The full [exit-code table](COMMANDS.md#exit-codes) is in the command reference.

### New findings only

On an existing codebase, gate a change on the problems it adds:

```bash
guardscan security --ci --fail-on high --new-since origin/main
```

GuardScan copies the files of the base commit from Git to a private temporary directory, scans them with the same options, and deletes the copy. The base is the merge base of the ref and `HEAD`, or the ref itself when a shallow clone does not show one. `--fail-on` and `--max-findings` then count only new findings. The report still lists every finding, marked `new` or `unchanged`, and JSON has the totals in `baseline`.

- A finding is unchanged when its rule, file, description and source line are the same as in the base. Moving a line or renaming a file keeps it unchanged. Editing the line makes it new.
- A vulnerable dependency is unchanged when the base has the same package version in the same lockfile, even if the advisory is newer.
- A changed credential is always new. Findings in Git history are new only for lines added by commits that the base does not contain.
- A finding that the base scan could not see counts as new, so a gap makes the gate stricter. Install-script findings can depend on an installed `node_modules`, which the base copy does not have.
- A ref that is not available locally exits `2`. Fetch it first.
- The scan runs twice, so it takes about twice as long.

`--new-since` cannot be combined with `--staged`, `--run-project-code`, or the secrets baseline options.

## SARIF

```bash
guardscan security --ci --format sarif --output guardscan.sarif --fail-on high
guardscan vuln . --format sarif --output vulns.sarif
```

Formats for `scan` and `security` are `markdown`, `json` and `sarif`. `vuln` supports `table`, `json` and `sarif`.

### Finding identity for comparisons

Scan reports continue to use their v1 fingerprints. The in-memory comparison
API also provides an `occurrence/v2` index from a live scan. Each entry links a
versioned occurrence ID to its v1 fingerprints.

- Secret identities use the rule, repository path, and a SHA-256 digest of
  the credential before masking. Only the final occurrence ID is available to
  comparison callers. Repeated detections of that credential at different
  lines in one file receive separate occurrence IDs. When a marker is detected
  without a complete credential, the finding stays active and has no occurrence
  ID. Baseline comparisons that include such findings report incomplete coverage.
- Dependency identities use the advisory ID and the exact package name,
  ecosystem and version. The same advisory on the same coordinate can link
  to findings in several lockfiles.
- Other findings use the rule, repository path, normalized description, and
  a source-order count for that rule and description in that file. Inserting unrelated lines
  preserves identity. Reordering matching findings can change their IDs.

Comparisons reject changed identity or engine versions, changed rule sets,
and incomplete coverage. A caller may supply verified, one-to-one old-to-new
path mappings for the base scan. A copied file keeps its own path and produces
new source occurrences. These identities are available to comparison and
suppression code through `findingOccurrences` from the scan engine result.

## Secrets baseline comparison

From a Git checkout root, pass a trusted base commit selected by your CI workflow. Fetch full history and the objects for both commits before running the scan.

```bash
guardscan scan --offline --ci --baseline-ref "$TRUSTED_BASE_SHA" --format sarif
```

Ref mode reads the Git objects for the base and checked-out `HEAD`. Standard GuardScan secret-scan exclusions apply. Binary files and symlinks are excluded. Submodules, Git LFS pointers, blobs over 2 MiB, and unreadable objects make the comparison incomplete. Git-proven exact renames retain identity. Copies and replacements produce new occurrences.

With `--baseline-ref`, the scan also compares the package inventory at the base commit with the working tree and reports added, removed, upgraded, and downgraded packages plus newly declared install scripts as review evidence. See [`scan`](COMMANDS.md#guardscan-scan). A partial comparison (lockless manifest, unsupported lockfile) is labelled `incomplete` and does not change the exit code.

To save a working-tree baseline, choose a new file in an existing directory outside the project and its checkout. A protected job can restore the artifact into that directory for subsequent comparisons. Both capture and comparison also work without Git.

```bash
guardscan scan --offline --write-baseline "$TRUSTED_STATE/secrets-baseline.json"
guardscan scan --offline --baseline-file "$TRUSTED_STATE/secrets-baseline.json" --format json
```

The baseline file includes opaque occurrence IDs, report fingerprints, and compatibility information. It contains no source paths, snippets, or credential values. Capture and compare with the same GuardScan version. Select the trusted ref or restore the trusted file through CI configuration controlled outside the pull request. Use a separate path for the scan report.

The full scan still includes working-tree and Git-history findings. Only secrets in the comparison scope receive labels. JSON's optional `baseline` section counts occurrences and `baselineState` marks matching findings as `new`, `unchanged`, or `updated`. `updated` means the occurrence matches but its report fingerprint changed, for example after a line move. SARIF includes `absent` results for removed occurrences. Markdown shows the counts and labels. Existing CI policies still apply to the full scan. Incomplete comparison exits `2` even with `--allow-partial`.

## Reviewed suppressions

Create `.guardscan/suppressions.yml` at the project root. Each entry needs a review reason and an expiry date. The owner is optional. An entry stays active through its expiry date in UTC, and reports list expired entries by number.

```yaml
suppressions:
  - id: "<occurrence ID from a GuardScan report>"
    reason: "Approved exception tracked in SEC-123"
    expires: "2027-01-31"
    owner: "application-security"
  - ruleId: guardscan.dependency-hygiene.unused
    path: package.json
    reason: "The dependency is loaded by the deployment launcher"
    expires: "2027-01-31"
```

Use an exact, slash-separated repository-relative path with a rule selector. Secrets and critical findings require an occurrence ID. Enable suppressions on a local scan to see occurrence IDs, including when the policy file is absent. Replacing a credential changes its occurrence ID. Reports cite policy entry numbers to keep review notes and owner fields in the policy file.

```bash
guardscan security --offline --suppressions --format json
guardscan scan --offline --ci --suppressions-ref "$TRUSTED_BASE_SHA" --format sarif
```

Select the trusted ref in CI configuration controlled outside the pull request. Commit the reviewed policy to that ref and fetch its objects before scanning. CI and staged scans require the Git source for suppressions. Findings remain visible in JSON, SARIF, Markdown, and the `vuln` table. Severity and count gates apply to active findings. Invalid policies, duplicate selectors, and overlapping selectors exit `2`. Scanner coverage errors still follow their existing exit rules, and `--allow-partial` does not relax invalid suppression policies.


## License policy

With `--licenses`, `scan` and `security` can enforce license allow and deny lists. Create `.guardscan/license-policy.yml` with an `allow` list, a `deny` list, or both. Each entry is a single SPDX identifier such as `MIT`. Matching ignores case and treats `GPL-3.0` as `GPL-3.0-only` and `GPL-3.0+` as `GPL-3.0-or-later`. The file is limited to 64 KiB and 500 entries per list. Unknown keys, non-string entries, empty lists and invalid YAML are rejected.

```yaml
allow: [MIT, Apache-2.0, BSD-3-Clause, ISC]
deny: [GPL-3.0-only, AGPL-3.0-only]
```

| Result | Severity |
| --- | --- |
| License on the deny list (category `License Policy: denied`) | high, which fails `--ci` at its default level |
| License not on the allow list (category `License Policy: not allowed`) | medium |

A deny entry wins over an allow entry. A dependency with no detected license (`Unknown`) is not on any allow list. An `OR` expression passes when any alternative is acceptable, so `MIT OR GPL-3.0-only` passes a policy that denies GPL. An `AND` expression needs every part to pass. `WITH` exceptions are judged by their base license, and a value that is not a valid expression is judged as one identifier. Each finding names the package, and a transitive dependency lists the dependency paths that pull it in (up to three), for example `direct-mit@1.0.0 > deep-gpl@1.0.0`.

A pull request can change a policy file in its own checkout, so CI takes the policy from a trusted ref and ignores the working tree. The default `--ci` threshold is high, so only denied licenses fail the job; add `--fail-on medium` to fail on licenses that are not on the allow list too.

```bash
# CI
guardscan scan --offline --ci --fail-on medium --licenses --license-policy-ref "$TRUSTED_BASE_SHA"
# Local run
guardscan security --offline --licenses --license-policy
```

`--license-policy` reads the working-tree file for local runs only. It is rejected with `--ci`, `--staged` or `CI=true`, and it cannot be combined with `--license-policy-ref`. The ref is resolved to a commit at the Git checkout root and the file is read from that commit with the same trusted Git helper as reviewed suppressions. A ref that starts with `-` is rejected. Both options require `--licenses`, and a requested policy that is missing is an error rather than a silent pass. Every invalid input exits `2` with a one-line message. `sbom` runs the license scanner and reports license risk counts, but it does not apply the allow and deny lists.

## GitHub Actions

```yaml
name: GuardScan
on: [push, pull_request]

jobs:
  guardscan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write   # needed to upload SARIF
      actions: read            # also needed for upload-sarif in private repositories
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Install GuardScan
        run: npm i -g guardscan
      - name: Initialize
        run: guardscan --no-telemetry init
      - name: Scan
        run: >
          guardscan security --offline --no-cve --ci
          --format sarif --output guardscan.sarif --fail-on high
      - name: Upload SARIF
        if: always()
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: guardscan.sarif
```

`actions/*` and `github/codeql-action` are third-party GitHub actions; pin them to commit SHAs if your policy requires it. Pin the GuardScan version too (`npm i -g guardscan@1.1.1`) for reproducible runs.

`guardscan init` in CI persists offline mode, and `security` only scans dependencies with `--cve`. For online CVE coverage, run `guardscan config --offline=false` after `init` and add `--cve` (and drop `--offline --no-cve`). To reuse a snapshot restored from your own cache, keep `--offline` and add `--cve`. SARIF upload also requires code scanning to be enabled for the repository.

## GitHub Action

The repository root is a composite Action that runs the workflow above for you: it sets up Node 22, installs a pinned GuardScan with `npm install -g --ignore-scripts`, runs `guardscan init`, runs the scan with `--ci --format sarif`, and uploads the SARIF.

```yaml
name: GuardScan
on: [push, pull_request]

jobs:
  guardscan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write   # needed to upload SARIF
      actions: read            # also needed for upload-sarif in private repositories
    steps:
      - uses: actions/checkout@v5
      - uses: ntanwir10/GuardScan@v1.4.0 # x-release-please-version
        with:
          fail-on: high
```

The Action is available from v1.2.0. Pin it to a release tag, or to a full commit SHA if your policy requires it. Each release tag installs the GuardScan version of the same number.

| Input | Default | Description |
|---|---|---|
| `command` | `security` | `security` or `scan` |
| `fail-on` | `high` | `critical`, `high`, `medium`, `low` or `info` |
| `offline` | `false` | `true` adds `--offline --no-cve` |
| `baseline-ref` | empty | Passed to `scan --baseline-ref` only when set. Requires `command: scan` and GuardScan 1.2.0 or later (the flag is not in 1.1.x) |
| `new-only` | `true` | On `pull_request` events, fail only on findings the pull request adds. Other events count every finding |
| `api` | `false` | `true` adds `--api` |
| `compliance` | `false` | `true` adds `--compliance` |
| `sarif-file` | `guardscan.sarif` | SARIF path relative to the workspace |
| `upload-sarif` | `true` | Upload with `github/codeql-action/upload-sarif`; the job needs `security-events: write` |
| `working-directory` | `.` | Directory to scan. GuardScan scans the git repository that contains it |

On a pull request the Action compares with the commit GitHub merged it into, and fetches that commit if the checkout is shallow. If it cannot, for example because a private repository was checked out with `persist-credentials: false`, it prints a warning and counts every finding. The SARIF file always lists every finding. When the comparison ran, each one has `baselineState` set to `new` or `unchanged`. `new-only` does not apply when `baseline-ref` is set.

Inputs reach the scripts only through environment variables, `command`, `fail-on` and the booleans are checked against allowlists, and every third-party action inside it is pinned by commit SHA. The SARIF is uploaded even when the scan fails the build, and the step then fails the job with the scan's exit code.

## Pre-commit hook

Run `guardscan hook install` in the repository. It adds a managed block to the pre-commit hook that runs `guardscan security --staged --ci`, which scans only the staged changes and never reads the working tree. It checks staged files in full for secrets and AI agent config, staged code and config files for malware markers, and the lines the commit adds for lint and code patterns. By default high and critical findings and merge-conflict markers block the commit; other findings are reported in the JSON report. To block medium findings too, such as most code patterns and agent-config rules, install it with `guardscan hook install --fail-on medium`. Running `guardscan hook install` again without `--fail-on` restores the default `high`, and `guardscan hook status` shows the threshold in use. See the [rule list](COMMANDS.md#guardscan-security). The block fails closed: a scanner exit above `2`, including a missing `guardscan`, blocks the commit with `2`. It keeps any existing shell hook and honors `core.hooksPath`. Use `guardscan hook status` to check it and `guardscan hook uninstall` to remove it. See [`guardscan hook`](COMMANDS.md#guardscan-hook).

To scan the whole working tree with every heuristic scanner before each commit instead, use a hook like this:

```bash
#!/bin/bash
guardscan security --offline --no-cve --ci --format json --output guardscan.json
case $? in
  0) exit 0 ;;
  1) echo "GuardScan policy failed; review guardscan.json." ; exit 1 ;;
  *) echo "GuardScan could not complete required coverage." ; exit 2 ;;
esac
```

See also [Getting Started](GETTING_STARTED.md) and the [Docker guide](DOCKER_GUIDE.md).
