// Implements `guardscan mcp`: serves read-only, offline scan, security and rule tools to MCP clients over stdio.
/* eslint-disable no-console -- stdout is the MCP protocol, so diagnostics go to stderr. */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isSea } from 'node:sea';
import { RuleEngine, Rule } from '../core/rule-engine';

const packageJson = require('../../package.json') as { version: string }; // eslint-disable-line @typescript-eslint/no-require-imports

const MAX_FILES = 50;
const MAX_FILE_LENGTH = 500;
const MAX_FINDINGS = 200;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

class ToolInputError extends Error {}

const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const failure = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

/** Accept only plain relative paths or globs that stay inside the working tree. */
export function validateRelativePaths(value: unknown): string[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value) || value.length > MAX_FILES) {
    throw new ToolInputError(`files must be an array of at most ${MAX_FILES} relative paths.`);
  }
  return value.map(entry => {
    if (typeof entry !== 'string' || !entry || entry.length > MAX_FILE_LENGTH || entry.includes('\0')) {
      throw new ToolInputError('Each file must be a non-empty relative path string.');
    }
    if (path.isAbsolute(entry) || /^[A-Za-z]:/.test(entry) || entry.startsWith('\\\\') || entry.startsWith('-')) {
      throw new ToolInputError(`Path "${entry}" must be relative to the working tree.`);
    }
    if (entry.split(/[\\/]/).includes('..')) {
      throw new ToolInputError(`Path "${entry}" escapes the working tree.`);
    }
    return entry;
  });
}

function validateSeverity(value: unknown): typeof SEVERITIES[number] | undefined {
  if (value === undefined) {return undefined;}
  if (typeof value !== 'string' || !(SEVERITIES as readonly string[]).includes(value)) {
    throw new ToolInputError(`minSeverity must be one of ${SEVERITIES.join(', ')}.`);
  }
  return value as typeof SEVERITIES[number];
}

/** Run the CLI's own scan engine out of process, offline, so its console output cannot reach the protocol stream. */
async function runScanner(command: 'scan' | 'security', extra: string[], minSeverity?: string): Promise<ToolResult> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-mcp-'));
  const report = path.join(directory, 'report.json');
  const entry = isSea() ? [] : [process.argv[1]];
  const args = [...entry, '--offline', '--no-telemetry', '--no-auto-update', command, '--format', 'json', '--output', report, ...extra];
  try {
    const stderr = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, args, {
        cwd: process.cwd(),
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, GUARDSCAN_OFFLINE: 'true', GUARDSCAN_NO_TELEMETRY: 'true', NO_COLOR: '1' },
        windowsHide: true,
      });
      let text = '';
      child.stderr.on('data', (chunk: Buffer) => { text = (text + chunk.toString()).slice(-MAX_STDERR_BYTES); });
      child.on('error', reject);
      child.on('close', () => resolve(text));
    });
    if (!fs.existsSync(report) || fs.statSync(report).size > MAX_REPORT_BYTES) {
      return failure(`GuardScan ${command} did not produce a report.\n${stderr.trim()}`.trim());
    }
    const envelope = JSON.parse(fs.readFileSync(report, 'utf8')) as { security?: { findings?: { severity: string }[]; scanners?: Record<string, unknown>[] };
      quality?: { checks?: { smells?: { data?: { severity: string }[] }; metrics?: { data?: Record<string, unknown>[] } } };
      policy?: { status?: string } };
    const findings = envelope.security?.findings;
    if (Array.isArray(findings) && envelope.security) {
      const floor = minSeverity ? SEVERITIES.indexOf(minSeverity as typeof SEVERITIES[number]) : SEVERITIES.length - 1;
      const kept = findings.filter(finding => SEVERITIES.indexOf(finding.severity as typeof SEVERITIES[number]) <= floor);
      envelope.security.findings = kept.slice(0, MAX_FINDINGS);
      // Per-scanner findings duplicate security.findings, so only status and counts stay.
      envelope.security.scanners = envelope.security.scanners?.map(({ findings: _findings, ...scanner }) => scanner);
      Object.assign(envelope.security, { findingsReturned: envelope.security.findings.length, findingsMatching: kept.length });
    }
    // Quality issues follow the same severity filter and budget; per-file issue lists are omitted.
    const checks = envelope.quality?.checks;
    const floor = minSeverity ? SEVERITIES.indexOf(minSeverity as typeof SEVERITIES[number]) : SEVERITIES.length - 1;
    if (Array.isArray(checks?.smells?.data)) {
      const kept = checks.smells.data.filter(smell => SEVERITIES.indexOf(smell.severity as typeof SEVERITIES[number]) <= floor);
      checks.smells.data = kept.slice(0, MAX_FINDINGS);
      Object.assign(checks.smells, { dataMatching: kept.length });
    }
    if (Array.isArray(checks?.metrics?.data)) {
      const all = checks.metrics.data;
      checks.metrics.data = all.slice(0, MAX_FINDINGS).map(({ issues: _issues, ...metric }) => metric);
      Object.assign(checks.metrics, { dataMatching: all.length });
    }
    const result = ok(envelope);
    // An incomplete scan keeps its diagnostic report but must not look successful.
    return envelope.policy?.status === 'operational-failed' ? { ...result, isError: true } : result;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const ruleSummary = (rule: Rule) => ({
  id: rule.id, name: rule.name, severity: rule.severity, category: rule.category, languages: rule.languages,
});

function loadRules(): Rule[] {
  // A fresh engine per call, so deleted or renamed repository rules do not linger in a long-running server.
  const engine = new RuleEngine();
  engine.loadRepositoryRules(process.cwd());
  return engine.getRules().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const minSeverityProperty = { type: 'string', enum: [...SEVERITIES], description: 'Only return findings at or above this severity.' };

/** Wrap a handler so bad input and scanner failures become tool execution errors, never protocol errors. */
function guarded(handler: (input: Record<string, unknown>) => Promise<ToolResult> | ToolResult) {
  return async (input: unknown): Promise<ToolResult> => {
    try {
      return await handler((input ?? {}) as Record<string, unknown>);
    } catch (error) {
      if (error instanceof ToolInputError) {return failure(error.message);}
      console.error(`guardscan mcp: tool failed: ${error instanceof Error ? error.message : String(error)}`);
      return failure('The tool failed. See the server log (stderr) for details.');
    }
  };
}

export async function mcpCommand(): Promise<void> {
  // The protocol owns stdout: any stray console output would corrupt it.
  console.log = console.info = console.warn = console.error;
  // The server process itself stays off the network, whatever the user's config says.
  process.env.GUARDSCAN_OFFLINE = 'true';
  process.env.GUARDSCAN_NO_TELEMETRY = 'true';
  // Lazy: other commands never load the SDK.
  const { McpServer, fromJsonSchema } = await import('@modelcontextprotocol/server');
  const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
  const schema = (properties: Record<string, unknown>, required: string[] = []) =>
    fromJsonSchema({ type: 'object', properties, required });
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  serveStdio(() => {
    const server = new McpServer({ name: 'guardscan', version: packageJson.version }, { capabilities: { tools: {} } });
    // Registration order is the tools/list order.
    server.registerTool('explain_rule', {
      title: 'Explain a rule',
      description: 'Describe one GuardScan custom-rule-engine rule by id: what it detects and why.',
      inputSchema: schema({ id: { type: 'string', description: 'Rule id from list_rules.' } }, ['id']),
      annotations: readOnly,
    }, guarded(input => {
      if (typeof input.id !== 'string' || !input.id) {throw new ToolInputError('id must be a non-empty string.');}
      const rule = loadRules().find(candidate => candidate.id === input.id);
      if (!rule) {throw new ToolInputError(`Unknown rule id "${input.id}". Use list_rules.`);}
      return ok({
        ...ruleSummary(rule),
        description: rule.description,
        messages: rule.patterns?.map(pattern => pattern.message).filter(Boolean),
        metadata: rule.metadata,
      });
    }));
    server.registerTool('list_rules', {
      title: 'List rules',
      description: 'List the built-in and repository custom-rule-engine rules, sorted by id.',
      inputSchema: schema({}),
      annotations: readOnly,
    }, guarded(() => ok({ rules: loadRules().map(ruleSummary) })));
    server.registerTool('scan', {
      title: 'Offline scan',
      description: 'Run the offline static scan on the working tree. No network, no AI, no project code is run. Secrets are redacted.',
      inputSchema: schema({ minSeverity: minSeverityProperty }),
      annotations: readOnly,
    }, guarded(input => runScanner('scan', ['--skip-ai'], validateSeverity(input.minSeverity))));
    server.registerTool('security', {
      title: 'Offline security scan',
      description: 'Run the offline heuristic security checks on the working tree or on relative file paths or globs within it. Secrets are redacted.',
      inputSchema: schema({
        files: { type: 'array', items: { type: 'string' }, maxItems: MAX_FILES, description: 'Relative paths or globs inside the working tree.' },
        minSeverity: minSeverityProperty,
      }),
      annotations: readOnly,
    }, guarded(input => {
      const files = validateRelativePaths(input.files);
      const severity = validateSeverity(input.minSeverity);
      return runScanner('security', files.length ? ['--files', ...files] : [], severity);
    }));
    return server;
  }, { onerror: error => console.error(`guardscan mcp: ${error.message}`) });
}
