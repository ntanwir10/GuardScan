import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dependencyScanner, DependencyScanResult, DependencyVulnerability } from '../../src/core/dependency-scanner';
import { compareFindingOccurrences, findingOccurrences, OCCURRENCE_VERSION } from '../../src/core/finding-occurrence';
import { ScanEngine, serializeScanResult } from '../../src/core/scan-engine';

let root: string;
const engine = new ScanEngine();

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-occurrences-')));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, {recursive: true, force: true});
});

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const finding = (file: string, line: number, description = 'Example finding') => ({
  file, line, description, category: 'Example', ruleId: 'example.rule', severity: 'low' as const,
});
const mockScan = (findings: ReturnType<typeof finding>[]) => engine.runSecurityScan({
  repoPath: root, files: [], offline: true, scannerTasks: [{scanner: 'example', run: async () => findings}],
});
const workingTree = () => engine.runSecurityScan({
  repoPath: root, offline: true, includeGitHistory: false, includeVulnerabilities: false,
});

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=.git/no-hooks', ...args], {cwd: root, encoding: 'utf8'}).trim();
}

it('keeps line-independent identities and leaves the v1 finding and SARIF fingerprint untouched', async () => {
  const before = await mockScan([finding('sample.js', 1, 'Second detail'), finding('sample.js', 1, 'First detail')]);
  const after = await mockScan([finding('sample.js', 6, 'First detail'), finding('sample.js', 6, 'Second detail')]);
  expect(before.findings.map(entry => entry.fingerprint).sort()).toEqual([
    hash(['example.rule', 'sample.js', '1', 'second detail'].join('\0')),
    hash(['example.rule', 'sample.js', '1', 'first detail'].join('\0')),
  ].sort());
  const a = findingOccurrences(before);
  const b = findingOccurrences(after);
  expect(a.version).toBe(OCCURRENCE_VERSION);
  expect(compareFindingOccurrences(a, b)).toEqual({
    status: 'compatible', unchanged: a.occurrences.map(entry => entry.id), added: [], removed: [],
  });
  expect(a.occurrences.map(entry => entry.fingerprints[0]).sort())
    .not.toEqual(b.occurrences.map(entry => entry.fingerprints[0]).sort());
  const json = serializeScanResult(before, 'json', root);
  const sarif = serializeScanResult(before, 'sarif', root);
  expect(JSON.parse(sarif).runs[0].results[0].partialFingerprints).toEqual({
    'guardscanFinding/v1': before.findings[0].fingerprint,
  });
  for (const {id} of a.occurrences) {
    expect(json).not.toContain(id);
    expect(sarif).not.toContain(id);
  }
});

it('uses a Git-proven rename and still detects copies to another path or line', async () => {
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'before.js'), 'const fixture = true;\n');
  git('add', 'before.js');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture');
  git('mv', 'before.js', 'after.js');
  const [status, oldPath, newPath] = git('diff', '--cached', '--name-status', '-M').split('\t');
  expect(status).toBe('R100');
  const before = await mockScan([finding(oldPath, 2)]);
  const after = await mockScan([finding(newPath, 4), finding(newPath, 7), finding('copy.js', 4)]);
  const mapped = findingOccurrences(before, new Map([[oldPath, newPath]]));
  const comparison = compareFindingOccurrences(mapped, findingOccurrences(after));
  expect(comparison).toMatchObject({
    status: 'compatible', unchanged: mapped.occurrences.map(entry => entry.id), added: expect.any(Array), removed: [],
  });
  expect(comparison.status === 'compatible' && comparison.added).toHaveLength(2);
  expect(findingOccurrences(before).occurrences[0].id).not.toBe(mapped.occurrences[0].id);
  expect(() => findingOccurrences(after, new Map([[newPath, 'copy.js']]))).toThrow('distinct repository paths');
});

it.each(['working tree', 'staged'] as const)('distinguishes credentials with the same legacy mask in the %s', async mode => {
  const file = path.join(root, 'example.js');
  const original = 'AKIA' + 'A'.repeat(16);
  const replacement = 'AKIA' + 'A'.repeat(5) + 'Z' + 'A'.repeat(10);
  if (mode === 'staged') {git('init', '-q');}
  async function scan(values: string[], leadingLines = 0) {
    fs.writeFileSync(file, '\n'.repeat(leadingLines) + 'const fixture = ' + JSON.stringify(values) + ';\n');
    if (mode === 'working tree') {return workingTree();}
    git('add', 'example.js');
    return engine.runSecurityScan({repoPath: root, staged: true, offline: true});
  }
  const before = await scan([original]);
  const moved = await scan([original], 2);
  const after = await scan([replacement]);
  const both = await scan([original, replacement]);
  const a = findingOccurrences(before);
  const b = findingOccurrences(after);
  expect(compareFindingOccurrences(a, findingOccurrences(moved))).toMatchObject({
    status: 'compatible', unchanged: a.occurrences.map(entry => entry.id), added: [], removed: [],
  });
  const first = compareFindingOccurrences(a, b);
  expect(first).toMatchObject({status: 'compatible', unchanged: [], added: b.occurrences.map(entry => entry.id)});
  expect(first.status === 'compatible' && first.removed).toHaveLength(1);
  expect(compareFindingOccurrences(a, findingOccurrences(both))).toMatchObject({
    status: 'compatible', unchanged: a.occurrences.map(entry => entry.id), added: b.occurrences.map(entry => entry.id), removed: [],
  });
  expect(both.findings).toHaveLength(1);
  expect(before.findings[0].fingerprint).toBe(after.findings[0].fingerprint);
  const artifact = JSON.stringify([findingOccurrences(both), serializeScanResult(both, 'json', root)]);
  for (const secret of [original, replacement]) {
    expect(artifact).not.toContain(secret);
    expect(artifact).not.toContain(hash(secret));
  }
});

it('matches an advisory by exact package coordinate across lockfile moves and groups its v1 aliases', async () => {
  function result(coordinateVersion: string, ...lockfiles: string[]): DependencyScanResult {
    const vulnerabilities: DependencyVulnerability[] = lockfiles.map(lockfilePath => ({
      package: 'fixture-dependency', version: coordinateVersion, canonicalId: 'OSV-FIXTURE', ecosystem: 'npm',
      osvEcosystem: 'npm', severity: 'low', title: 'Example advisory', recommendation: 'Review the example advisory',
      lockfilePath, fingerprint: hash(['OSV-FIXTURE', coordinateVersion, lockfilePath].join('\0')),
    } as DependencyVulnerability));
    return {status: 'complete', ecosystem: 'npm', vulnerabilities} as DependencyScanResult;
  }
  jest.spyOn(dependencyScanner, 'scan')
    .mockResolvedValueOnce([result('1.0.0', 'one/package-lock.json')])
    .mockResolvedValueOnce([result('1.0.0', 'two/package-lock.json', 'three/package-lock.json')])
    .mockResolvedValueOnce([result('2.0.0', 'two/package-lock.json')]);
  const scan = () => engine.runSecurityScan({repoPath: root, files: [], offline: true, includeGitHistory: false});
  const before = findingOccurrences(await scan());
  const copied = findingOccurrences(await scan());
  const upgraded = findingOccurrences(await scan());
  expect(copied.occurrences).toHaveLength(1);
  expect(copied.occurrences[0].fingerprints).toHaveLength(2);
  expect(compareFindingOccurrences(before, copied)).toMatchObject({status: 'compatible', added: [], removed: []});
  expect(compareFindingOccurrences(copied, upgraded)).toMatchObject({
    status: 'compatible', added: [upgraded.occurrences[0].id], removed: [copied.occurrences[0].id],
  });
});

it('rejects rule, engine and identity version changes and incomplete scanner coverage', async () => {
  const source = path.join(root, 'example.js');
  fs.writeFileSync(source, 'exampleMarker();\n');
  const dir = path.join(root, '.guardscan', 'rules');
  fs.mkdirSync(dir, {recursive: true});
  const rule = path.join(dir, 'example.yml');
  const yaml = 'id: example\nname: Fixture\nseverity: low\ncategory: style\npatterns:\n  - type: regex\n    pattern: exampleMarker\n';
  const scan = () => engine.runSecurityScan({
    repoPath: root, files: [{path: source}], offline: true, includeVulnerabilities: false,
    includeGitHistory: false, customRules: 'optional',
  });
  fs.writeFileSync(rule, yaml);
  const before = findingOccurrences(await scan());
  fs.writeFileSync(rule, yaml.replace('exampleMarker', 'exampleMarke[r]'));
  const after = findingOccurrences(await scan());
  expect(compareFindingOccurrences(before, after)).toEqual({status: 'incompatible', reason: 'ruleset'});
  expect(compareFindingOccurrences(before, {...before, engineVersion: 'different'}))
    .toEqual({status: 'incompatible', reason: 'engine-version'});
  expect(compareFindingOccurrences(before, {...before, version: 'occurrence/v3'}))
    .toEqual({status: 'incompatible', reason: 'identity-version'});
  fs.writeFileSync(rule, '[');
  expect(compareFindingOccurrences(before, findingOccurrences(await scan())))
    .toEqual({status: 'incompatible', reason: 'incomplete-coverage'});
});

it('does not renumber a finding when a different description appears earlier for the same rule', async () => {
  const before = findingOccurrences(await mockScan([finding('example.js', 8)]));
  const after = findingOccurrences(await mockScan([finding('example.js', 2, 'Another detail'), finding('example.js', 8)]));
  expect(compareFindingOccurrences(before, after)).toMatchObject({
    status: 'compatible', unchanged: [before.occurrences[0].id], removed: [],
  });
});

it.each(['pem', 'gcp'])('binds %s identities to the actual credential while retaining v1 fingerprints', async kind => {
  const filename = kind === 'pem' ? 'fixture.pem' : 'fixture.json';
  function text(payload: string): string {
    return kind === 'pem' ? [
      ['-----BEGIN', ' PRIVATE KEY-----'].join(''), payload, ['-----END', ' PRIVATE KEY-----'].join(''), '',
    ].join('\n') : JSON.stringify({type: 'service_account', private_key: payload});
  }
  const content = path.join(root, filename);
  fs.writeFileSync(content, text('Rml4dHVyZQ'));
  const first = await workingTree();
  fs.writeFileSync(content, text('RXhhbXBsZQ'));
  const second = await workingTree();
  const a = findingOccurrences(first);
  const b = findingOccurrences(second);
  expect(a.occurrences).toHaveLength(1);
  expect(b.occurrences).toHaveLength(1);
  expect(first.findings[0].fingerprint).toBe(second.findings[0].fingerprint);
  expect(compareFindingOccurrences(a, b)).toEqual({
    status: 'compatible', unchanged: [], added: [b.occurrences[0].id], removed: [a.occurrences[0].id],
  });
  expect(serializeScanResult(second, 'json', root)).not.toContain('RXhhbXBsZQ');
  fs.writeFileSync(content, text('').split('\n')[0]);
  const markerOnly = await workingTree();
  expect(markerOnly.findings).toHaveLength(1);
  expect(findingOccurrences(markerOnly)).toMatchObject({complete: false, occurrences: []});
});
