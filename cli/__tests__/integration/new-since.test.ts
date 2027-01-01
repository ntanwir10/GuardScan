// Runs the built CLI to check `--new-since`, the opt-in scanners and the severity of findings in test files.
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { CisaKevCatalogStore, CisaKevClient } from '../../src/core/cisa-kev';
import { collectPackageInventory } from '../../src/core/package-inventory';
import type { GuardScanResultEnvelope } from '../../src/core/scan-engine';
import { VulnerabilitySnapshotStore } from '../../src/core/vulnerability-cache';

const cli = path.resolve(__dirname, '../../dist/index.js');
const validateJson = addFormats(new Ajv({strict: true}))
  .compile(require(path.resolve(__dirname, '../../schemas/guardscan.scan.v1.schema.json')));
const keys = ['4X86', '5Y97'].map(middle => ['AK', 'IA', 'ZQ7M', middle, 'KTP2', 'VJ9N'].join(''));
const EVAL = 'ev' + 'al(input);\n';
let scratch: string;
let repo: string;

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-new-since-')));
  repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
});

afterEach(() => fs.rmSync(scratch, {recursive: true, force: true}));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(repo, file)), {recursive: true});
  fs.writeFileSync(path.join(repo, file), content);
}

function commit(message: string): string {
  git(repo, 'add', '-f', '.');
  git(repo, 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}

function run(args: string[], cwd = repo, env: Record<string, string> = {}): {status: number | null; text: string; report: GuardScanResultEnvelope} {
  const output = path.join(scratch, 'report.json');
  fs.rmSync(output, {force: true});
  const child = spawnSync(process.execPath, [cli, ...args, '--offline', ...(args.includes('--cve') ? [] : ['--no-cve']), '--format', 'json', '--output', output], {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: {...process.env, GUARDSCAN_HOME: path.join(scratch, 'state'), GUARDSCAN_NO_TELEMETRY: 'true', ...env},
  });
  const report = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) as GuardScanResultEnvelope : undefined;
  if (report) {expect({valid: validateJson(report), errors: validateJson.errors}).toEqual({valid: true, errors: null});}
  return {status: child.status, text: child.stdout + child.stderr, report: report!};
}

const added = (report: GuardScanResultEnvelope): string[] => [...new Set(report.security.findings
  .filter(finding => finding.baselineState === 'new').map(finding => `${finding.file}:${finding.line}`))].sort();
const temporaryCopies = (): string[] => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('guardscan-base-'));

it.each(['security', 'scan'])('%s fails only on findings added since the base commit', command => {
  write('.gitignore', 'ignored/\n');
  write('old.js', EVAL);
  write('ignored/tracked.js', EVAL);
  write('moved.js', `// long enough to be detected as a rename\n${'// filler\n'.repeat(20)}${EVAL}`);
  write('key.env', `AWS=${keys[0]}\n`);
  const base = commit('base');
  write('old.js', `\n\n// shifted\n${EVAL}`);
  git(repo, 'mv', 'moved.js', 'renamed.js');
  commit('no new problem');

  expect(run([command, '--ci']).status).toBe(1);
  const clean = run([command, '--ci', '--new-since', base]);
  expect({status: clean.status, added: added(clean.report)}).toEqual({status: 0, added: []});
  expect(clean.report.baseline).toMatchObject({mode: 'new-since', scope: 'all-findings', baseCommit: base, counts: {new: 0}});
  expect(clean.report.summary.high).toBeGreaterThan(0);

  write('old.js', `\n\n// shifted\n${EVAL}const other = ${EVAL}`);
  write('key.env', `AWS=${keys[1]}\n`);
  commit('two new problems');
  const dirty = run([command, '--ci', '--new-since', base]);
  expect(dirty.status).toBe(1);
  expect(added(dirty.report).filter(location => !location.startsWith('commit:'))).toEqual(['key.env:1', 'old.js:5']);
  // The rotated key is in a commit this change adds, so history reports it too.
  expect(added(dirty.report).some(location => location.startsWith('commit:'))).toBe(true);
  expect(dirty.report.policy.reasons.join()).toMatch(/new finding\(s\) at or above high/);
}, 120_000);

it('compares with the merge base, so work merged to the base branch meanwhile is not reported', () => {
  write('a.js', EVAL);
  commit('base');
  git(repo, 'checkout', '-qb', 'feature');
  write('b.js', 'export const b = 1;\n');
  commit('feature');
  git(repo, 'checkout', '-q', 'main');
  write('a.js', 'export const fixed = 1;\n');
  commit('fix on main');
  git(repo, 'checkout', '-q', 'feature');
  const result = run(['security', '--ci', '--new-since', 'main']);
  expect({status: result.status, added: added(result.report)}).toEqual({status: 0, added: []});
}, 60_000);

it('works from a shallow clone and from a subdirectory', () => {
  write('app/a.js', EVAL);
  write('app/key.env', `AWS=${keys[0]}\n`);
  const base = commit('base');
  write('app/b.js', 'export const b = 1;\n');
  const head = commit('head');
  const clone = path.join(scratch, 'clone');
  fs.mkdirSync(clone);
  git(repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(clone, 'init', '-q');
  git(clone, 'remote', 'add', 'origin', pathToFileURL(repo).href);
  for (const sha of [head, base]) {git(clone, 'fetch', '-q', '--depth=1', 'origin', sha);}
  git(clone, 'checkout', '-q', head);
  for (const directory of [clone, path.join(clone, 'app')]) {
    const result = run(['security', '--ci', '--new-since', base], directory);
    expect({status: result.status, added: added(result.report)}).toEqual({status: 0, added: []});
  }
}, 60_000);

it('stops with exit 2 when there is no base to compare with, and removes its copy', () => {
  write('a.js', EVAL);
  const base = commit('base');
  const before = temporaryCopies();
  run(['security', '--new-since', base]);
  const missing = run(['security', '--ci', '--new-since', 'no-such-ref']);
  expect(missing.status).toBe(2);
  expect(missing.report).toBeUndefined();
  expect(missing.text).toContain('Fetch the base ref');
  expect(run(['security', '--staged', '--new-since', base]).status).toBe(2);
  expect(run(['scan', '--baseline-ref', base, '--new-since', base]).status).toBe(2);
  expect(temporaryCopies()).toEqual(before);
}, 60_000);

it('runs the API and compliance checks only on request and says when they did not run', () => {
  write('config.ts', 'const password = "secret-value";\nconsole.log("password", password);\n');
  const statuses = (report: GuardScanResultEnvelope): (string | undefined)[] => ['api', 'compliance']
    .map(name => report.security.scanners.find(scanner => scanner.scanner === name)?.status);
  const normal = run(['security']);
  expect(statuses(normal.report)).toEqual(['skipped', 'skipped']);
  expect(normal.report.security.status).toBe('complete');
  expect(normal.text).toContain('Not run: API checks (--api), compliance hints (--compliance)');
  const full = run(['security', '--api', '--compliance']);
  expect(statuses(full.report)).toEqual(['succeeded', 'succeeded']);
  expect(full.text).not.toContain('Not run:');
  expect(statuses(run(['scan', '--compliance']).report)).toEqual(['skipped', 'succeeded']);
}, 60_000);

it('lowers heuristic findings in tests, but never a recognised key', () => {
  write('tests/a.test.js', EVAL);
  expect(run(['security', '--ci']).status).toBe(0);
  expect(run(['security', '--ci', '--full-test-severity']).status).toBe(1);
  write('tests/a.test.js', `const key = "${keys[0]}";\n`);
  expect(run(['security', '--ci']).status).toBe(1);
}, 60_000);

it('ignores old secrets beside a changed line in history, and lowers guesses in test files there', () => {
  const guess = ['qX7', 'vN2pL9', 'sRt4WzB8', 'kYh3MdF6', 'cJg5TnA1'].join('');
  const marker = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
  write('src/key.js', `export const a = 1;\nexport const pem = "${marker}";\n`);
  const base = commit('base');
  write('src/key.js', `export const a = 2;\nexport const pem = "${marker}";\n`);
  write('tests/a.test.js', `export const value = "${guess}";\n`);
  commit('edit beside the key, and a guess in a test');
  const {status, report} = run(['security', '--ci', '--new-since', base]);
  const history = report.security.findings.filter(finding => finding.file.startsWith('commit:') && finding.metadata?.historyFile === 'src/key.js');
  expect(history.map(finding => [finding.baselineState, finding.metadata?.historyLineAdded]))
    .toEqual(expect.arrayContaining([['unchanged', false]]));
  const guesses = report.security.findings.filter(finding => finding.metadata?.historyFile === 'tests/a.test.js');
  expect(guesses.length).toBeGreaterThan(0);
  expect(guesses.every(finding => finding.severity === 'low')).toBe(true);
  expect(status).toBe(0);
}, 60_000);

it('does not let added content pass for a diff header', () => {
  write('a.txt', 'one\n');
  const base = commit('base');
  write('a.txt', `one\n++ b/tests/fake.test.js\nAWS=${keys[0]}\n`);
  commit('header-like line');
  const {report} = run(['security', '--new-since', base]);
  expect(report.security.findings.filter(finding => finding.file.startsWith('commit:')).map(finding => finding.metadata?.historyFile))
    .toEqual(expect.arrayContaining(['a.txt']));
  expect(report.security.findings.some(finding => finding.metadata?.historyFile === 'tests/fake.test.js')).toBe(false);
}, 60_000);

it('reports a private key that was rotated and then deleted, although its first line never changed', () => {
  const pem = (fill: string): string => {
    const label = ['RSA', 'PRIVATE KEY-----'].join(' ');
    return `-----BEGIN ${label}\n${`${fill.repeat(64)}\n`.repeat(3)}-----END ${label}\n`;
  };
  write('server.pem', pem('A'));
  const base = commit('base');
  write('server.pem', pem('B'));
  const rotated = commit('rotate').slice(0, 8);
  git(repo, 'rm', '-q', 'server.pem');
  const deleted = commit('delete').slice(0, 8);
  const {status, report} = run(['security', '--ci', '--new-since', base]);
  const states = Object.fromEntries(report.security.findings
    .filter(finding => finding.ruleId === 'guardscan.secret.private-key').map(finding => [finding.file, finding.baselineState]));
  expect(states).toMatchObject({[`commit:${rotated}`]: 'new', [`commit:${deleted}`]: 'unchanged'});
  expect(status).toBe(1);
}, 60_000);

it.each(['security', 'scan'])('%s counts only vulnerable packages the change adds, offline and without storing the base', command => {
  const install = (...names: string[]): void => {
    const dependencies = Object.fromEntries(names.map(name => [name, '1.0.0']));
    write('package.json', JSON.stringify({name: 'fixture', version: '1.0.0', dependencies}));
    write('package-lock.json', JSON.stringify({lockfileVersion: 3, packages: {
      '': {dependencies}, ...Object.fromEntries(names.map(name => [`node_modules/${name}`, {version: '1.0.0', license: 'MIT'}])),
    }}));
  };
  const cache = path.join(scratch, 'state', '.guardscan', 'cache', 'vulnerabilities');
  const snapshot = (): void => {
    const inventory = collectPackageInventory(repo);
    new VulnerabilitySnapshotStore(cache).save(inventory, inventory.coordinates.map(coordinate => ({
      coordinate, vulnerability: {
        id: `CVE-2099-${coordinate.name === 'old-package' ? '0001' : '0002'}`, modified: new Date().toISOString(),
        summary: 'Synthetic advisory', database_specific: {severity: 'HIGH'},
        affected: [{package: {ecosystem: 'npm', name: coordinate.name}, versions: ['1.0.0']}],
      },
    })), 'https://api.osv.dev');
  };
  new CisaKevCatalogStore(path.join(cache, 'cisa-kev')).save({
    title: 'Fixture', catalogVersion: 'fixture', dateReleased: new Date().toISOString(), count: 0, vulnerabilities: [],
  }, new CisaKevClient().endpoint);
  install('old-package');
  const base = commit('base');
  write('readme.md', 'change\n');
  commit('unrelated');
  snapshot();
  const stored = fs.readdirSync(cache).sort();
  const states = (report: GuardScanResultEnvelope): Record<string, string | undefined> => Object.fromEntries(report.security.findings
    .filter(finding => finding.ruleId.startsWith('CVE-')).map(finding => [finding.ruleId, finding.baselineState]));
  const same = run([command, '--ci', '--cve', '--new-since', base]);
  expect({status: same.status, states: states(same.report)}).toEqual({status: 0, states: {'CVE-2099-0001': 'unchanged'}});
  expect(fs.readdirSync(cache).sort()).toEqual(stored);

  install('old-package', 'new-package');
  commit('add a vulnerable package');
  snapshot();
  const added = run([command, '--ci', '--cve', '--new-since', base]);
  expect({status: added.status, states: states(added.report)})
    .toEqual({status: 1, states: {'CVE-2099-0001': 'unchanged', 'CVE-2099-0002': 'new'}});
}, 60_000);

it('applies --files to the base by name, for absolute patterns and renamed files', () => {
  const body = `${'// filler\n'.repeat(20)}${EVAL}`;
  write('old.js', body);
  write('other.js', EVAL);
  const base = commit('base');
  git(repo, 'mv', 'old.js', 'new.js');
  commit('rename');
  for (const pattern of ['new.js', path.join(repo, 'new.js'), path.join(repo, 'other.js')]) {
    const result = run(['security', '--ci', '--new-since', base, '--files', pattern]);
    expect({pattern, status: result.status, added: added(result.report)}).toEqual({pattern, status: 0, added: []});
    expect(result.report.summary.high).toBeGreaterThan(0);
  }
  write('new.js', `${body}const again = ${EVAL}`);
  expect(run(['security', '--ci', '--new-since', base, '--files', path.join(repo, 'new.js')]).status).toBe(1);
}, 60_000);

it('tells an unchanged private key inside a string from a rotated one', () => {
  const label = ['RSA', 'PRIVATE KEY-----'].join(' ');
  const source = (fill: string, note: string): string =>
    `// ${note}\nexport const pem = \`-----BEGIN ${label}\n${`${fill.repeat(64)}\n`.repeat(3)}-----END ${label}\`;\n`;
  write('key.js', source('A', 'one'));
  const base = commit('base');
  const states = (): (string | undefined)[] => run(['security', '--new-since', base]).report.security.findings
    .filter(finding => finding.file === 'key.js' && finding.ruleId === 'guardscan.secret.private-key').map(finding => finding.baselineState);
  write('key.js', `\n${source('A', 'two')}`);
  expect(states()).toEqual(['unchanged']);
  write('key.js', source('B', 'one'));
  expect(states()).toEqual(['new']);
}, 60_000);

it('does not report old credentials as added by the oldest commit of a shallow clone', () => {
  const account = (project: string, type = 'service_account'): string =>
    JSON.stringify({type, project_id: project, client_email: 'a@example.test'}, null, 2);
  const label = ['RSA', 'PRIVATE KEY-----'].join(' ');
  const embedded = (fill: string, note: string): string =>
    `// ${note}\nexport const pem = \`-----BEGIN ${label}\n${`${fill.repeat(64)}\n`.repeat(3)}-----END ${label}\`;\n`;
  write('app/account.json', account('one'));
  write('app/key.js', embedded('A', 'one'));
  const base = commit('base');
  git(repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  let clones = 0;
  const expectStatus = (message: string, status: number, depth = 1): void => {
    const head = commit(message);
    const clone = path.join(scratch, `clone-${clones++}`);
    fs.mkdirSync(clone);
    git(clone, 'init', '-q');
    git(clone, 'remote', 'add', 'origin', pathToFileURL(repo).href);
    git(clone, 'fetch', '-q', `--depth=${depth}`, 'origin', head);
    git(clone, 'fetch', '-q', '--depth=1', 'origin', base);
    git(clone, 'checkout', '-q', head);
    for (const directory of [clone, path.join(clone, 'app')]) {
      const result = run(['security', '--ci', '--new-since', base], directory);
      expect(result.report.security.findings.some(finding => finding.file.startsWith('commit:') && finding.severity === 'critical')).toBe(true);
      expect({message, directory, status: result.status}).toEqual({message, directory, status});
    }
  };
  write('README.md', 'change\n');
  expectStatus('leave the files alone', 0);
  write('app/account.json', account('two'));
  write('app/key.js', embedded('A', 'two'));
  expectStatus('edit beside the credentials', 0);
  write('README.md', 'later\n');
  expectStatus('leave the edit in the oldest fetched commit', 0, 2);
  git(repo, 'mv', 'app/key.js', 'app/renamed.js');
  commit('rename the key file');
  write('README.md', 'after the rename\n');
  expectStatus('leave the rename in the oldest fetched commit', 0, 2);
  git(repo, 'mv', 'app/renamed.js', 'app/key.js');
  write('app/key.js', embedded('B', 'two'));
  expectStatus('rotate the embedded key', 1);
  git(repo, 'rm', '-q', 'app/key.js');
  expectStatus('delete the rotated key, leaving it in the oldest fetched commit', 1, 2);
  write('app/key.js', embedded('A', 'two'));
  write('app/dist/account.json', account('two'));
  expectStatus('add a credential in a directory the tree scan skips', 1);
}, 150_000);

it('leaves the staged changes alone when a Git hook runs it', () => {
  write('.gitignore', 'ignored/\n');
  write('a.js', 'export const a = 1;\n');
  write('ignored/tracked.js', EVAL);
  const base = commit('base');
  write('a.js', 'export const a = 2;\n');
  git(repo, 'add', 'a.js');
  const staged = git(repo, 'ls-files', '-s');
  const result = run(['security', '--ci', '--new-since', base], repo, {
    GIT_DIR: path.join(repo, '.git'), GIT_INDEX_FILE: path.join(repo, '.git', 'index'),
  });
  expect({status: result.status, added: added(result.report)}).toEqual({status: 0, added: []});
  expect(git(repo, 'ls-files', '-s')).toBe(staged);
}, 60_000);

(process.platform === 'win32' ? it.skip : it)('reports new problems in files with misleading names', () => {
  write('README.md', 'base\n');
  const base = commit('base');
  write('commit:payload.js', EVAL);
  commit('a file named like a history finding');
  const named = run(['security', '--ci', '--new-since', base]);
  expect({status: named.status, added: added(named.report)}).toEqual({status: 1, added: ['commit:payload.js:1']});
  git(repo, 'rm', '-q', 'commit:payload.js');
  write('secret ', `AWS=${keys[0]}\n`);
  commit('a file name that ends in a space');
  git(repo, 'rm', '-q', 'secret ');
  const head = commit('delete it');
  git(repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const clone = path.join(scratch, 'clone');
  fs.mkdirSync(clone);
  git(clone, 'init', '-q');
  git(clone, 'remote', 'add', 'origin', pathToFileURL(repo).href);
  git(clone, 'fetch', '-q', '--depth=2', 'origin', head);
  git(clone, 'fetch', '-q', '--depth=1', 'origin', base);
  git(clone, 'checkout', '-q', head);
  expect(run(['security', '--ci', '--new-since', base], clone).status).toBe(1);
}, 60_000);
