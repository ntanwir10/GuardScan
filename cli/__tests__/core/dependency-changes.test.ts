import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  compareDependenciesToRef, DependencyChangesReport, dependencyChangeFindings, dependencyChangesMarkdown,
} from '../../src/core/dependency-changes';
import { collectPackageInventory } from '../../src/core/package-inventory';

let repo: string;

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-depchg-')));
  git('init', '-q', '-b', 'main');
});
afterEach(() => fs.rmSync(repo, {recursive: true, force: true}));

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {cwd: repo, stdio: 'pipe'});
}
function write(file: string, text: string | object): void {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, typeof text === 'string' ? text : JSON.stringify(text));
}
function commit(): void {
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
}
function compare(ref = 'HEAD'): DependencyChangesReport {
  return compareDependenciesToRef(repo, ref, collectPackageInventory(repo));
}
function find(report: DependencyChangesReport, name: string) {
  return report.changes.find(change => change.package === name);
}
const npmLock = (packages: Record<string, {version: string; hasInstallScript?: boolean}>) => ({
  name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true,
  packages: {'': {name: 'app', version: '1.0.0', dependencies: Object.fromEntries(Object.keys(packages).map(name => [name, '*']))},
    ...Object.fromEntries(Object.entries(packages).map(([name, value]) => [`node_modules/${name}`, value]))},
});
const manifest = (names: string[]) => ({name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map(name => [name, '*']))});

describe('dependency change review', () => {
  it('reports added, removed, upgraded, downgraded and unchanged npm packages', () => {
    write('package.json', manifest(['up', 'down', 'gone', 'same']));
    write('package-lock.json', npmLock({up: {version: '1.0.0'}, down: {version: '2.0.0'}, gone: {version: '1.0.0'}, same: {version: '1.0.0'}}));
    commit();
    write('package.json', manifest(['up', 'down', 'same', 'fresh']));
    write('package-lock.json', npmLock({up: {version: '1.2.0'}, down: {version: '1.9.0'}, same: {version: '1.0.0'}, fresh: {version: '3.0.0'}}));
    const report = compare();
    expect(report.status).toBe('complete');
    expect(report.baseCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(find(report, 'up')).toMatchObject({change: 'upgraded', from: '1.0.0', to: '1.2.0', direct: true});
    expect(find(report, 'down')).toMatchObject({change: 'downgraded', from: '2.0.0', to: '1.9.0'});
    expect(find(report, 'gone')).toMatchObject({change: 'removed', from: '1.0.0'});
    expect(find(report, 'fresh')).toMatchObject({change: 'added', to: '3.0.0'});
    expect(find(report, 'same')).toBeUndefined();
    expect(report.counts).toEqual({added: 1, removed: 1, upgraded: 1, downgraded: 1, changed: 0, unchanged: 1});
    expect(JSON.stringify(report)).not.toContain(os.tmpdir());
  });

  it('finds no change against HEAD on a clean tree, with identical gaps', () => {
    write('package.json', manifest(['a']));
    write('package-lock.json', npmLock({a: {version: '1.0.0'}}));
    write('go.mod', 'module example.test/m\n\ngo 1.21\n\nrequire github.com/pkg/errors v0.9.1\n');
    commit();
    const report = compare();
    expect(report).toMatchObject({status: 'complete', changes: [], incompleteReasons: []});
    expect(report.counts.unchanged).toBeGreaterThan(1);
  });

  it('flags a newly declared install script as review evidence', () => {
    write('package.json', manifest(['old', 'plain', 'kept']));
    write('package-lock.json', npmLock({old: {version: '1.0.0'}, plain: {version: '1.0.0'}, kept: {version: '1.0.0', hasInstallScript: true}}));
    commit();
    write('package.json', manifest(['old', 'plain', 'native', 'kept']));
    write('package-lock.json', npmLock({kept: {version: '1.0.0', hasInstallScript: true}, old: {version: '1.0.1', hasInstallScript: true}, plain: {version: '1.0.0'}, native: {version: '1.0.0', hasInstallScript: true}}));
    const report = compare();
    expect(find(report, 'native')?.installScript).toBe('added');
    expect(find(report, 'old')).toMatchObject({change: 'upgraded', installScript: 'gained'});
    expect(find(report, 'plain')).toBeUndefined();
    // Already scripted at the base: not newly declared.
    expect(find(report, 'kept')).toBeUndefined();
    const findings = dependencyChangeFindings(report);
    expect(findings.map(finding => finding.severity)).toEqual(['low', 'low']);
    expect(findings[0].description).toContain('review evidence');
    expect(findings[0].description).not.toContain(report.baseCommit!);
  });

  it('does not claim a gained script when the base lockfile cannot record scripts', () => {
    write('package.json', manifest(['pkg']));
    write('yarn.lock', '# yarn lockfile v1\n\n\npkg@*:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/pkg/-/pkg-1.0.0.tgz"\n');
    commit();
    fs.rmSync(path.join(repo, 'yarn.lock'));
    write('package-lock.json', npmLock({pkg: {version: '1.0.0', hasInstallScript: true}}));
    const report = compare();
    expect(find(report, 'pkg')).toBeUndefined();
  });

  it('covers pip, go, pnpm, yarn, bun and uv inventories', () => {
    write('package.json', manifest(['yarned']));
    write('yarn.lock', '# yarn lockfile v1\n\n\nyarned@*:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/yarned/-/yarned-1.0.0.tgz"\n');
    write('pnpm/package.json', manifest(['pnpmed']));
    write('pnpm/pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      pnpmed:\n        specifier: '*'\n        version: 1.0.0\npackages:\n  pnpmed@1.0.0:\n    resolution: {integrity: sha512-x}\nsnapshots:\n  pnpmed@1.0.0: {}\n");
    write('py/requirements.txt', 'requests==2.30.0\n');
    write('go/go.mod', 'module example.test/m\n\ngo 1.21\n\nrequire github.com/pkg/errors v0.8.0\n');
    const bunLock = (version: string) => '{ // text lock\n' + JSON.stringify({
      lockfileVersion: 2, configVersion: 1, workspaces: {'': {name: 'b', dependencies: {bunned: '*'}}},
      packages: {bunned: [`bunned@${version}`, '', {}, '']},
    }).slice(1, -1) + ',\n}';
    write('bun/package.json', manifest(['bunned']));
    write('bun/bun.lock', bunLock('1.0.0'));
    const uvLock = (version: string) => ['version = 1', 'revision = 3', 'requires-python = ">=3.9"', '',
      '[[package]]', 'name = "uvproj"', 'version = "0.1.0"', 'source = { virtual = "." }', 'dependencies = [{ name = "uved" }]', '',
      '[[package]]', 'name = "uved"', `version = "${version}"`, 'source = { registry = "https://pypi.org/simple" }', ''].join('\n');
    write('uv/pyproject.toml', '[project]\nname = "uvproj"\nversion = "0.1.0"\ndependencies = ["uved"]\n');
    write('uv/uv.lock', uvLock('1.0.0'));
    commit();
    write('yarn.lock', '# yarn lockfile v1\n\n\nyarned@*:\n  version "1.1.0"\n  resolved "https://registry.yarnpkg.com/yarned/-/yarned-1.1.0.tgz"\n');
    write('pnpm/pnpm-lock.yaml', fs.readFileSync(path.join(repo, 'pnpm/pnpm-lock.yaml'), 'utf8').replace(/1\.0\.0/g, '1.5.0'));
    write('py/requirements.txt', 'requests==2.31.0\n');
    write('go/go.mod', 'module example.test/m\n\ngo 1.21\n\nrequire github.com/pkg/errors v0.9.1\n');
    write('bun/bun.lock', bunLock('1.4.0'));
    write('uv/uv.lock', uvLock('1.2.0'));
    const report = compare();
    const byName = (name: string) => find(report, name);
    expect(byName('yarned')).toMatchObject({ecosystem: 'npm', change: 'upgraded', from: '1.0.0', to: '1.1.0'});
    expect(byName('pnpmed')).toMatchObject({change: 'upgraded', to: '1.5.0'});
    expect(byName('requests')).toMatchObject({ecosystem: 'pip', change: 'upgraded', from: '2.30.0', to: '2.31.0'});
    // requirements.txt is direct-only, so the comparison says so instead of claiming completeness.
    expect(report.status).toBe('incomplete');
    expect(byName('github.com/pkg/errors')).toMatchObject({ecosystem: 'go', change: 'upgraded'});
    expect(byName('bunned')).toMatchObject({change: 'upgraded', to: '1.4.0'});
    expect(byName('uved')).toMatchObject({ecosystem: 'pip', change: 'upgraded', to: '1.2.0'});
  });

  it('labels non-semver and multi-version changes honestly', () => {
    write('py/requirements.txt', 'a==1.0.0rc1\nb==1.0\n');
    commit();
    write('py/requirements.txt', 'a==1.0.0\nb==1.0\nb==2.0\n');
    const report = compare();
    expect(find(report, 'a')?.change).toBe('changed');
    expect(find(report, 'b')?.change).toBe('added');
  });

  it('reports a partial comparison when either inventory is incomplete', () => {
    write('package.json', {name: 'app', dependencies: {loose: '^1.0.0'}});
    commit();
    write('package.json', {name: 'app', dependencies: {loose: '^2.0.0'}});
    const report = compare();
    expect(report.status).toBe('incomplete');
    expect(report.incompleteReasons.join('\n')).toMatch(/base: package\.json \(/);
    expect(report.incompleteReasons.join('\n')).toMatch(/head: package\.json \(/);
    expect(dependencyChangesMarkdown(report)).toContain('partial comparison');
  });

  it('rejects an option-shaped or unknown ref without throwing', () => {
    write('package.json', manifest([]));
    commit();
    for (const ref of ['--output=/private/tmp/x', 'no-such-ref']) {
      const report = compare(ref);
      expect(report).toMatchObject({status: 'incomplete', changes: []});
      expect(JSON.stringify(report)).not.toContain(ref);
    }
  });

  it('escapes table cells', () => {
    const table = dependencyChangesMarkdown({
      status: 'complete', counts: {added: 1, removed: 0, upgraded: 0, downgraded: 0, changed: 0, unchanged: 0}, incompleteReasons: [],
      changes: [{ecosystem: 'npm', package: 'a|b\nc', change: 'added', to: '1.0.0', direct: false, scope: 'runtime', manifestPath: 'package-lock.json'}],
    });
    expect(table).toContain('| npm | a b c | added |');
    expect(table).toContain('transitive');
  });

  it('keeps install-script findings when the listing is truncated', () => {
    const names = Array.from({length: 501}, (_, index) => `pkg-${String(index).padStart(3, '0')}`);
    write('package.json', manifest([]));
    write('package-lock.json', npmLock({}));
    commit();
    write('package.json', manifest(names));
    write('package-lock.json', npmLock(Object.fromEntries(names.map(name => [name, name === 'pkg-500' ? {version: '1.0.0', hasInstallScript: true} : {version: '1.0.0'}]))));
    const report = compare();
    expect(report.truncated).toBe(true);
    expect(report.counts.added).toBe(501);
    expect(find(report, 'pkg-500')).toBeUndefined();
    expect(dependencyChangeFindings(report).map(finding => finding.metadata.package)).toEqual(['pkg-500']);
  });

  it('follows requirement includes with any extension on the base side', () => {
    write('requirements.txt', '-r pinned.in\n');
    write('pinned.in', 'requests==2.30.0\n');
    commit();
    write('pinned.in', 'requests==2.31.0\n');
    const report = compare();
    expect(find(report, 'requests')).toMatchObject({change: 'upgraded', from: '2.30.0', to: '2.31.0'});
    expect(report.counts.added).toBe(0);
  });

  it('treats submodule content the same on both sides', () => {
    write('package.json', manifest(['a']));
    write('package-lock.json', npmLock({a: {version: '1.0.0'}}));
    commit();
    const sub = path.join(repo, 'vendor-sub');
    fs.mkdirSync(sub);
    execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: sub});
    fs.writeFileSync(path.join(sub, 'package.json'), JSON.stringify(manifest(['inner'])));
    fs.writeFileSync(path.join(sub, 'package-lock.json'), JSON.stringify(npmLock({inner: {version: '1.0.0'}})));
    execFileSync('git', ['-c', 'user.email=t@e.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'add', '-A'], {cwd: sub});
    execFileSync('git', ['-c', 'user.email=t@e.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 's'], {cwd: sub});
    const oid = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: sub, encoding: 'utf8'}).trim();
    git('update-index', '--add', '--cacheinfo', `160000,${oid},vendor-sub`);
    git('-c', 'protocol.file.allow=always', 'commit', '-qm', 'link');
    // `vendor-sub` has its own .git, so it is a submodule checkout inside the working tree.
    const report = compare();
    expect(find(report, 'inner')).toBeUndefined();
    expect(report.incompleteReasons).toContain('head: submodule content is excluded from the comparison');
  });

  it('stays complete when a checked-out submodule holds no dependency files', () => {
    write('package.json', manifest(['a']));
    write('package-lock.json', npmLock({a: {version: '1.0.0'}}));
    commit();
    const sub = path.join(repo, 'docs-sub');
    fs.mkdirSync(sub);
    execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: sub});
    fs.writeFileSync(path.join(sub, 'README.md'), 'docs\n');
    execFileSync('git', ['-c', 'user.email=t@e.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'add', '-A'], {cwd: sub});
    execFileSync('git', ['-c', 'user.email=t@e.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 's'], {cwd: sub});
    const oid = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: sub, encoding: 'utf8'}).trim();
    git('update-index', '--add', '--cacheinfo', `160000,${oid},docs-sub`);
    git('-c', 'protocol.file.allow=always', 'commit', '-qm', 'link');
    // The inventory skips the checkout either way; only dependency content there makes the comparison partial.
    const report = compare();
    expect(report.status).toBe('complete');
    expect(report.incompleteReasons).toEqual([]);
  });

  it('does not follow a gitlink path linked to a checkout outside the repository', () => {
    write('package.json', manifest(['a']));
    write('package-lock.json', npmLock({a: {version: '1.0.0'}}));
    commit();
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-depchg-outside-')));
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: outside});
      fs.writeFileSync(path.join(outside, 'package.json'), JSON.stringify(manifest(['external'])));
      fs.writeFileSync(path.join(outside, 'package-lock.json'), JSON.stringify(npmLock({external: {version: '1.0.0'}})));
      git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},linked-sub`);
      git('commit', '-qm', 'link');
      fs.symlinkSync(outside, path.join(repo, 'linked-sub'), process.platform === 'win32' ? 'junction' : 'dir');
      // The inventory walk skips the link, so a probe that followed it would only add a false partial.
      const report = compare();
      expect(report.status).toBe('complete');
      expect(report.incompleteReasons).toEqual([]);
    } finally {
      fs.rmSync(outside, {recursive: true, force: true});
    }
  });

  it('makes no gained-script claim from a lockless base manifest', () => {
    write('package.json', {name: 'app', version: '1.0.0', dependencies: {pkg: '1.0.0'}});
    commit();
    write('package-lock.json', npmLock({pkg: {version: '1.0.0', hasInstallScript: true}}));
    expect(dependencyChangeFindings(compare())).toEqual([]);
  });

  it('keeps head dependencies where a base submodule became tracked files', () => {
    write('package.json', manifest([]));
    git('add', '-A');
    git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},packages/lib`);
    git('commit', '-q', '-m', 'base');
    git('rm', '-q', '--cached', 'packages/lib');
    write('packages/lib/package.json', manifest(['inner']));
    write('packages/lib/package-lock.json', npmLock({inner: {version: '1.0.0', hasInstallScript: true}}));
    commit();
    const report = compare('HEAD~1');
    expect(find(report, 'inner')).toMatchObject({change: 'added', installScript: 'added'});
    expect(report.incompleteReasons.join()).not.toContain('submodule');
  });
});
