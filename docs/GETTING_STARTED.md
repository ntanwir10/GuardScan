# Getting Started with GuardScan

## What is GuardScan?

GuardScan is an offline security check for code written with AI agents. It catches leaked keys and risky AI agent config before you commit, then runs a fuller check in CI.

## Key Features

- **Commit guard**: `guardscan hook install` scans only your staged changes for secrets, risky code on the added lines, and agent config such as `.mcp.json`, `.claude/settings.json` and `CLAUDE.md`.
- **CI gate**: secrets, Dockerfile and IaC checks in one SARIF or JSON report, with `--fail-on` and a GitHub Action. Add `--cve` to check dependency versions against OSV.
- **Offline**: scans run on your machine; `--offline` blocks every network-backed check, and dependency checks can reuse a saved snapshot.
- **No account**: no sign-up and no GuardScan server; telemetry is off by default.
- **Optional AI**: review with your own key for OpenAI, Claude, Gemini or OpenRouter, or a local Ollama or LM Studio model.

## Installation

### Via npm

```bash
npm install -g guardscan
guardscan --version
```

The npm install needs Node.js 22 or newer (as do pnpm, Yarn and Bun). Homebrew, Scoop, pipx and standalone binaries bundle Node.js. Windows users should use Scoop, pipx, npm or npx. To try it without installing, run `npx guardscan@latest <command>` (Node.js 22 or newer). See [Install, upgrade and uninstall](INSTALL.md) for every channel.

### From Source

```bash
git clone https://github.com/ntanwir10/GuardScan.git
cd GuardScan/cli
npm ci
npm run build
npm link
```

## Quick Start

### 1. Initialize

```bash
cd your-project
guardscan init
```

This creates local configuration under `~/.guardscan/config.yml`.
New non-interactive configurations default to offline mode with telemetry disabled.

### 2. Guard your commits

```bash
guardscan hook install
```

Before every commit, GuardScan scans the staged changes for secrets, risky code on the added lines, and AI agent config. It blocks the commit on high-severity findings and saves the report to `guardscan-pre-commit.json` in the Git directory (`.git/` in a normal checkout). Run `guardscan security --staged --ci` to do the same check, with the same blocking policy, by hand; if you installed the hook with `--fail-on`, pass the same value (`guardscan hook status` shows it). A manual run saves `guardscan-security.json` in the current directory; pass `--output` or add it to `.gitignore`. See [Pre-Commit Security Check](#pre-commit-security-check) for the threshold options.

### 3. Optional: configure an AI provider

GuardScan works without AI. To add AI review:

```bash
guardscan config
```

Choose your AI provider and enter API key:

- **OpenAI**: Get key from [platform.openai.com](https://platform.openai.com)
- **Claude**: Get key from [console.anthropic.com](https://console.anthropic.com)
- **Gemini**: Get key from [makersuite.google.com](https://makersuite.google.com)
- **Ollama** (Local): Install from [ollama.ai](https://ollama.ai)

### 4. Run a local review

```bash
guardscan run
```

This will:

1. Count lines of code
2. Run the local security and quality checks, then add AI review if a provider is configured
3. Generate a detailed report

### 5. Check Your Status

```bash
guardscan status
```

View your configuration, repository info, and local status.

## Using Local AI (Offline)

### With Ollama

1. Install Ollama: <https://ollama.ai>
2. Pull a model:

```bash
ollama pull codellama
```

3. Configure GuardScan:

```bash
guardscan config
# Select "ollama" as provider
# Default endpoint: http://127.0.0.1:11434 (override with OLLAMA_ENDPOINT)
```

4. Run offline:

```bash
guardscan run
```

### With LM Studio

1. Install LM Studio: <https://lmstudio.ai>
2. Start server (default port 1234)
3. Configure:

```bash
guardscan config
# Select "lmstudio" as provider
# Endpoint may be entered as http://localhost:1234; GuardScan normalizes the OpenAI-compatible /v1 base
```

## Security Scanning

Run a free security scan:

```bash
guardscan security
```

For a guaranteed local-only run, disable CVE lookup or prepare an offline snapshot first:

```bash
guardscan security --offline --no-cve

# Prepare exact-version CVE coverage, then reuse it offline
guardscan config --offline=false
guardscan vuln db update .
guardscan vuln . --offline
```

For verbose debug output, use the `--debug` flag:

```bash
guardscan security --debug
```

This performs SAST-like scanning for:

- Hardcoded secrets
- SQL injection vulnerabilities
- XSS vulnerabilities
- Insecure cryptography
- Code injection risks
- And more...

See [Dependency Vulnerability Scanning](./VULNERABILITY_SCANNING.md) for supported ecosystems, snapshot freshness, OSV/CVSS/CISA limitations, and CI thresholds.

## Review Specific Files

Target specific files or patterns:

```bash
# Review specific files
guardscan run -f src/main.ts src/utils/*.ts

# Security scan on specific directory
guardscan security -f src/auth/**/*.js
```

## Understanding Reports

Reports are saved as Markdown files with:

### 1. Overview

- Repository information
- Branch name
- AI provider used
- Processing time

### 2. Code Statistics

- Total lines analyzed
- Code vs. comment vs. blank lines
- File count

### 3. Findings

Categorized by severity:

- 🔴 **Critical**: Urgent security or functional issues
- 🟠 **High**: Important issues affecting security or reliability
- 🟡 **Medium**: Quality or maintainability concerns
- 🔵 **Low**: Minor improvements or style issues

### 4. Recommendations

Actionable suggestions for improving your codebase.

## Common Workflows

### Daily Code Review

```bash
# Review changes in current branch
git checkout feature/my-feature
guardscan run

# Write a Markdown report (formats: markdown, html, json, sarif)
guardscan scan --format markdown --output review.md
```

### Pre-Commit Security Check

```bash
# Add to .git/hooks/pre-commit
#!/bin/bash
guardscan security --offline --no-cve --ci --format json --output guardscan.json
case $? in
  0) exit 0 ;;
  1) echo "GuardScan policy failed; review guardscan.json." ; exit 1 ;;
  2) echo "GuardScan could not complete required coverage." ; exit 2 ;;
  *) echo "GuardScan did not run successfully." ; exit 2 ;;
esac
```

For most repositories, run `guardscan hook install` instead of writing a hook by hand. It adds a fail-closed block that scans only the staged changes (`guardscan security --staged --ci`) and keeps any existing shell hook. It checks staged files in full for secrets and AI agent config, staged code and config files for malware markers, and the lines the commit adds for lint and code patterns. By default high and critical findings and merge-conflict markers block the commit; install it with `guardscan hook install --fail-on medium` to block medium findings, such as most code patterns and agent-config rules, too. Installing again without `--fail-on` restores the default. The hook above scans the whole working tree with every heuristic scanner. See [`guardscan hook`](COMMANDS.md#guardscan-hook).

### CI/CD Integration

```yaml
# GitHub Actions example
- name: Run GuardScan
  run: |
    npm install -g guardscan
    guardscan --no-telemetry init
    guardscan security --offline --no-cve --ci \
      --format sarif --output guardscan.sarif --fail-on high
```

The GuardScan GitHub Action does the same and uploads the SARIF file to code scanning. See [GitHub Action](OFFLINE_AND_CI.md#github-action).

## Command Flags and Options

GuardScan commands support various flags to customize behavior. Flags use kebab-case in the CLI (e.g., `--with-ai`, `--no-body`) and are automatically converted to camelCase in the code.

### Common Flags

- **File Selection**: `-f, --files <patterns...>` - Specify files or patterns to analyze
- **Debug Mode**: `--debug` - Enable verbose debug logging (available for `security` command)
- **Output**: `-o, --output <path>` - Specify output file path
- **Offline boundary**: `--offline` - Block GuardScan cloud/advisory/telemetry clients for the invocation
- **Cache boundary**: `--no-cache` - Disable exact, semantic, and advisory cache reads and writes
- **Scanner completeness**: `--allow-partial` - Explicitly accept incomplete scanner coverage
- **Negated Flags**: Flags like `--no-body` disable features

### Examples

```bash
# Security scan with debug output
guardscan security --debug

# Scan specific files
guardscan security -f src/**/*.ts

# Generate commit message without body
guardscan commit --no-body

# Run the combined scan without the AI review step
guardscan scan --skip-ai
```

### CI results

`scan` and `security` support versioned JSON and SARIF output:

```bash
guardscan security --ci --format json --output guardscan.json --fail-on high
guardscan scan --ci --format sarif --output guardscan.sarif --max-findings 25
```

Exit code `0` means execution and policy passed, `1` means findings violated policy, and `2` means a required scanner or coverage step failed. See the [exit-code table](COMMANDS.md#exit-codes) and [Offline mode and CI](OFFLINE_AND_CI.md) for the full policy, SARIF upload and a GitHub Actions example.

### Flag Naming Convention

- CLI flags use **kebab-case**: `--with-ai`, `--test-command`, `--embedding-provider`
- Code properties use **camelCase**: `withAi`, `testCommand`, `embeddingProvider`
- Negated flags (`--no-*`) are converted to boolean properties: `--no-body` → `body: false`

## Troubleshooting

### Missing Dependencies

If you encounter errors like "Cannot find module 'typescript'", this means a required runtime dependency is missing.

**Solution:**

```bash
# Install missing dependency
npm install typescript

# Or reinstall GuardScan globally
npm install -g guardscan
```

**Common Issues:**

- **"TypeScript is required but not installed"**: Run `npm install typescript` or reinstall GuardScan
- **"Cannot find module 'typescript'"**: Ensure TypeScript is in your `package.json` dependencies
- **Docker/Alpine errors**: See [Docker Guide](DOCKER_GUIDE.md) for Alpine-specific setup

### Debug Mode

Enable verbose logging to troubleshoot issues:

```bash
# Using environment variable
GUARDSCAN_DEBUG=true guardscan <command>

# Or using --debug flag (for security command)
guardscan security --debug
```

### "Configuration not found"

Run `guardscan init` first.

### "AI provider not configured"

Either run `guardscan config` to set up a BYOK provider or switch to a local AI provider such as Ollama or LM Studio.

### "Could not connect to provider"

- Check your API key
- Verify internet connection
- Test provider endpoint

### Rate Limited by AI Provider

Most providers have rate limits. Wait a minute and try again, or upgrade your provider account.

## Configuration Options

Edit `~/.guardscan/config.yml` using the CLI's top-level configuration fields
(not a nested `providers` object):

```yaml
provider: openai
apiKey: sk-...
telemetryEnabled: false
offlineMode: true
createdAt: '2024-01-15T10:00:00Z'
lastUsed: '2024-01-15T15:30:00Z'
```

## Privacy & Telemetry

### What is queued after opt-in?

Only a strict aggregate allowlist:

- Random event ID
- Action category
- Aggregate lines of code
- Processing duration
- Coarse execution mode
- Timestamp

### What is NOT Collected?

- Source code
- File names or paths
- Prompts or AI responses
- Findings, dependency names, or errors
- API keys

### Disabling Telemetry

```bash
guardscan config
# Select "No" for telemetry
```

Or edit config:

```yaml
telemetryEnabled: false
```

Telemetry is disabled by default and never uploads automatically. GuardScan
operates no hosted collector or default endpoint. After explicit consent,
events are queued only while online and remain local until you configure a
user-operated HTTPS collector and sync explicitly:

```bash
export GUARDSCAN_TELEMETRY_URL=https://telemetry.example.com
guardscan telemetry sync
```

Failed delivery leaves the batch queued. `guardscan config --telemetry=false`
deletes the queue. Use `guardscan telemetry status` and
`guardscan telemetry clear --force` to inspect or delete it explicitly.
See [PRIVACY.md](https://github.com/ntanwir10/GuardScan/blob/main/PRIVACY.md) for the telemetry retirement notice.

## Advanced Usage

### Self-hosted model endpoints

Point GuardScan at a local Ollama or LM Studio server with `guardscan config` (see above). A non-loopback endpoint additionally requires offline mode to be disabled and `allowRemoteSelfHosted: true` in `config.yml`; use an HTTPS endpoint.

### Multiple Profiles

Set `GUARDSCAN_HOME` to keep a separate configuration directory:

```bash
export GUARDSCAN_HOME=~/.guardscan-work
guardscan init
```

### Batch Processing

```bash
#!/bin/bash
for repo in ~/projects/*; do
  cd $repo
  guardscan run -f "src/**/*.ts"
done
```

## Getting Help

- Documentation: <https://guardscancli.vercel.app/docs>
- Issues: <https://github.com/ntanwir10/GuardScan/issues>

## Next Steps

- [Install, upgrade and uninstall](INSTALL.md)
- [Command reference](COMMANDS.md) (every command, flag and exit code)
- [Offline mode and CI](OFFLINE_AND_CI.md)
- [Chat guide](CHAT_GUIDE.md) and [AI quick reference](AI_QUICK_REFERENCE.md)
- [Self-hosted telemetry collector protocol](TELEMETRY_COLLECTOR.md)
- Open a focused pull request with tests and a clear rationale
