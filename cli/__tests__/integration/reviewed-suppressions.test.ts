import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Ajv from 'ajv';
import AjvDraft04 from 'ajv-draft-04';
import addFormats from 'ajv-formats';
import { CisaKevCatalogStore, CisaKevClient } from '../../src/core/cisa-kev';
import { collectPackageInventory } from '../../src/core/package-inventory';
import { applyReviewedSuppressions, loadReviewedSuppressions } from '../../src/core/reviewed-suppressions';
import type { GuardScanResultEnvelope } from '../../src/core/scan-engine';
import { VulnerabilitySnapshotStore } from '../../src/core/vulnerability-cache';

const cli = path.resolve(__dirname, '../../dist/index.js');
const schema = path.resolve(__dirname, '../../schemas');
const validateJson = addFormats(new Ajv({strict: true})).compile(require(path.join(schema, 'guardscan.scan.v1.schema.json')));
const validateSarif = addFormats(new AjvDraft04({strict: false})).compile(require(path.join(schema, 'sarif-schema-2.1.0.json')));
const values = ['4X86', '5Y97'].map(middle => ['AK', 'IA', 'ZQ7M', middle, 'KTP2', 'VJ9N'].join(''));
const forbidden = values.flatMap(value => [value, createHash('sha256').update(value).digest('hex')]);
const review = {reason: 'Reviewed temporary exception', expires: '2099-01-01', owner: 'fixture-owner'};
const secretRule = 'guardscan.secret.aws-access-key';
let scratch: string;
let repo: string;
let state: string;

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-suppressions-')));
  repo = path.join(scratch, 'repo');
  state = path.join(scratch, 'state');
  fs.mkdirSync(repo);
});

afterEach(() => fs.rmSync(scratch, {recursive: true, force: true}));

function run(command: string, args: string[], exit: number, format = 'json', ci = false): string {
  const output = path.join(scratch, `report.${format}`);
  const scanOptions = command === 'scan' ? ['--skip-tests', '--skip-perf', '--skip-mutation', '--skip-ai'] : [];
  const result = spawnSync(process.execPath, [
    cli, command, '--offline', '--format', format, '--output', output, ...scanOptions, ...args,
  ], {
    cwd: repo, timeout: 20_000, encoding: 'utf8',
    env: {...process.env, GUARDSCAN_HOME: state, GUARDSCAN_NO_TELEMETRY: 'true', CI: String(ci)},
  });
  expect(result.error).toBeUndefined();
  const report = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '';
  expect(forbidden.some(value => [report, result.stdout, result.stderr].some(text => text.includes(value)))).toBe(false);
  expect([report, result.stdout, result.stderr].some(text => text.includes(review.reason) || text.includes(review.owner))).toBe(false);
  const diagnostic = result.status === exit ? undefined : result.stderr + result.stdout + (format === 'json' && report
    ? JSON.stringify(JSON.parse(report).errors) : '');
  expect({status: result.status, diagnostic}).toEqual({status: exit, diagnostic: undefined});
  const validator = format === 'sarif' ? validateSarif : format === 'json' && command !== 'vuln' ? validateJson : undefined;
  if (validator) {expect({ok: validator(JSON.parse(report)), errors: validator.errors}).toEqual({ok: true, errors: null});}
  return report;
}

function security(args: string[], exit: number): GuardScanResultEnvelope {
  return JSON.parse(run('security', args, exit)) as GuardScanResultEnvelope;
}

function secret(variant = 0): void {
  fs.writeFileSync(path.join(repo, 'example.js'), `export const fixtureValue = "${values[variant]}";\n`);
}

function policy(entries: unknown[]): string {
  const directory = path.join(repo, '.guardscan');
  fs.mkdirSync(directory, {recursive: true});
  const file = path.join(directory, 'suppressions.yml');
  fs.writeFileSync(file, JSON.stringify({suppressions: entries}));
  return file;
}

function secretId(): string {
  const finding = security(['--suppressions'], 0).security.findings.find(finding => finding.ruleId === secretRule);
  expect(finding?.occurrenceIds).toHaveLength(1);
  return finding!.occurrenceIds![0];
}

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

describe('reviewed suppressions through the built CLI', () => {
  it('keeps the original findings visible and agrees across JSON, SARIF and Markdown', () => {
    secret();
    const id = secretId();
    const file = policy([{id, ...review}]);
    const original = security(['--fail-on', 'high'], 1);
    const report = security(['--suppressions', '--fail-on', 'high', '--max-findings', '0'], 0);
    expect(original.suppressions).toBeUndefined();
    expect(report.summary).toEqual(original.summary);
    expect(report.suppressions).toMatchObject({source: 'working-tree', status: 'complete', suppressed: 1});
    expect(report.security.findings).toContainEqual(expect.objectContaining({
      ruleId: secretRule, occurrenceIds: [id], suppression: {entries: [1]},
    }));
    expect(report.security.scanners.find(scanner => scanner.scanner === 'secrets')?.findings[0].suppression)
      .toEqual({entries: [1]});
    const sarif = JSON.parse(run('security', ['--suppressions'], 0, 'sarif')).runs[0];
    expect(sarif.results.filter((result: {suppressions?: unknown}) => result.suppressions)).toHaveLength(1);
    expect(sarif.results[0].suppressions).toEqual([{kind: 'external', properties: {entries: [1]}}]);
    expect(sarif.invocations[0].properties.suppressions).toEqual(report.suppressions);
    const markdown = run('security', ['--suppressions'], 0, 'markdown');
    expect(markdown).toContain('1 suppressed finding(s)');
    expect(markdown).toContain('**Suppressed by policy entries** 1');
    expect(markdown).toContain(id);
    expect(forbidden.some(value => fs.readFileSync(file, 'utf8').includes(value))).toBe(false);
  }, 30_000);

  it('reports expired entries and fails a same-mask credential rotation', () => {
    secret();
    const id = secretId();
    policy([{id, ...review, expires: '2020-01-01'}]);
    const expired = security(['--suppressions', '--fail-on', 'high'], 1);
    expect(expired.suppressions).toMatchObject({suppressed: 0, expired: [{entry: 1, expires: '2020-01-01'}]});
    policy([{id, ...review}]);
    secret(1);
    const rotated = security(['--suppressions', '--fail-on', 'high'], 1);
    expect(rotated.security.findings[0].fingerprint).toBe(expired.security.findings[0].fingerprint);
    expect(rotated.security.findings[0].occurrenceIds).not.toContain(id);
    expect(rotated.suppressions?.suppressed).toBe(0);
  }, 30_000);

  it('keeps working-tree edits out of trusted CI and reads only the commit policy for staged scans', () => {
    git('init', '-q');
    git('commit', '--allow-empty', '-qm', 'trusted empty policy');
    const base = git('rev-parse', 'HEAD');
    secret();
    const id = secretId();
    policy([{id, ...review}]);
    const denied = JSON.parse(run('security', ['--suppressions'], 2, 'json', true));
    expect(denied.errors).toContainEqual(expect.objectContaining({code: 'SUPPRESSIONS_INVALID'}));
    expect(security(['--ci', '--suppressions-ref', base], 1).suppressions)
      .toMatchObject({source: 'ref', commit: base, suppressed: 0});
    git('add', '-f', '--', '.guardscan/suppressions.yml');
    git('commit', '-qm', 'reviewed policy');
    const trusted = git('rev-parse', 'HEAD');
    policy([]);
    git('add', '--', 'example.js');
    expect(security(['--ci', '--suppressions-ref', trusted, '--staged'], 0).suppressions)
      .toMatchObject({commit: trusted, suppressed: 1});
    expect(security(['--ci', '--suppressions-ref', 'refs/heads/missing', '--allow-partial'], 2).suppressions)
      .toMatchObject({status: 'invalid', suppressed: 0});
  }, 30_000);

  it('fails closed on duplicates, malformed entries and broad secret selectors', () => {
    secret();
    const id = secretId();
    policy([{id, ...review}, {id, ...review}]);
    const duplicates = security(['--suppressions', '--allow-partial'], 2);
    expect(duplicates.errors[0].message).toContain('duplicates');
    expect(duplicates.suppressions).toMatchObject({status: 'invalid', suppressed: 0});
    policy([{ruleId: secretRule, path: 'example.js', ...review}]);
    expect(security(['--suppressions'], 2).errors[0].message).toContain('must use an occurrence ID');
    const file = policy([{id, ...review, expires: '2099-02-29'}]);
    expect(security(['--suppressions'], 2).errors[0].message).toContain('valid YYYY-MM-DD expiry');
    fs.writeFileSync(file, `suppressions: [${values[0]}\n`);
    const malformed = security(['--suppressions'], 2);
    expect(malformed.errors[0].message).toContain('not valid YAML');
    expect(malformed.security.findings).toHaveLength(1);
  }, 30_000);

  it('preserves baseline labels and surfaces required scanner failures with suppressed findings', () => {
    secret();
    const id = secretId();
    policy([{id, ...review}]);
    const baseline = path.join(scratch, 'baseline.json');
    run('scan', ['--write-baseline', baseline], 0);
    const result = JSON.parse(run('scan', ['--suppressions', '--baseline-file', baseline], 0)) as GuardScanResultEnvelope;
    expect(result.security.findings).toContainEqual(expect.objectContaining({
      ruleId: secretRule, baselineState: 'unchanged', suppression: {entries: [1]},
    }));
    const rules = path.join(repo, '.guardscan', 'rules');
    fs.mkdirSync(rules);
    fs.writeFileSync(path.join(rules, 'broken.yaml'), 'rules: [\n');
    const partial = JSON.parse(run('scan', ['--suppressions', '--require-rules', '--allow-partial'], 2)) as GuardScanResultEnvelope;
    expect(partial.suppressions?.suppressed).toBe(1);
    expect(partial.errors).toContainEqual(expect.objectContaining({scanner: 'custom-rules'}));
    expect(partial.policy.exitCode).toBe(2);
  }, 30_000);

  it('uses the same dependency occurrence ID in standalone vuln and comprehensive scan', () => {
    const dependency = 'guardscan-fixture-package';
    const advisory = 'CVE-2099-1234';
    const version = '1.0.0';
    const dependencies = {[dependency]: version};
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({name: 'fixture', version, dependencies}));
    fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({lockfileVersion: 3, packages: {
      '': {dependencies}, [`node_modules/${dependency}`]: {version, license: 'MIT'},
    }}));
    const inventory = collectPackageInventory(repo);
    expect(inventory.coordinates).toHaveLength(1);
    const cache = path.join(state, '.guardscan', 'cache', 'vulnerabilities');
    const store = new VulnerabilitySnapshotStore(cache);
    const snapshot = store.save(inventory, [{
      coordinate: inventory.coordinates[0],
      vulnerability: {
        id: advisory, modified: new Date().toISOString(), summary: 'Synthetic advisory',
        database_specific: {severity: 'HIGH'},
        affected: [{package: {ecosystem: 'npm', name: dependency}, versions: [version]}],
      },
    }], 'https://api.osv.dev');
    expect(snapshot.droppedMatches).toBe(0);
    new CisaKevCatalogStore(path.join(cache, 'cisa-kev')).save({
      title: 'Fixture catalog', catalogVersion: 'fixture', dateReleased: new Date().toISOString(),
      count: 0, vulnerabilities: [],
    }, new CisaKevClient().endpoint);
    const before = JSON.parse(run('vuln', ['--suppressions', '--fail-on', 'high'], 1));
    const id = before.ecosystems[0].vulnerabilities[0].occurrenceIds[0];
    policy([{ruleId: advisory, path: 'package-lock.json', ...review}]);
    const sarif = JSON.parse(run('vuln', ['--suppressions', '--max-vulnerabilities', '0'], 0, 'sarif')).runs[0];
    expect(sarif.results[0]).toMatchObject({
      ruleId: advisory, properties: {occurrenceIds: [id]}, suppressions: [{kind: 'external'}],
    });
    expect(sarif.invocations[0].properties.suppressions.suppressed).toBe(1);
    policy([{id, ...review}]);
    const json = JSON.parse(run('vuln', ['--suppressions', '--fail-on', 'high'], 0));
    expect(json.summary.vulnerabilities).toBe(1);
    expect(json.ecosystems[0].vulnerabilities[0].suppression).toEqual({entries: [1]});
    expect(run('vuln', ['--suppressions'], 0, 'table')).toContain('1 suppressed finding(s)');
    const combined = JSON.parse(run('scan', ['--cve', '--suppressions', '--fail-on', 'high'], 0)) as GuardScanResultEnvelope;
    expect(combined.security.findings).toContainEqual(expect.objectContaining({
      ruleId: advisory, occurrenceIds: [id], suppression: {entries: [1]},
    }));
    policy([{id, ...review}, {ruleId: advisory, path: 'package-lock.json', ...review}]);
    const conflict = JSON.parse(run('vuln', ['--suppressions', '--allow-partial'], 2));
    expect(conflict.errors[0].message).toContain('overlaps');
    expect(conflict.suppressions.suppressed).toBe(0);
  }, 30_000);

  it('requires every underlying occurrence and uses the UTC expiry date inclusively', () => {
    const id = 'a'.repeat(64);
    const other = 'b'.repeat(64);
    policy([{id, ...review, expires: '2026-11-28'}]);
    git('init', '-q');
    git('add', '-f', '--', '.guardscan/suppressions.yml');
    git('commit', '-qm', 'reviewed policy');
    const loaded = loadReviewedSuppressions(repo, {suppressionsRef: git('rev-parse', 'HEAD')}, new Date('2026-11-28T23:59:59Z'));
    const report = applyReviewedSuppressions(loaded!, [[id], [id, other]], ids => ({
      ids, ruleId: secretRule, file: 'example.js', requiresId: true,
    }));
    expect(report.summary).toMatchObject({suppressed: 1, expired: []});
    expect(report.findings[0].suppression).toEqual({entries: [1]});
    expect(report.findings[1].suppression).toBeUndefined();
  });
});
