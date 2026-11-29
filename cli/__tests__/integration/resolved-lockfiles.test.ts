import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CisaKevCatalogStore, CisaKevClient } from '../../src/core/cisa-kev';
import { analyzeDependencyInsights } from '../../src/core/dependency-insights';
import { collectPackageInventory, filterPackageInventory } from '../../src/core/package-inventory';
import { VulnerabilitySnapshotStore } from '../../src/core/vulnerability-cache';

const cli = path.resolve(__dirname, '../../dist/index.js');
const bunName = '@registry/locked-example';
const uvName = 'locked-python';
let scratch: string;
let repo: string;

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-locks-')));
  repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
});

afterEach(() => fs.rmSync(scratch, {recursive: true, force: true}));

function write(file: string, text: string | Record<string, unknown>): void {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, typeof text === 'string' ? text : JSON.stringify(text));
}

function bun(version = 2): void {
  const root = {name: 'project', dependencies: {alias: `npm:${bunName}@^2.0.0`, member: 'workspace:*'}};
  const member = {name: 'member', version: '1.0.0', devDependencies: {'fixture-test': '^1.0.0'}};
  write('package.json', {...root, workspaces: ['packages/*']});
  write('packages/member/package.json', member);
  write('bun.lock', '{ // text lock with a trailing comma\n' + JSON.stringify({
    lockfileVersion: version, configVersion: 1, workspaces: {'': root, 'packages/member': member},
    packages: {
      alias: [`${bunName}@2.1.0`, '', {dependencies: {'@registry/child': '^1.0.0'}}, ''],
      'alias/@registry/child': ['@registry/child@1.2.0', '', {}, ''],
      '@registry/child': ['@registry/child@2.1.0', '', {}, ''],
      member: ['member@workspace:packages/member'],
      'member/fixture-test': ['fixture-test@1.1.0', '', {dependencies: {'fixture-tool': '^3.0.0'}}, ''],
      'fixture-tool': ['fixture-tool@3.2.0', '', {}, ''],
    },
  }).slice(1, -1) + ',\n}');
}

function uvRecord(name: string, version: string, dependencies = ''): string {
  return `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = { registry = "https://pypi.org/simple" }\n${dependencies}\n`;
}

function uv(): void {
  write('pyproject.toml', '[project]\nname = "project"\nversion = "0.1.0"\ndependencies = ["locked-python", "member"]\n');
  write('members/sample/pyproject.toml', '[project]\nname = "member"\nversion = "0.1.0"\ndependencies = ["runtime-helper"]\n');
  write('uv.lock', [
    'version = 1', 'revision = 3', 'requires-python = ">=3.9"', '',
    '[[package]]', 'name = "project"', 'version = "0.1.0"', 'source = { virtual = "." }',
    'dependencies = [{ name = "locked-python" }, { name = "member" }]',
    '[package.dev-dependencies]', 'dev = [{ name = "locked-python", extra = ["test"] }]',
    '[package.optional-dependencies]', 'cli = [{ name = "fixture-cli" }]', '',
    '[[package]]', 'name = "member"', 'version = "0.1.0"', 'source = { editable = "members/sample" }',
    'dependencies = [{ name = "runtime-helper" }]', '',
    uvRecord('locked_python', '1.2.3', [
      'dependencies = [',
      '  { name = "marker-child", version = "1.0.0", marker = "python_full_version < \'3.11\'" },',
      '  { name = "marker-child", version = "2.0.0", marker = "python_full_version >= \'3.11\'" },',
      ']',
      '[package.optional-dependencies]',
      'test = [{ name = "extra-unit-tool" }]',
    ].join('\n')),
    uvRecord('runtime-helper', '3.0.0'), uvRecord('marker-child', '1.0.0'), uvRecord('marker-child', '2.0.0'),
    uvRecord('extra-unit-tool', '4.0.0'), uvRecord('fixture-cli', '1.0.0'),
  ].join('\n'));
}

function run(args: string[], exit: number): string {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: repo, encoding: 'utf8', timeout: 20_000,
    env: {
      ...process.env, GUARDSCAN_HOME: path.join(scratch, 'home'), GUARDSCAN_NO_TELEMETRY: 'true',
      GUARDSCAN_OFFLINE: 'true', GUARDSCAN_NO_CACHE: 'false',
    },
  });
  expect(result.error).toBeUndefined();
  expect({status: result.status, diagnostic: result.status === exit ? undefined : result.stderr}).toEqual({
    status: exit, diagnostic: undefined,
  });
  return result.stdout;
}

describe('Bun and uv resolved inventory', () => {
  it.each([0, 1, 2])('reads Bun text v%s with aliases, scoped nesting, workspace ownership and dev propagation', async version => {
    bun(version);
    const inventory = collectPackageInventory(repo);
    expect(inventory.errors).toEqual([]);
    expect(inventory.coordinates).toHaveLength(5);
    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: bunName, exactVersion: '2.1.0', direct: true, scope: 'runtime', lockfilePath: 'bun.lock'}),
      expect.objectContaining({name: '@registry/child', exactVersion: '1.2.0', direct: false, dependencyParents: [`${bunName}@2.1.0`]}),
      expect.objectContaining({name: '@registry/child', exactVersion: '2.1.0', scope: 'unknown'}),
      expect.objectContaining({name: 'fixture-test', direct: true, scope: 'development', manifestPath: 'packages/member/package.json'}),
      expect.objectContaining({name: 'fixture-tool', direct: false, scope: 'development', dependencyParents: ['fixture-test@1.1.0']}),
    ]));
    expect(filterPackageInventory(inventory, {scope: 'runtime'}).coordinates).toHaveLength(3);
    expect((await analyzeDependencyInsights(inventory)).coverage.installScripts.notDeterminable).toContain('bun.lock');
  });

  it('reads uv workspace projects and all marker variants while preserving dev extra and optional scopes', () => {
    uv();
    const inventory = collectPackageInventory(repo);
    expect(inventory.errors).toEqual([]);
    expect(inventory.coordinates).toHaveLength(6);
    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: uvName, osvEcosystem: 'PyPI', exactVersion: '1.2.3', direct: true, scope: 'runtime'}),
      expect.objectContaining({name: 'runtime-helper', direct: true, manifestPath: 'members/sample/pyproject.toml'}),
      expect.objectContaining({name: 'marker-child', exactVersion: '1.0.0', scope: 'runtime', dependencyParents: [`${uvName}@1.2.3`]}),
      expect.objectContaining({name: 'marker-child', exactVersion: '2.0.0', scope: 'runtime'}),
      expect.objectContaining({name: 'extra-unit-tool', scope: 'development', direct: false}),
      expect.objectContaining({name: 'fixture-cli', scope: 'optional', direct: true}),
    ]));
    expect(filterPackageInventory(inventory, {scope: 'runtime'}).coordinates.map(item => item.name)).not.toContain('extra-unit-tool');
    fs.appendFileSync(path.join(repo, 'members/sample/pyproject.toml'), '[dependency-groups]\ndev = ["new-test-tool"]\n');
    expect(collectPackageInventory(repo).errors).toContainEqual(expect.objectContaining({
      file: 'members/sample/pyproject.toml', code: 'UNRESOLVED_VERSION', scope: 'development',
    }));
  });

  const conflictLock = (extraTail: string): string => [
    'version = 1', 'revision = 3', 'requires-python = ">=3.9"', '',
    '[[package]]', 'name = "project"', 'version = "0.1.0"', 'source = { virtual = "." }',
    '[package.optional-dependencies]',
    'a = [{ name = "numpy", version = "2.1.2", source = { registry = "https://pypi.org/simple" } }]',
    `b = [{ name = "numpy", version = "${extraTail}", source = { registry = "https://pypi.org/simple" } }]`, '',
    uvRecord('numpy', '2.1.2'), uvRecord('numpy', '2.0.0'), uvRecord('numpy', '1.0.0'),
  ].join('\n');

  it('keeps uv extras separate so conflicting extras may resolve one package differently', () => {
    const manifest = (b: string): string =>
      `[project]\nname = "project"\nversion = "0.1.0"\n[project.optional-dependencies]\na = ["numpy==2.1.2"]\nb = ["numpy==${b}"]\n`;
    write('pyproject.toml', manifest('2.0.0'));
    write('uv.lock', conflictLock('2.0.0'));
    expect(collectPackageInventory(repo).errors).toEqual([]);
    write('pyproject.toml', manifest('1.0.0'));
    expect(collectPackageInventory(repo).errors).toContainEqual(expect.objectContaining({
      file: 'pyproject.toml', code: 'UNRESOLVED_VERSION', scope: 'optional',
    }));
  });

  it('accepts conditional uv pins that fork one package across markers', () => {
    write('pyproject.toml', [
      '[project]', 'name = "project"', 'version = "0.1.0"',
      'dependencies = ["numpy==2.0.0; python_version < \'3.11\'", "numpy==1.0.0; python_version >= \'3.11\'"]',
    ].join('\n'));
    write('uv.lock', [
      'version = 1', 'revision = 3', 'requires-python = ">=3.9"', '',
      '[[package]]', 'name = "project"', 'version = "0.1.0"', 'source = { virtual = "." }',
      'dependencies = [',
      '  { name = "numpy", version = "2.0.0", marker = "python_full_version < \'3.11\'" },',
      '  { name = "numpy", version = "1.0.0", marker = "python_full_version >= \'3.11\'" },', ']', '',
      uvRecord('numpy', '2.0.0'), uvRecord('numpy', '1.0.0'),
    ].join('\n'));
    expect(collectPackageInventory(repo).errors).toEqual([]);
  });

  it('rejects a conditional uv pin that no locked version satisfies', () => {
    write('pyproject.toml', [
      '[project]', 'name = "project"', 'version = "0.1.0"',
      'dependencies = ["numpy==3.0.0; python_version < \'3.11\'"]',
    ].join('\n'));
    write('uv.lock', [
      'version = 1', 'revision = 3', 'requires-python = ">=3.9"', '',
      '[[package]]', 'name = "project"', 'version = "0.1.0"', 'source = { virtual = "." }',
      'dependencies = [{ name = "numpy", version = "2.0.0", marker = "python_full_version < \'3.11\'" }]', '',
      uvRecord('numpy', '2.0.0'),
    ].join('\n'));
    expect(collectPackageInventory(repo).errors).toContainEqual(expect.objectContaining({
      file: 'pyproject.toml', code: 'UNRESOLVED_VERSION', scope: 'runtime',
    }));
  });

  it('handles projectless uv groups and marks dangling references without discarding known versions', () => {
    write('pyproject.toml', '[dependency-groups]\ndev = ["example-tool>=1.0rc1"]\n');
    write('uv.lock', [
      'version = 1', 'revision = 5', '[manifest.dependency-groups]',
      'dev = [{name = "example-tool", specifier = ">=1.0rc1"}]',
      uvRecord('example-tool', '1.0rc1', 'dependencies = [{name = "missing-child"}]'),
    ].join('\n'));
    const inventory = collectPackageInventory(repo);
    expect(inventory.coordinates).toEqual([expect.objectContaining({
      name: 'example-tool', exactVersion: '1.0rc1', scope: 'development', direct: true,
    })]);
    expect(inventory.errors).toEqual([expect.objectContaining({file: 'uv.lock', code: 'INVALID_MANIFEST', scope: 'development'})]);
    expect(filterPackageInventory(inventory, {scope: 'runtime'}).errors).toEqual([]);
  });

  it('reports unsupported formats and stale Bun declarations, keeping supported records', () => {
    bun();
    write('package.json', {name: 'project', dependencies: {missing: '^3.0.0'}});
    write('other/bun.lockb', 'binary fixture');
    write('future/uv.lock', 'version = 9\n');
    write('invalid/uv.lock', 'version = 1\n\n[[package]]\nname =');
    write('local/uv.lock', [
      'version = 1', '[[package]]', 'name = "non-registry"', 'version = "1.0"',
      'source = { url = "https://example.test/archive" }', uvRecord('known', '2.0'),
    ].join('\n'));
    const inventory = collectPackageInventory(repo);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'package.json', code: 'UNRESOLVED_VERSION'}),
      expect.objectContaining({file: 'other/bun.lockb', code: 'UNSUPPORTED_FORMAT', ecosystem: 'npm'}),
      expect.objectContaining({file: 'future/uv.lock', code: 'UNSUPPORTED_FORMAT', ecosystem: 'pip'}),
      expect.objectContaining({file: 'invalid/uv.lock', code: 'INVALID_MANIFEST'}),
      expect.objectContaining({file: 'local/uv.lock', code: 'UNSUPPORTED_FORMAT'}),
    ]));
    expect(inventory.coordinates.map(value => value.name)).toContain('known');
    expect(inventory.coordinates.map(value => value.name)).not.toContain('non-registry');
    expect(filterPackageInventory(inventory, {ecosystems: ['pip']}).errors.map(error => error.file)).not.toContain('other/bun.lockb');
  });

  it('feeds both formats to offline advisory snapshots and SBOM without running a package manager', () => {
    bun();
    uv();
    const inventory = collectPackageInventory(repo);
    const cache = path.join(scratch, 'home', '.guardscan', 'cache', 'vulnerabilities');
    const store = new VulnerabilitySnapshotStore(cache);
    const matches = inventory.coordinates.filter(value => [bunName, uvName].includes(value.name)).map((coordinate, index) => ({
      coordinate,
      vulnerability: {
        id: `CVE-2099-123${index}`, modified: new Date().toISOString(), summary: 'Fixture advisory',
        database_specific: {severity: 'HIGH'},
        affected: [{package: {ecosystem: coordinate.osvEcosystem, name: coordinate.name}, versions: [coordinate.exactVersion]}],
      },
    }));
    expect(store.save(inventory, matches, 'https://api.osv.dev').droppedMatches).toBe(0);
    new CisaKevCatalogStore(path.join(cache, 'cisa-kev')).save({
      title: 'Fixture catalog', catalogVersion: 'fixture', dateReleased: new Date().toISOString(), count: 0, vulnerabilities: [],
    }, new CisaKevClient().endpoint);

    const vulnerability = JSON.parse(run(['vuln', '--offline', '--format', 'json', '--fail-on', 'high'], 1));
    expect(vulnerability.run.status).toBe('complete');
    expect(vulnerability.ecosystems.flatMap((item: {vulnerabilities: unknown[]}) => item.vulnerabilities)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({package: bunName, version: '2.1.0', lockfilePath: 'bun.lock'}),
        expect.objectContaining({package: uvName, version: '1.2.3', lockfilePath: 'uv.lock'}),
      ])
    );
    const output = path.join(scratch, 'sbom.json');
    run(['sbom', '--offline', '--format', 'cyclonedx', '--output', output], 0);
    const bom = JSON.parse(fs.readFileSync(output, 'utf8'));
    expect(bom.components).toEqual(expect.arrayContaining([
      expect.objectContaining({name: bunName, version: '2.1.0'}),
      expect.objectContaining({name: uvName, version: '1.2.3'}),
    ]));
    write('only-binary/bun.lockb', 'ignored bytes');
    expect(run(['vuln', '--offline', '--format', 'json'], 2)).toBe('');
    const incomplete = JSON.parse(run(['vuln', '--offline', '--format', 'json', '--allow-partial'], 0));
    expect(incomplete.run.status).toBe('partial');
    expect(incomplete.errors).toContainEqual(expect.objectContaining({file: 'only-binary/bun.lockb', code: 'UNSUPPORTED_FORMAT'}));
  }, 30_000);
});

it('uses Bun workspace records when a first-party package tuple is omitted', () => {
  bun(1);
  const file = path.join(repo, 'bun.lock');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"member":["member@workspace:packages/member"],', ''));
  const inventory = collectPackageInventory(repo);
  expect(inventory.errors).toEqual([]);
  expect(inventory.coordinates).toContainEqual(expect.objectContaining({
    name: 'fixture-test', direct: true, manifestPath: 'packages/member/package.json',
  }));
});

it('checks Python version constraints and keeps supported lock coordinates when coverage is incomplete', () => {
  uv();
  const manifest = (requirement: string) => '[project]\nname = "project"\nversion = "0.1.0"\ndependencies = ["' + requirement + '"]\n';
  write('pyproject.toml', manifest('locked-python>=1.2,<2'));
  expect(collectPackageInventory(repo).errors).toEqual([]);
  write('pyproject.toml', manifest('locked-python==1.2.4'));
  const stale = collectPackageInventory(repo);
  expect(stale.coordinates).toContainEqual(expect.objectContaining({name: uvName, exactVersion: '1.2.3'}));
  expect(stale.errors).toContainEqual(expect.objectContaining({
    file: 'pyproject.toml', code: 'UNRESOLVED_VERSION', scope: 'runtime',
  }));
  write('pyproject.toml', '[tool.poetry.dependencies]\nlocked-python = "^1.2"\n');
  expect(collectPackageInventory(repo).errors).toContainEqual(expect.objectContaining({
    file: 'pyproject.toml', code: 'UNSUPPORTED_FORMAT',
  }));
});
