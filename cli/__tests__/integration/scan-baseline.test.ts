import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import Ajv from 'ajv';
import AjvDraft04 from 'ajv-draft-04';
import addFormats from 'ajv-formats';
import type { GuardScanResultEnvelope } from '../../src/core/scan-engine';

const credentials = ['4X86', '5Y97', '6Z18'].map(middle => ['AK', 'IA', 'ZQ7M', middle, 'KTP2', 'VJ9N'].join(''));
const disallowedOutput = credentials.flatMap(value => [value, createHash('sha256').update(value).digest('hex')]);
const cli = path.resolve(__dirname, '../../dist/index.js');
const schema = path.resolve(__dirname, '../../schemas');
const validateJson = addFormats(new Ajv({strict: true})).compile(require(path.join(schema, 'guardscan.scan.v1.schema.json')));
const validateSarif = addFormats(new AjvDraft04({strict: false})).compile(require(path.join(schema, 'sarif-schema-2.1.0.json')));
let scratch: string;
let repo: string;

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-baseline-')));
  repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
});

afterEach(() => fs.rmSync(scratch, {recursive: true, force: true}));

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(message: string): string {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

function secret(file: string, variant = 0, prefix = ''): void {
  fs.writeFileSync(path.join(repo, file), `${prefix}export const fixtureValue = "${credentials[variant]}";\n`);
}

function scan(args: string[], status: number, format = 'json'): string {
  const output = path.join(scratch, `report.${format}`);
  const child = spawnSync(process.execPath, [
    cli, 'scan', '--offline', '--no-cve', '--skip-ai', '--skip-tests', '--skip-perf', '--skip-mutation',
    '--format', format, '--output', output, ...args,
  ], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 20_000,
    env: {...process.env, GUARDSCAN_HOME: path.join(scratch, 'state'), GUARDSCAN_NO_TELEMETRY: 'true'},
  });
  expect(child.error).toBeUndefined();
  expect({status: child.status, failure: child.status === status ? undefined : child.stderr + child.stdout})
    .toEqual({status, failure: undefined});
  const report = fs.readFileSync(output, 'utf8');
  expect(disallowedOutput.some(value => [report, child.stdout, child.stderr].some(output => output.includes(value))))
    .toBe(false);
  const validator = format === 'json' ? validateJson : format === 'sarif' ? validateSarif : undefined;
  if (validator) {
    expect({valid: validator(JSON.parse(report)), errors: validator.errors}).toEqual({valid: true, errors: null});
  }
  return report;
}

function jsonScan(args: string[], status: number): GuardScanResultEnvelope {
  return JSON.parse(scan(args, status)) as GuardScanResultEnvelope;
}

describe('report-only secrets comparison', () => {
  it('compares immutable Git snapshots, labels renames and repeats, and preserves full policy input', () => {
    git('init', '-q');
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'stable.js export-ignore\n');
    for (const name of ['stable', 'moved', 'rename', 'repeat', 'rotate', 'removed']) {
      secret(`${name}.js`, 0, `// ${name}\n`);
    }
    const baseCommit = commit('base');
    secret('moved.js', 0, '// moved\n\n');
    git('mv', 'rename.js', 'renamed.js');
    fs.appendFileSync(path.join(repo, 'repeat.js'), `export const repeatedValue = "${credentials[0]}";\n`);
    fs.copyFileSync(path.join(repo, 'stable.js'), path.join(repo, 'copy.js'));
    secret('rotate.js', 1, '// rotate\n');
    git('rm', 'removed.js');
    const headCommit = commit('head');
    secret('untracked.js');
    const normal = jsonScan(['--ci'], 1);
    expect(normal.baseline).toBeUndefined();
    const compared = jsonScan(['--ci', '--baseline-ref', baseCommit], 1);
    expect(compared.baseline).toEqual({
      mode: 'ref', scope: 'committed-secrets', status: 'complete', baseCommit, headCommit,
      counts: {new: 3, unchanged: 2, updated: 2, absent: 2},
    });
    const states = compared.security.findings.filter(f => f.baselineState).map(f => [f.file, f.line, f.baselineState]);
    expect(states).toEqual([
      ['copy.js', 2, 'new'], ['moved.js', 3, 'updated'], ['renamed.js', 2, 'updated'],
      ['repeat.js', 2, 'unchanged'], ['repeat.js', 3, 'new'], ['rotate.js', 2, 'new'], ['stable.js', 2, 'unchanged'],
    ]);
    expect(compared.security.findings.map(({baselineState, ...finding}) => finding)).toEqual(normal.security.findings);
    expect(compared.summary).toEqual(normal.summary);
    expect(compared.policy.exitCode).toBe(1);

    const sarif = JSON.parse(scan(['--ci', '--baseline-ref', baseCommit], 1, 'sarif')).runs[0] as {
      invocations: {properties: {baseline: unknown}}[]; results: {baselineState?: string}[];
    };
    expect(sarif.invocations[0].properties.baseline).toEqual(compared.baseline);
    expect(sarif.results.filter(result => result.baselineState === 'absent')).toHaveLength(2);
    expect(sarif.results.filter(result => result.baselineState === 'updated')).toHaveLength(2);
    expect(sarif.results).toHaveLength(normal.summary.total + 2);

    secret('rotate.js', 2, '// rotate\n');
    const dirty = jsonScan(['--baseline-ref', baseCommit], 0);
    expect(dirty.baseline).toEqual(compared.baseline);
    const dirtyRotation = dirty.security.findings.find(f => f.file === 'rotate.js');
    expect(dirtyRotation?.fingerprint).toEqual(compared.security.findings.find(f => f.file === 'rotate.js')?.fingerprint);
    expect(dirtyRotation?.baselineState).toBeUndefined();
    expect(scan(['--baseline-ref', baseCommit], 0, 'markdown')).toContain('**Baseline:** updated');
  }, 30_000);

  it('captures a redacted baseline without Git and reports an equal-mask replacement as new', () => {
    const file = path.join(scratch, 'trusted.json');
    secret('source.js');
    const captured = jsonScan(['--write-baseline', file], 0);
    expect(captured.baseline).toEqual({mode: 'capture', scope: 'working-tree-secrets', status: 'complete'});
    const artifact = fs.readFileSync(file, 'utf8');
    expect(disallowedOutput.some(value => artifact.includes(value))).toBe(false);
    expect(artifact).not.toContain('source.js');
    expect(JSON.parse(artifact).index.occurrences).toHaveLength(1);
    expect(jsonScan(['--write-baseline', file], 2).errors[0].message).toContain('already exists');
    expect(fs.readFileSync(file, 'utf8')).toBe(artifact);

    secret('source.js', 1);
    const compared = jsonScan(['--baseline-file', file], 0);
    expect(compared.baseline?.counts).toEqual({new: 1, unchanged: 0, updated: 0, absent: 1});
    expect(compared.security.findings[0].baselineState).toBe('new');
    const ordinaryReport = path.join(scratch, 'ordinary.json');
    fs.writeFileSync(ordinaryReport, JSON.stringify(compared));
    expect(jsonScan(['--baseline-file', ordinaryReport], 2).baseline?.status).toBe('incomplete');
    const stale = JSON.parse(artifact);
    stale.index.engineVersion = '0.0.0';
    fs.writeFileSync(file, JSON.stringify(stale));
    expect(jsonScan(['--baseline-file', file], 2).errors[0].message).toContain('engine-version');
    stale.index.engineVersion = JSON.parse(artifact).index.engineVersion;
    stale.index.rulesetDigest = '0'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(stale));
    expect(jsonScan(['--baseline-file', file], 2).errors[0].message).toContain('ruleset');
  }, 30_000);

  it('rejects repository-controlled baseline files and aliases while preserving head findings', () => {
    git('init', '-q');
    secret('source.js');
    const trusted = path.join(scratch, 'trusted.json');
    scan(['--write-baseline', trusted], 0);
    fs.copyFileSync(trusted, path.join(repo, 'edited.json'));
    const missingBase = jsonScan(['--baseline-file', 'edited.json', '--allow-partial', '--ci'], 2);
    expect(missingBase.baseline?.status).toBe('incomplete');
    expect(missingBase.errors).toContainEqual(expect.objectContaining({scanner: 'baseline', code: 'BASELINE_INCOMPLETE'}));
    expect(missingBase.security.findings).toContainEqual(expect.objectContaining({file: 'source.js'}));
    if (process.platform !== 'win32') {
      const alias = path.join(scratch, 'alias');
      fs.symlinkSync(repo, alias, 'dir');
      const report = jsonScan(['--baseline-file', path.join(alias, 'edited.json')], 2);
      expect(report.errors.find(error => error.scanner === 'baseline')?.message).toContain('outside');
      const linked = path.join(scratch, 'linked.json');
      fs.symlinkSync(path.join(repo, 'edited.json'), linked);
      expect(jsonScan(['--baseline-file', linked], 2).baseline?.status).toBe('incomplete');
    }
    fs.mkdirSync(path.join(repo, 'subdir'));
    repo = path.join(repo, 'subdir');
    expect(jsonScan(['--baseline-file', '../edited.json'], 2).baseline?.status).toBe('incomplete');
  }, 30_000);

  it('returns 2 for missing refs and shallow history, even when partial coverage is allowed', () => {
    git('init', '-q');
    secret('source.js');
    const base = commit('base');
    const missing = jsonScan(['--baseline-ref', 'refs/heads/missing', '--allow-partial'], 2);
    expect(missing.policy.exitCode).toBe(2);
    expect(missing.security.findings).toContainEqual(expect.objectContaining({file: 'source.js'}));
    const shallow = path.join(scratch, 'shallow');
    git('clone', '-q', '--depth=1', pathToFileURL(repo).href, shallow);
    repo = shallow;
    const report = jsonScan(['--baseline-ref', base, '--allow-partial'], 2);
    expect(report.errors.find(error => error.scanner === 'baseline')?.message).toContain('shallow');
  }, 30_000);

  it.each([
    ['Git LFS', 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 1\n'],
    ['2 MiB', 'a'.repeat(2 * 1024 * 1024 + 1)],
  ])('reports incomplete Git coverage for %s content', (label, content) => {
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'unsupported.dat'), content);
    const base = commit('base');
    git('rm', 'unsupported.dat');
    commit('head');
    const report = jsonScan(['--baseline-ref', base], 2);
    expect(report.errors.find(error => error.scanner === 'baseline')?.message).toContain(label);
  }, 30_000);

  it('reports an unsupported Git submodule in either comparison commit', () => {
    git('init', '-q');
    secret('source.js');
    const base = commit('base');
    git('update-index', '--add', '--cacheinfo', `160000,${base},submodule`);
    git('commit', '-qm', 'head');
    const report = jsonScan(['--baseline-ref', base, '--allow-partial'], 2);
    expect(report.errors.find(error => error.scanner === 'baseline')?.message).toContain('submodule');
    expect(report.security.findings).toContainEqual(expect.objectContaining({file: 'source.js'}));
  }, 30_000);
});
