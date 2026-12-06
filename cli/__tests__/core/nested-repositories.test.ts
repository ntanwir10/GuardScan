// Checks that security walkers skip nested Git repositories and worktrees below the scan root, but never the root.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {analyzeDependencyInsights, HYGIENE_RULES} from '../../src/core/dependency-insights';
import {LOCCounter} from '../../src/core/loc-counter';
import {collectPackageInventory} from '../../src/core/package-inventory';
import {ScanEngine} from '../../src/core/scan-engine';

// One input each walker reports, taken from the scanners' coverage tests.
const TRIGGERS: Record<string, [string, string]> = {
  patterns: ['index.js', 'const execute = new Function(userInput);\n'],
  secrets: ['credentials.env', 'AWS_ACCESS_KEY_ID=AKIA1234567890123456\n'],
  api: ['route.ts', 'console.log("password", password);\n'],
  owasp: ['code.ts', 'eval(userInput);\n'],
  compliance: ['config.ts', 'const password = "secret";\n'],
  dockerfile: ['Dockerfile', 'FROM ubuntu:latest\n'],
  iac: ['main.tf', 'storage_encrypted = false\n'],
};
// `worktree` holds a `.git` file (a worktree or submodule) and `nested` a `.git` directory; `owned` is plain source.
const SKIPPED = ['worktree', 'nested'];
const parts = (file: string): string[] => file.split(/[\\/]/);
const inSkipped = (file: string): boolean => parts(file).some(part => SKIPPED.includes(part));

describe('nested Git repositories below the scan root', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-nested-repos-')));
    // The scan root is itself a worktree, as when GuardScan runs in one, and is still scanned.
    fs.writeFileSync(path.join(root, '.git'), 'gitdir: /elsewhere/.git/worktrees/root\n');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'root-app'}));
    for (const directory of ['owned', ...SKIPPED]) {
      fs.mkdirSync(path.join(root, directory));
      for (const [file, content] of Object.values(TRIGGERS)) {
        fs.writeFileSync(path.join(root, directory, file), content);
      }
      fs.writeFileSync(path.join(root, directory, 'imports.js'), `require("${directory}-only-package");\n`);
    }
    fs.writeFileSync(path.join(root, 'worktree', '.git'), 'gitdir: /elsewhere/.git/worktrees/worktree\n');
    fs.mkdirSync(path.join(root, 'nested', '.git'));
    fs.writeFileSync(path.join(root, 'nested', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(root, 'nested', 'package.json'), JSON.stringify({
      name: 'nested-app', dependencies: {'nested-dependency': '1.0.0'},
    }));
  });

  afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true});
  });

  it('keeps every security scanner out of them while scanning ordinary directories', async () => {
    const result = await new ScanEngine().runSecurityScan({
      repoPath: root,
      offline: true,
      includeVulnerabilities: false,
      includeGitHistory: false,
    });

    const scanned = Object.keys(TRIGGERS).filter(scanner => result.scannerResults
      .find(item => item.scanner === scanner)?.findings.some(finding => parts(finding.file).includes('owned')));
    expect(scanned).toEqual(Object.keys(TRIGGERS));
    const reported = [...result.findings, ...result.scannerResults.flatMap(item => item.findings)];
    expect(reported.filter(finding => inSkipped(finding.file))).toEqual([]);
  });

  it('keeps the package inventory and dependency insights to the scan root\'s own projects', async () => {
    const inventory = collectPackageInventory(root);
    expect(inventory.manifests.filter(inSkipped)).toEqual([]);

    const report = await analyzeDependencyInsights(inventory);
    const missing = report.findings
      .filter(finding => finding.ruleId === HYGIENE_RULES.missing)
      .map(finding => String(finding.metadata.package));
    expect(missing).toEqual(['owned-only-package']);
  });

  it('keeps LOC discovery, which selects the security command\'s files, out of them', async () => {
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const files = (await new LOCCounter().count()).fileBreakdown.map(file => file.path);
      expect(files).toEqual(expect.arrayContaining(['owned/index.js']));
      expect(files.filter(inSkipped)).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });
});
