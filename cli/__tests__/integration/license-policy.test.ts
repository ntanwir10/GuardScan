import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateLicensePolicy, licenseVerdict, loadLicensePolicy } from '../../src/core/license-policy';
import type { LicenseFinding } from '../../src/core/license-scanner';

const cli = path.resolve(__dirname, '../../dist/index.js');
let scratch: string;
const originalCi = process.env.CI;
let repo: string;

const policy = (allow?: string[], deny: string[] = []) =>
  ({allow: allow && new Set(allow.map(value => value.toLowerCase())), deny: new Set(deny.map(value => value.toLowerCase()))});

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {cwd: repo, encoding: 'utf8'}).trim();
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(repo, file)), {recursive: true});
  fs.writeFileSync(path.join(repo, file), content);
}

function pkg(name: string, license: string, parent?: string): void {
  write(`node_modules/${parent ? `${parent}/node_modules/` : ''}${name}/package.json`,
    JSON.stringify({name, version: '1.0.0', license}));
}

beforeEach(() => {
  delete process.env.CI;
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-license-policy-')));
  repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
  git('init', '-q');
  write('package.json', JSON.stringify({
    name: 'fixture', version: '1.0.0', license: 'MIT', dependencies: {'direct-mit': '1.0.0', dual: '1.0.0', plain: '1.0.0'},
  }));
  write('package-lock.json', JSON.stringify({name: 'fixture', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': {name: 'fixture', version: '1.0.0', dependencies: {'direct-mit': '1.0.0', dual: '1.0.0', plain: '1.0.0'}},
    'node_modules/direct-mit': {version: '1.0.0', dependencies: {'deep-gpl': '1.0.0'}},
    'node_modules/direct-mit/node_modules/deep-gpl': {version: '1.0.0'},
    'node_modules/dual': {version: '1.0.0'},
    'node_modules/plain': {version: '1.0.0'},
  }}));
  pkg('direct-mit', 'MIT');
  pkg('deep-gpl', 'GPL-3.0', 'direct-mit');
  pkg('dual', '(GPL-3.0-only OR Apache-2.0)');
  pkg('plain', 'BSD-3-Clause');
});

afterEach(() => {
  if (originalCi === undefined) {delete process.env.CI;} else {process.env.CI = originalCi;}
  fs.rmSync(scratch, {recursive: true, force: true});
});

function run(args: string[], ci = false): {status: number | null; text: string; findings: {severity: string; category: string; description: string; suggestion: string}[]} {
  const output = path.join(scratch, 'report.json');
  const result = spawnSync(process.execPath, [cli, 'security', '--offline', '--licenses', '--format', 'json', '--output', output, ...args], {
    cwd: repo, timeout: 30_000, encoding: 'utf8',
    env: {...process.env, GUARDSCAN_HOME: path.join(scratch, 'state'), GUARDSCAN_TELEMETRY: '0', CI: String(ci)},
  });
  const report = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : undefined;
  return {
    status: result.status, text: result.stdout + result.stderr,
    findings: (report?.security.findings ?? []).filter((finding: {category: string}) => finding.category.startsWith('License Policy')),
  };
}

describe('license expression verdicts', () => {
  it('applies deny and allow lists to simple identifiers, ignoring case and legacy GPL spellings', () => {
    expect(licenseVerdict('gpl-3.0', policy(undefined, ['GPL-3.0-only']))).toBe('denied');
    expect(licenseVerdict('GPL-3.0+', policy(undefined, ['GPL-3.0-or-later']))).toBe('denied');
    expect(licenseVerdict('MIT', policy(['MIT']))).toBe('ok');
    expect(licenseVerdict('ISC', policy(['MIT']))).toBe('not-allowed');
    expect(licenseVerdict('Unknown', policy(['MIT']))).toBe('not-allowed');
    expect(licenseVerdict('GPL-3.0-only', policy(['MIT'], ['GPL-3.0-only']))).toBe('denied');
  });

  it('lets an OR expression pass through any acceptable alternative', () => {
    expect(licenseVerdict('MIT OR GPL-3.0-only', policy(undefined, ['GPL-3.0-only']))).toBe('ok');
    expect(licenseVerdict('GPL-3.0-only OR AGPL-3.0-only', policy(undefined, ['GPL-3.0-only', 'AGPL-3.0-only']))).toBe('denied');
    expect(licenseVerdict('(ISC OR BSD-2-Clause)', policy(['MIT']))).toBe('not-allowed');
    expect(licenseVerdict('GPL-3.0-only OR Apache-2.0', policy(['Apache-2.0'], ['GPL-3.0-only']))).toBe('ok');
  });

  it('needs every part of an AND expression to pass', () => {
    expect(licenseVerdict('MIT AND Apache-2.0', policy(['MIT', 'Apache-2.0']))).toBe('ok');
    expect(licenseVerdict('MIT AND GPL-3.0-only', policy(undefined, ['GPL-3.0-only']))).toBe('denied');
    expect(licenseVerdict('MIT AND ISC', policy(['MIT']))).toBe('not-allowed');
    expect(licenseVerdict('MIT AND (ISC OR Apache-2.0)', policy(['MIT', 'ISC']))).toBe('ok');
  });

  it('judges WITH exceptions by the base license and malformed expressions as one identifier', () => {
    expect(licenseVerdict('GPL-2.0-only WITH Classpath-exception-2.0', policy(undefined, ['GPL-2.0-only']))).toBe('denied');
    expect(licenseVerdict('MIT AND', policy(['MIT']))).toBe('not-allowed');
    for (const bad of ['MIT WITH OR', 'MIT WITH AND', 'MIT WITH', 'MIT WITH (']) {
      expect(licenseVerdict(bad, policy(['Apache-2.0']))).toBe('not-allowed');
    }
    expect(licenseVerdict('SEE LICENSE IN LICENSE.txt', policy(['MIT']))).toBe('not-allowed');
  });
});

describe('license policy findings', () => {
  const finding = (patch: Partial<LicenseFinding>): LicenseFinding => ({
    package: 'deep', version: '1.0.0', license: 'GPL-3.0-only', category: 'strong-copyleft', risk: 'critical',
    description: '', source: 'npm', ...patch,
  });

  it('rates denied licenses high and licenses off the allow list medium', () => {
    const found = evaluateLicensePolicy({source: 'ref', ...policy(['MIT'], ['GPL-3.0-only'])},
      [finding({}), finding({package: 'other', license: 'ISC'}), finding({package: 'fine', license: 'MIT'})]);
    expect(found.map(item => [item.severity, item.category])).toEqual([
      ['high', 'License Policy: denied'], ['medium', 'License Policy: not allowed'],
    ]);
  });

  it('explains a transitive dependency with its path and a direct one as direct', () => {
    const [transitive] = evaluateLicensePolicy({source: 'ref', ...policy(undefined, ['GPL-3.0-only'])},
      [finding({dependencyPaths: ['top@2.0.0 > mid > deep@1.0.0']})]);
    expect(transitive.suggestion).toContain('Pulled in by top@2.0.0 > mid > deep@1.0.0.');
    const [direct] = evaluateLicensePolicy({source: 'ref', ...policy(undefined, ['GPL-3.0-only'])}, [finding({direct: true})]);
    expect(direct.suggestion).toContain('direct dependency');
  });
});

describe('license policy loading', () => {
  const options = {licenses: true};

  it('reads the working-tree file locally and validates it strictly', () => {
    write('.guardscan/license-policy.yml', 'allow: [MIT]\ndeny: [GPL-3.0-only]\n');
    expect(loadLicensePolicy(repo, {...options, licensePolicy: true})?.allow).toEqual(new Set(['mit']));
    for (const bad of ['allow: [MIT]\nextra: 1\n', 'allow: MIT\n', 'allow: [1]\n', 'deny: []\n', 'deny: ["MIT OR ISC"]\n', '', '- MIT\n', 'allow: [\n']) {
      write('.guardscan/license-policy.yml', bad);
      expect(() => loadLicensePolicy(repo, {...options, licensePolicy: true})).toThrow(/license policy/i);
    }
    write('.guardscan/license-policy.yml', `deny:\n${'  - MIT\n'.repeat(10000)}`);
    expect(() => loadLicensePolicy(repo, {...options, licensePolicy: true})).toThrow(/license policy/i);
  });

  it('rejects the working tree under CI and a missing file', () => {
    write('.guardscan/license-policy.yml', 'deny: [GPL-3.0-only]\n');
    expect(() => loadLicensePolicy(repo, {...options, licensePolicy: true, ci: true})).toThrow('require --license-policy-ref');
    expect(() => loadLicensePolicy(repo, {...options, licensePolicy: true, staged: true})).toThrow('require --license-policy-ref');
    fs.rmSync(path.join(repo, '.guardscan'), {recursive: true});
    expect(() => loadLicensePolicy(repo, {...options, licensePolicy: true})).toThrow('was not found');
    expect(() => loadLicensePolicy(repo, {licensePolicy: true})).toThrow('require --licenses');
  });

  it('reads the committed policy at a ref, not the edited working tree', () => {
    write('.guardscan/license-policy.yml', 'deny: [GPL-3.0-only]\n');
    git('add', '.guardscan');
    git('commit', '-qm', 'policy');
    write('.guardscan/license-policy.yml', 'deny: [MIT]\n');
    const loaded = loadLicensePolicy(repo, {...options, licensePolicyRef: 'HEAD'});
    expect([...loaded!.deny]).toEqual(['gpl-3.0-only']);
    expect(loaded?.commit).toMatch(/^[a-f0-9]{40}/);
  });

  it('rejects option-shaped, empty, conflicting, and unknown refs', () => {
    for (const ref of ['--output=/tmp/x', '-h', '']) {
      expect(() => loadLicensePolicy(repo, {...options, licensePolicyRef: ref})).toThrow('provide a ref');
    }
    expect(() => loadLicensePolicy(repo, {...options, licensePolicy: true, licensePolicyRef: 'HEAD'})).toThrow('Choose one');
    expect(() => loadLicensePolicy(repo, {...options, licensePolicyRef: 'no-such-ref'})).toThrow('could not be read');
  });
});

describe('built CLI', () => {
  it('reports denied, not-allowed and transitive violations and passes an acceptable OR expression', () => {
    write('.guardscan/license-policy.yml', 'allow: [MIT, Apache-2.0]\ndeny: [GPL-3.0-only]\n');
    const {status, findings} = run(['--license-policy']);
    expect(status).toBe(0);
    expect(findings.map(item => `${item.severity} ${item.description}`).sort()).toEqual([
      'high deep-gpl@1.0.0: GPL-3.0-only is on the license deny list',
      'medium plain@1.0.0: BSD-3-Clause is not on the license allow list',
    ]);
    expect(findings.find(item => item.severity === 'high')?.suggestion).toContain('direct-mit@1.0.0 > deep-gpl@1.0.0');
  });

  it('fails --ci on a denied license when the policy comes from a trusted ref', () => {
    write('.guardscan/license-policy.yml', 'deny: [GPL-3.0-only]\n');
    git('add', '.guardscan');
    git('commit', '-qm', 'policy');
    write('.guardscan/license-policy.yml', 'deny: [WTFPL]\n');
    const result = run(['--ci', '--license-policy-ref', 'HEAD'], true);
    expect(result.status).toBe(1);
    expect(result.findings.map(item => item.severity)).toEqual(['high']);
  });

  it('exits 2 for the working-tree policy under CI, an invalid policy, and an option-shaped ref', () => {
    write('.guardscan/license-policy.yml', 'deny: [GPL-3.0-only]\n');
    expect(run(['--ci', '--license-policy'], true)).toMatchObject({status: 2});
    expect(run(['--license-policy-ref', '--help'])).toMatchObject({status: 2});
    write('.guardscan/license-policy.yml', 'deny: nope\n');
    const invalid = run(['--license-policy']);
    expect(invalid.status).toBe(2);
    expect(invalid.text).toContain('license policy');
  });
});
