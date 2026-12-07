import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findingOccurrences } from '../../src/core/finding-occurrence';
import { GuardScanResultEnvelope, ScanEngine, serializeScanResult } from '../../src/core/scan-engine';

// Synthetic fixture only. Keep the marker out of the test's own source.
const credential = ['AK', 'IA', 'ZQ7M', '4X86', 'KTP2', 'VJ9N'].join('');
const credentialDigest = createHash('sha256').update(credential).digest('hex');
const cli = path.resolve(__dirname, '../../dist/index.js');
let scratch: string;
let repository: string;

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-redaction-')));
  repository = path.join(scratch, 'fixture');
  fs.mkdirSync(repository);
  fs.writeFileSync(path.join(repository, 'example.js'), `export const fixtureValue = "${credential}";\n`);
});

afterEach(() => fs.rmSync(scratch, {recursive: true, force: true}));

function expectRedacted(output: string): void {
  expect(output.includes(credential)).toBe(false);
  expect(output.includes(credentialDigest)).toBe(false);
}

// Windows runners sometimes stall a full CLI run past 20 s (spawnSync ETIMEDOUT).
const SPAWN_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 20_000;

function runReport(args: string[], format: string, expectedExit: number): string {
  const output = path.join(scratch, `report.${format}`);
  const child = spawnSync(process.execPath, [cli, ...args, '--output', output], {
    cwd: repository,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...process.env,
      GUARDSCAN_HOME: path.join(scratch, 'state'),
      GUARDSCAN_NO_TELEMETRY: 'true',
      GUARDSCAN_OFFLINE: 'true',
      GUARDSCAN_DEBUG: 'false',
    },
  });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(expectedExit);
  expectRedacted(child.stdout);
  expectRedacted(child.stderr);
  const report = fs.readFileSync(output, 'utf8');
  expectRedacted(report);
  return report;
}

describe('planted-secret redaction', () => {
  it.each(['json', 'sarif', 'markdown', 'html'])('redacts security %s and console output after detecting the credential', format => {
    const report = runReport(['security', '--offline', '--no-cve', '--ci', '--format', format], format, 1);
    expect(report).toContain('Potential secret detected');
    expect(report).toContain('example.js');
    if (format === 'json' || format === 'sarif') {expect(report).toContain('guardscan.secret.aws-access-key');}
  });

  it('redacts comprehensive scan output with a positive finding', () => {
    const report = runReport([
      'scan', '--offline', '--no-cve', '--ci', '--skip-ai', '--skip-tests',
      '--skip-perf', '--skip-mutation', '--format', 'json',
    ], 'json', 1);
    expect(report).toContain('guardscan.secret.aws-access-key');
  });

  it.each(['json', 'sarif', 'markdown', 'html'])('redacts the credential in agent JSONC findings in %s', format => {
    const config = path.join(repository, '.vscode');
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, 'mcp.json'), [
      '{ // Fixture uses comments and a trailing comma',
      `  "servers": {"fixture": {"command": "node", "args": ["--api-token", "${credential}"]}},`,
      '}',
    ].join('\n'));
    const report = runReport(['security', '--offline', '--no-cve', '--ci', '--format', format], format, 1);
    expect(report).toContain('.vscode/mcp.json');
    expect(report).toContain('A secret-looking value is written literally');
    if (format === 'json' || format === 'sarif') {expect(report).toContain('guardscan.agent-config.inline-secret');}
  });

  it('runs built-in agent hygiene alongside custom rules and reports malformed input', () => {
    fs.writeFileSync(path.join(repository, 'example.js'), 'fixtureMarker();\n');
    const rules = path.join(repository, '.guardscan', 'rules');
    fs.mkdirSync(rules, {recursive: true});
    fs.writeFileSync(path.join(rules, 'example.yml'), [
      'id: fixture-custom-rule', 'name: Fixture rule', 'description: Fixture match', 'severity: low',
      'category: style', 'languages: [javascript]', 'patterns:', '  - type: regex', '    pattern: fixtureMarker',
    ].join('\n'));
    const instructions = path.join(repository, '.github', 'instructions');
    fs.mkdirSync(instructions, {recursive: true});
    fs.writeFileSync(path.join(instructions, 'fixture.instructions.md'), 'Review each change.\u200B\n');
    const command = ['scan', '--offline', '--no-cve', '--ci', '--format', 'json', '--rules'];
    const report = JSON.parse(runReport(command, 'json', 0)) as GuardScanResultEnvelope;
    expect(report.security.findings.filter(finding => finding.ruleId === 'guardscan.agent-instructions.hidden-unicode'))
      .toMatchObject([{file: '.github/instructions/fixture.instructions.md', scanners: ['hygiene']}]);
    expect(report.security.findings).toContainEqual(expect.objectContaining({ruleId: 'fixture-custom-rule', scanners: ['custom-rules']}));

    fs.writeFileSync(path.join(repository, '.mcp.json'), '{"mcpServers":[null]}');
    const partial = JSON.parse(runReport(command, 'json', 2)) as GuardScanResultEnvelope;
    expect(partial.errors).toContainEqual(expect.objectContaining({scanner: 'hygiene', code: 'HYGIENE_SCAN_PARTIAL'}));
    expect(partial.security.findings).toContainEqual(expect.objectContaining({ruleId: 'guardscan.agent-instructions.hidden-unicode'}));
  });

  it('keeps a source credential out of the dependency SARIF serializer', () => {
    const report = runReport(['vuln', '.', '--offline', '--format', 'sarif'], 'sarif', 0);
    const sarif = JSON.parse(report);
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0].invocations[0].executionSuccessful).toBe(true);
  });

  it('redacts a source credential in scanner errors and private occurrence material', async () => {
    const engine = new ScanEngine();
    const scan = await engine.runSecurityScan({
      repoPath: repository, offline: true, includeGitHistory: false, includeVulnerabilities: false,
    });
    expect(scan.findings.map(finding => finding.ruleId)).toContain('guardscan.secret.aws-access-key');
    const occurrences = findingOccurrences(scan);
    expect(occurrences.occurrences.length).toBeGreaterThan(0);
    expectRedacted(JSON.stringify(occurrences));
    const result = await engine.runSecurityScan({
      repoPath: repository, files: [], offline: true,
      scannerTasks: [{
        scanner: 'fixture-failure',
        run: async () => {
          throw Object.assign(new Error(`Input rejected: token="${credential}"; unexpected credential ${credential}`), {code: 'ETIMEDOUT'});
        },
      }],
    });
    expect(result.errors).toMatchObject([{
      code: 'ETIMEDOUT', message: expect.stringContaining('token=<redacted>; unexpected credential <redacted>'),
    }]);
    for (const format of ['json', 'sarif'] as const) {
      const artifact = serializeScanResult(result, format, repository);
      expect(artifact).toContain('unexpected credential <redacted>');
      expectRedacted(artifact);
    }
    expect(serializeScanResult(result, 'json', repository)).toContain('ETIMEDOUT');
  });
});
