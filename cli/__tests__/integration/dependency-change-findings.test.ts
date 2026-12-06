import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GuardScanResultEnvelope } from '../../src/core/scan-engine';

const cli = path.resolve(__dirname, '../../dist/index.js');
let scratch: string;
let repo: string;

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-depfind-')));
  repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
});
afterEach(() => fs.rmSync(scratch, {recursive: true, force: true}));

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args],
    {cwd: repo, stdio: 'pipe'});
}
function lock(packages: Record<string, {version: string; hasInstallScript?: boolean}>): void {
  const names = Object.keys(packages);
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({name: 'app', version: '1.0.0', license: 'MIT', dependencies: Object.fromEntries(names.map(n => [n, '*']))}));
  fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({
    name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {'': {name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map(n => [n, '*']))},
      ...Object.fromEntries(names.map(n => [`node_modules/${n}`, packages[n]]))},
  }));
}
function scan(args: string[]): GuardScanResultEnvelope {
  const output = path.join(scratch, 'out.json');
  const child = spawnSync(process.execPath, [cli, 'scan', '--offline', '--no-cve', '--skip-ai', '--skip-tests', '--skip-perf', '--skip-mutation',
    '--format', 'json', '--output', output, ...args], {
    cwd: repo, encoding: 'utf8', timeout: 60_000,
    env: {...process.env, GUARDSCAN_HOME: path.join(scratch, 'home'), GUARDSCAN_TELEMETRY: '0', GUARDSCAN_NO_TELEMETRY: 'true'},
  });
  expect(child.status).toBe(0);
  return JSON.parse(fs.readFileSync(output, 'utf8')) as GuardScanResultEnvelope;
}
const scripted = (report: GuardScanResultEnvelope, name: string) => report.security.findings.filter(finding =>
  /install-script$|install-script-added$/.test(finding.ruleId) && finding.description.startsWith(`${name}@`));

describe('install-script findings with --baseline-ref', () => {
  it('reports a newly scripted package once, and leaves runs without a baseline unchanged', () => {
    git('init', '-q', '-b', 'main');
    lock({fresh: {version: '1.0.0'}, old: {version: '1.0.0', hasInstallScript: true}});
    git('add', '.');
    git('commit', '-qm', 'base');
    lock({fresh: {version: '1.1.0', hasInstallScript: true}, old: {version: '1.0.0', hasInstallScript: true}});

    const compared = scan(['--baseline-ref', 'HEAD']);
    expect(scripted(compared, 'fresh').map(finding => finding.ruleId)).toEqual(['guardscan.dependency.install-script-added']);
    // A package that already had its script is not newly scripted: the generic finding stays.
    expect(scripted(compared, 'old').map(finding => finding.ruleId)).toEqual(['guardscan.dependency.install-script']);

    const plain = scan([]);
    expect(scripted(plain, 'fresh').map(finding => finding.ruleId)).toEqual(['guardscan.dependency.install-script']);
    expect(scripted(plain, 'old').map(finding => finding.ruleId)).toEqual(['guardscan.dependency.install-script']);
    expect(plain.security.findings.some(finding => finding.ruleId === 'guardscan.dependency.install-script-added')).toBe(false);
  });

  it('emits no install-script-added finding with --no-dependency-insights, but keeps the table', () => {
    git('init', '-q', '-b', 'main');
    lock({fresh: {version: '1.0.0'}});
    git('add', '.');
    git('commit', '-qm', 'base');
    lock({fresh: {version: '1.1.0', hasInstallScript: true}});
    const report = scan(['--baseline-ref', 'HEAD', '--no-dependency-insights']);
    expect(report.security.findings.filter(finding => /install-script/.test(finding.ruleId))).toEqual([]);
    expect((report as unknown as {dependencyChanges: {counts: {upgraded: number}}}).dependencyChanges.counts.upgraded).toBe(1);
  });
});
