// Checks what security walkers skip below the scan root: nested Git repositories and untracked directories that
// .gitignore excludes. Ignored files and tracked content are still scanned, and the root never is skipped.
import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {analyzeDependencyInsights, HYGIENE_RULES} from '../../src/core/dependency-insights';
import {LOCCounter} from '../../src/core/loc-counter';
import {collectPackageInventory} from '../../src/core/package-inventory';
import {ScanEngine} from '../../src/core/scan-engine';
import {walkScope} from '../../src/core/scan-ignored-directories';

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
// `worktree` holds a `.git` file (a worktree or submodule), `nested` a `.git` directory, and `generated` is
// ignored and untracked. `committed` is ignored too, but Git tracks its files. `owned` is plain source.
const SKIPPED = ['worktree', 'nested', 'generated'];
const parts = (file: string): string[] => file.split(/[\\/]/);
const inSkipped = (file: string): boolean => parts(file).some(part => SKIPPED.includes(part));

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
    cwd, stdio: 'pipe',
  });
}

function temporaryDirectory(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-scan-scope-')));
}

describe('scan scope below the scan root', () => {
  let root: string;

  beforeEach(() => {
    root = temporaryDirectory();
    git(root, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'root-app'}));
    for (const directory of ['owned', 'committed', ...SKIPPED]) {
      fs.mkdirSync(path.join(root, directory));
      for (const [file, content] of Object.values(TRIGGERS)) {
        fs.writeFileSync(path.join(root, directory, file), content);
      }
      fs.writeFileSync(path.join(root, directory, 'imports.js'), `require("${directory}-only-package");\n`);
    }
    fs.writeFileSync(path.join(root, 'worktree', '.git'), 'gitdir: /elsewhere/.git/worktrees/worktree\n');
    fs.mkdirSync(path.join(root, 'nested', '.git'));
    fs.writeFileSync(path.join(root, 'nested', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    for (const directory of ['nested', 'generated']) {
      fs.writeFileSync(path.join(root, directory, 'package.json'), JSON.stringify({
        name: `${directory}-app`, dependencies: {[`${directory}-dependency`]: '1.0.0'},
      }));
    }
    git(root, 'add', 'committed');
    git(root, 'commit', '-q', '-m', 'tracked before it was ignored');
    fs.writeFileSync(path.join(root, '.gitignore'), 'generated/\ncommitted/\n.env.local\n');
    fs.writeFileSync(path.join(root, '.env.local'), 'AWS_ACCESS_KEY_ID=AKIA1234567890123456\n');
  });

  afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true});
  });

  it('keeps every security scanner out of skipped directories while scanning the rest', async () => {
    const result = await new ScanEngine().runSecurityScan({
      repoPath: root,
      offline: true,
      includeVulnerabilities: false,
      includeGitHistory: false,
    });
    const reports = (scanner: string, directory: string): boolean => result.scannerResults
      .find(item => item.scanner === scanner)?.findings.some(finding => parts(finding.file).includes(directory)) === true;

    expect(Object.keys(TRIGGERS).filter(scanner => reports(scanner, 'owned'))).toEqual(Object.keys(TRIGGERS));
    // Compliance applies .gitignore even to tracked files, so it alone leaves `committed` out.
    expect(Object.keys(TRIGGERS).filter(scanner => reports(scanner, 'committed')))
      .toEqual(Object.keys(TRIGGERS).filter(scanner => scanner !== 'compliance'));
    expect(reports('secrets', '.env.local')).toBe(true);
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

  it('keeps LOC discovery, which selects the security command\'s files, out of skipped directories', async () => {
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

describe('walkScope without a usable Git index', () => {
  let root: string;

  beforeEach(() => {
    root = temporaryDirectory();
    fs.mkdirSync(path.join(root, 'generated'));
    fs.writeFileSync(path.join(root, '.gitignore'), 'generated/\n');
  });

  afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true});
  });

  it('applies .gitignore as written outside a repository', () => {
    expect(walkScope(root).skipsDirectory(path.join(root, 'generated'))).toBe(true);
  });

  it('skips nested repositories but no ignored directory when Git cannot list tracked files', () => {
    fs.writeFileSync(path.join(root, '.git'), 'gitdir: /nonexistent/.git/worktrees/root\n');
    fs.mkdirSync(path.join(root, 'nested', '.git'), {recursive: true});
    const scope = walkScope(root);
    expect(scope.skipsDirectory(path.join(root, 'generated'))).toBe(false);
    expect(scope.skipsDirectory(path.join(root, 'nested'))).toBe(true);
  });
});

describe('walkScope root spelling', () => {
  let root: string;

  afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true});
  });

  it('never checks the root itself, however its path is spelled', () => {
    root = temporaryDirectory();
    git(root, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(root, 'owned'));
    fs.mkdirSync(path.join(root, 'nested', '.git'), {recursive: true});
    // Globs return `/` on Windows; a trailing separator gives the same spelling mismatch on every platform.
    const scope = walkScope(`${root}${path.sep}`);
    expect(scope.skipsFile(path.join(root, 'owned', 'index.js'))).toBe(false);
    expect(scope.skipsFile(`${root}/nested/index.js`)).toBe(true);
  });
});

describe('walkScope with tracked files under a nested .git', () => {
  let root: string;

  afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true});
  });

  it('keeps a directory whose files this repository tracks, even after it gains a .git', () => {
    root = temporaryDirectory();
    git(root, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(root, 'tracked'));
    fs.writeFileSync(path.join(root, 'tracked', 'requirements.txt'), 'requests==2.31.0\n');
    git(root, 'add', 'tracked');
    git(root, 'commit', '-q', '-m', 'tracked');
    fs.mkdirSync(path.join(root, 'tracked', '.git'));
    fs.mkdirSync(path.join(root, 'untracked', '.git'), {recursive: true});
    const scope = walkScope(root);
    expect(scope.skipsDirectory(path.join(root, 'tracked'))).toBe(false);
    expect(scope.skipsDirectory(path.join(root, 'untracked'))).toBe(true);
  });
});
