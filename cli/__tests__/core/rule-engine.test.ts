import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Script } from 'node:vm';
import childProcess = require('child_process');
import { RuleEngine, ruleAppliesToFile } from '../../src/core/rule-engine';
import { createScanEnvelope, evaluateScanPolicy, ScanEngine } from '../../src/core/scan-engine';
import { rulesTestCommand } from '../../src/commands/rules-test';

const regexRule = [
  'id: example-style', 'name: Example style', 'description: Match the example marker',
  'severity: high', 'category: style', 'languages: [javascript]', 'patterns:',
  '  - type: regex', '    pattern: exampleMarker', '    exclude: [exampleMarkerAllowed]',
].join('\n');
const semgrepRule = [
  'id: example-structure', 'name: Example structure', 'description: Match the example call',
  'severity: low', 'category: style', 'languages: [javascript]', 'semgrep:', '  pattern: exampleMarker()',
].join('\n');

let root: string;
let dir: string;
let source: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-rules-')));
  dir = path.join(root, '.guardscan', 'rules');
  fs.mkdirSync(dir, {recursive: true});
  source = path.join(root, 'example.js');
  fs.writeFileSync(source, 'exampleMarker();\nexampleMarkerAllowed();\n');
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, {recursive: true, force: true});
});

it('reports invalid and unsupported rules while evaluating valid rules and reporting unreadable inputs', async () => {
  fs.writeFileSync(path.join(dir, 'a.yml'), regexRule);
  fs.writeFileSync(path.join(dir, 'b.yml'), regexRule.replace('example-style', 'bad').replace('pattern: exampleMarker', 'pattern: "["'));
  fs.writeFileSync(path.join(dir, 'c.yml'), regexRule.replace('example-style', 'ast-rule').replace('type: regex', 'type: ast'));
  fs.writeFileSync(path.join(dir, 'd.yml'), semgrepRule + '\n  pattern-inside: other()');
  const engine = new RuleEngine(false);
  expect(engine.loadRepositoryRules(root, true).map(issue => issue.code))
    .toEqual(['RULE_INVALID', 'RULE_UNSUPPORTED', 'RULE_UNSUPPORTED']);
  const result = await engine.runRules([source, path.join(root, 'unreadable.js')]);
  expect(result.violations).toMatchObject([{ruleId: 'example-style', line: 1}]);
  expect(result.errors).toMatchObject([{code: 'RULE_INPUT_UNREADABLE'}]);
});

it('reports a static regex runtime timeout and proceeds with other inputs', async () => {
  fs.writeFileSync(path.join(dir, 'rule.yml'), regexRule);
  const engine = new RuleEngine(false);
  expect(engine.loadRepositoryRules(root, true)).toEqual([]);
  const vm = jest.spyOn(Script.prototype, 'runInNewContext').mockImplementationOnce(() => {
    throw Object.assign(new Error('internal runtime detail'), {code: 'ERR_SCRIPT_EXECUTION_TIMEOUT'});
  });
  const result = await engine.runRules([source, source]);
  expect(vm.mock.calls[0][1]).toMatchObject({timeout: expect.any(Number)});
  expect(result.violations).toHaveLength(1);
  expect(result.errors).toMatchObject([{code: 'RULE_TIMEOUT'}]);
  expect(JSON.stringify(result.errors)).not.toContain('internal runtime detail');
});

it.each([
  ['ENOENT', 'SEMGREP_UNAVAILABLE'],
  ['ETIMEDOUT', 'SEMGREP_TIMEOUT'],
])('maps a Semgrep %s error to %s without echoing subprocess output', async (code, expected) => {
  fs.writeFileSync(path.join(dir, 'rule.yml'), semgrepRule);
  const engine = new RuleEngine(false);
  expect(engine.loadRepositoryRules(root, true)).toEqual([]);
  jest.spyOn(childProcess, 'execFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('subprocess detail'), {code});
  });
  const result = await engine.runRules([source]);
  expect(result.errors).toMatchObject([{code: expected}]);
  expect(JSON.stringify(result.errors)).not.toContain('subprocess detail');
});

it('preserves valid Semgrep results with partial coverage and rejects results outside selected inputs', async () => {
  fs.writeFileSync(path.join(dir, 'rule.yml'), semgrepRule);
  const engine = new RuleEngine(false);
  expect(engine.loadRepositoryRules(root, true)).toEqual([]);
  const exec = jest.spyOn(childProcess, 'execFileSync').mockReturnValueOnce(JSON.stringify({
    results: [
      {check_id: 'example-structure', path: source, start: {line: 1, col: 2}},
      {check_id: 'example-structure', path: path.join(root, 'other.js'), start: {line: 1, col: 2}},
    ],
    errors: [{message: 'sensitive subprocess state'}],
  }) as never);
  const result = await engine.runRules([source], undefined, {includeAutofix: false});
  expect(exec.mock.calls[0][1]).toEqual(expect.arrayContaining(['--metrics=off', '--disable-version-check', '--', source]));
  expect(result.violations).toMatchObject([{ruleId: 'example-structure', severity: 'low', file: source, line: 1}]);
  expect(result.errors?.map(issue => issue.code)).toEqual(['SEMGREP_FAILED', 'SEMGREP_INVALID_OUTPUT']);
  expect(JSON.stringify(result)).not.toContain('sensitive subprocess state');
});

it('keeps scans opt-in and applies required coverage and finding policy independently', async () => {
  fs.writeFileSync(path.join(dir, 'rule.yml'), regexRule);
  const engine = new ScanEngine();
  const args = {repoPath: root, files: [{path: source}], offline: true, includeVulnerabilities: false, includeGitHistory: false};
  const baseline = await engine.runSecurityScan(args);
  expect(baseline.scannerResults.some(scanner => scanner.scanner === 'custom-rules')).toBe(false);
  const enabled = await engine.runSecurityScan({...args, customRules: 'optional'});
  expect(evaluateScanPolicy(enabled, {failOn: 'high'}).exitCode).toBe(1);
  const ignored = path.join(root, 'filtered.js');
  fs.writeFileSync(ignored, 'const unrelated = true;');
  const filtered = await engine.runSecurityScan({...args, files: [{path: ignored}], customRules: 'optional'});
  expect(filtered.findings.some(finding => finding.ruleId === 'example-style')).toBe(false);
  fs.writeFileSync(path.join(dir, 'bad.yml'), 'invalid');
  const optional = await engine.runSecurityScan({...args, customRules: 'optional'});
  expect(createScanEnvelope(optional).security).toMatchObject({status: 'partial', scanners: expect.arrayContaining([
    expect.objectContaining({scanner: 'custom-rules', required: false, status: 'failed', error: {code: 'RULE_INVALID', message: expect.any(String), retryable: false}}),
  ])});
  expect(evaluateScanPolicy(optional).exitCode).toBe(2);
  expect(evaluateScanPolicy(optional, {allowPartial: true}).exitCode).toBe(0);
  const required = await engine.runSecurityScan({...args, customRules: 'required'});
  expect(evaluateScanPolicy(required, {allowPartial: true}).exitCode).toBe(2);
});

it('compares fixture expectations using file, line and rule identity', async () => {
  fs.writeFileSync(path.join(dir, 'rule.yml'), regexRule);
  const fixtures = path.join(root, 'fixtures');
  fs.mkdirSync(fixtures);
  const fixture = path.join(fixtures, 'example.js');
  const exitCode = process.exitCode;
  try {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
    fs.writeFileSync(fixture, '// guardscan: expect example-style\nexampleMarker();\n// guardscan: ok example-style\nbenign();\n');
    await rulesTestCommand(fixtures, {customRules: dir});
    expect(process.exitCode).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'another.yml'), regexRule.replace('example-style', 'another'));
    fs.writeFileSync(fixture, [
      '// guardscan: expect example-style', '// guardscan: expect another', 'exampleMarker();',
    ].join('\n'));
    await rulesTestCommand(fixtures, {customRules: dir});
    expect(process.exitCode).toBeUndefined();
    fs.unlinkSync(path.join(dir, 'another.yml'));
    fs.writeFileSync(fixture, '// guardscan: expect example-style\nbenign();\n// guardscan: ok example-style\nexampleMarker();\n');
    await rulesTestCommand(fixtures, {customRules: dir});
    expect(process.exitCode).toBe(1);
    expect(error.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([
      'Missed example-style at "example.js":2', 'Unexpected example-style at "example.js":4',
    ]));
    fs.writeFileSync(fixture, '// guardscan: expect example-style\n');
    await rulesTestCommand(fixtures, {customRules: dir});
    expect(process.exitCode).toBe(2);
  } finally {
    process.exitCode = exitCode;
  }
});

it('keeps an exact regex finding cap complete only when it leaves no Semgrep work', async () => {
  fs.writeFileSync(path.join(dir, 'regex.yml'), regexRule);
  fs.writeFileSync(source, 'exampleMarker();\n'.repeat(10_000));
  const engine = new RuleEngine(false);
  expect(engine.loadRepositoryRules(root, true)).toEqual([]);
  const exact = await engine.runRules([source]);
  expect(exact.violations).toHaveLength(10_000);
  expect(exact.errors).toBeUndefined();
  fs.writeFileSync(path.join(dir, 'semgrep.yml'), semgrepRule);
  expect(engine.loadRepositoryRules(root, true)).toEqual([]);
  const exec = jest.spyOn(childProcess, 'execFileSync');
  const partial = await engine.runRules([source]);
  expect(partial.violations).toHaveLength(10_000);
  expect(partial.errors).toMatchObject([{code: 'RULE_LIMIT'}]);
  expect(exec).not.toHaveBeenCalled();
});

it('scans escaped text and skips actual NUL bytes', async () => {
  fs.writeFileSync(path.join(dir, 'rule.yml'), regexRule);
  fs.writeFileSync(source, 'exampleMarker();\nconst text = "\\0";\n');
  const binary = path.join(root, 'binary.js');
  fs.writeFileSync(binary, 'exampleMarker();\n\0');
  const engine = new RuleEngine(false);
  expect(engine.loadRepositoryRules(root, true)).toEqual([]);
  expect((await engine.runRules([source, binary])).violations).toMatchObject([{file: source, line: 1}]);
});

it('keeps Semgrep suggestions manual and the digest independent of eligible inputs', async () => {
  fs.writeFileSync(path.join(dir, 'rule.yml'), semgrepRule +
    '\nautofix:\n  type: replace\n  replacement: other()\n');
  const engine = new RuleEngine(false);
  expect(engine.loadRepositoryRules(root, true)).toEqual([]);
  const empty = await engine.runRules([]);
  expect(empty.errors).toBeUndefined();
  const digest = engine.ruleSetVersion();
  jest.spyOn(childProcess, 'execFileSync').mockReturnValueOnce(JSON.stringify({
    version: '1.0.0', results: [
      {check_id: 'example-structure', path: source, start: {line: 1, col: 2}, extra: {fix: 'other()'}},
    ],
  }) as never);
  const before = fs.readFileSync(source, 'utf8');
  const result = await engine.runRules([source]);
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0].autofix).toBeUndefined();
  await expect(engine.applyAutofixes(result.violations)).resolves.toBe(0);
  expect(fs.readFileSync(source, 'utf8')).toBe(before);
  expect(engine.ruleSetVersion()).toBe(digest);
});

it('reports skipped and inapplicable negative fixtures as incomplete', async () => {
  fs.writeFileSync(path.join(dir, 'regex.yml'), regexRule);
  fs.writeFileSync(path.join(dir, 'semgrep.yml'), semgrepRule);
  const fixtures = path.join(root, 'fixtures');
  fs.mkdirSync(fixtures);
  const negative = path.join(fixtures, 'ok.js');
  fs.writeFileSync(negative, '// guardscan: ok example-structure\nconst valid = true;\n');
  fs.writeFileSync(path.join(fixtures, 'ok.py'), '# guardscan: ok example-style\nvalid = True\n');
  fs.mkdirSync(path.join(fixtures, 'vendor'));
  const exitCode = process.exitCode;
  try {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(childProcess, 'execFileSync').mockReturnValueOnce(JSON.stringify({results: [], paths: {scanned: []}}) as never);
    await rulesTestCommand(fixtures, {customRules: dir});
    expect(process.exitCode).toBe(2);
    expect(error.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([
      expect.stringContaining('excluded subdirectories'), expect.stringContaining('does not apply'),
      expect.stringContaining('Semgrep did not report scanning all annotated fixtures'),
    ]));
  } finally {
    process.exitCode = exitCode;
  }
});

describe('ruleAppliesToFile', () => {
  const rule = (languages: string[]) => ({languages}) as Parameters<typeof ruleAppliesToFile>[0];

  it('maps Semgrep languages to their file extensions', () => {
    expect(ruleAppliesToFile(rule(['yaml']), 'ok.yml', true)).toBe(true);
    expect(ruleAppliesToFile(rule(['yaml']), 'ok.yaml', true)).toBe(true);
    expect(ruleAppliesToFile(rule(['bash']), 'run.sh', true)).toBe(true);
    expect(ruleAppliesToFile(rule(['yaml']), 'bad.js', true)).toBe(false);
    expect(ruleAppliesToFile(rule(['javascript']), 'bad.yml', true)).toBe(false);
  });
});

describe('missing custom rules directory', () => {
  it('names the missing directory when rules are required and stays silent when optional', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'no-rules-'));
    try {
      const engine = new RuleEngine(false);
      expect(engine.loadRepositoryRules(root, true)).toEqual([
        {code: 'RULE_INPUT_UNREADABLE', message: 'No custom rules directory found at .guardscan/rules.'},
      ]);
      expect(engine.loadRepositoryRules(root)).toEqual([]);
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  });
});
