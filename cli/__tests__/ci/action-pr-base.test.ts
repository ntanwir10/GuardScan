// Runs the Action's "Find the pull request base" script against checkouts like the ones actions/checkout makes.
import {execFileSync, spawnSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {pathToFileURL} from 'url';
import * as yaml from 'js-yaml';

interface Step {name: string; if?: string; run?: string}
const action = yaml.load(fs.readFileSync(path.resolve(__dirname, '../../../action.yml'), 'utf8')) as {
  inputs: Record<string, {default: string}>; runs: {steps: Step[]};
};
const step = action.runs.steps.find(item => item.name === 'Find the pull request base')!;
let scratch: string;

const git = (cwd: string, ...args: string[]): string => execFileSync('git', [
  '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args,
], {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();

function findBase(cwd: string, env: Record<string, string>, help = '--new-since <ref>'): {sha: string; log: string} {
  const output = path.join(scratch, 'output');
  fs.writeFileSync(output, '');
  const result = spawnSync('bash', ['-c', `guardscan() { echo "${help}"; }\n${step.run}`], {
    cwd, encoding: 'utf8', env: {...process.env, GITHUB_OUTPUT: output, INPUT_COMMAND: 'security', ...env},
  });
  expect(result.status).toBe(0);
  return {sha: fs.readFileSync(output, 'utf8').replace(/^sha=/, '').trim(), log: result.stdout};
}

(process.platform === 'win32' ? describe.skip : describe)('pull request base', () => {
  let origin: string;
  let clone: string;
  let staleBase: string;
  let base: string;
  let head: string;
  let merge: string;

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-action-base-')));
    origin = path.join(scratch, 'origin');
    clone = path.join(scratch, 'clone');
    for (const directory of [origin, clone]) {
      fs.mkdirSync(directory);
      git(directory, 'init', '-q', '-b', 'main');
    }
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const commit = (file: string): string => {
      fs.writeFileSync(path.join(origin, file), file);
      git(origin, 'add', '.');
      git(origin, 'commit', '-qm', `add ${file}\n\nparent 0000000000000000000000000000000000000000`);
      return git(origin, 'rev-parse', 'HEAD');
    };
    staleBase = commit('a');
    git(origin, 'checkout', '-qb', 'feature');
    head = commit('b');
    git(origin, 'checkout', '-q', 'main');
    base = commit('c');
    git(origin, 'merge', '-q', '--no-ff', '-m', 'test merge', 'feature');
    merge = git(origin, 'rev-parse', 'HEAD');
    git(clone, 'remote', 'add', 'origin', pathToFileURL(origin).href);
  });

  afterEach(() => fs.rmSync(scratch, {recursive: true, force: true}));

  const shallow = (sha: string): void => {
    git(clone, 'fetch', '-q', '--depth=1', 'origin', sha);
    git(clone, 'checkout', '-q', sha);
  };

  it('uses the first parent of the test merge in a shallow checkout and fetches it', () => {
    shallow(merge);
    expect(findBase(clone, {GITHUB_SHA: merge, PR_BASE_SHA: staleBase}).sha).toBe(base);
    expect(() => git(clone, 'cat-file', '-e', `${base}^{tree}`)).not.toThrow();
  });

  it('uses the event base when the workflow checks out the pull request head', () => {
    shallow(head);
    expect(findBase(clone, {GITHUB_SHA: merge, PR_BASE_SHA: staleBase}).sha).toBe(staleBase);
  });

  it('counts every finding, with a warning, when it cannot compare', () => {
    shallow(merge);
    const old = findBase(clone, {GITHUB_SHA: merge, PR_BASE_SHA: staleBase}, 'no such option');
    expect(old).toMatchObject({sha: '', log: expect.stringContaining('::warning::')});
    git(clone, 'remote', 'set-url', 'origin', path.join(scratch, 'gone'));
    expect(findBase(clone, {GITHUB_SHA: merge, PR_BASE_SHA: staleBase}))
      .toMatchObject({sha: '', log: expect.stringContaining('could not be fetched')});
    expect(findBase(clone, {GITHUB_SHA: merge, PR_BASE_SHA: '--upload-pack=x', INPUT_COMMAND: 'scan'}).sha).toBe('');
  });
});

(process.platform === 'win32' ? it.skip : it).each([
  ['  --api   x\\n  --compliance   y', '--api --compliance'],
  ['  --offline   x', ''],
])('passes the optional checks only to a CLI that has them', (help, expected) => {
  const script = action.runs.steps.find(item => item.name === 'Run GuardScan')!.run!;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-action-run-'));
  try {
    const result = spawnSync('bash', ['-c',
      `guardscan() { if [ "$2" = --help ]; then printf '${help}\\n'; else echo "ARGS $*"; fi; }\n${script}`], {
      encoding: 'utf8', env: {
        ...process.env, GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: path.join(workspace, 'output'), INPUT_COMMAND: 'security',
        INPUT_SARIF_FILE: 'r.sarif', INPUT_FAIL_ON: 'high', INPUT_OFFLINE: 'false', INPUT_BASELINE_REF: '', NEW_SINCE: '',
        INPUT_API: 'true', INPUT_COMPLIANCE: 'true',
      },
    });
    expect({status: result.status, stderr: result.stderr}).toEqual({status: 0, stderr: ''});
    expect(result.stdout.trim().split('--fail-on high')[1].trim()).toBe(expected);
  } finally {
    fs.rmSync(workspace, {recursive: true, force: true});
  }
});

it('compares only pull_request events, by default', () => {
  expect(action.inputs['new-only'].default).toBe('true');
  expect(action.inputs.api.default).toBe('false');
  expect(action.inputs.compliance.default).toBe('false');
  expect(step.if).toContain("github.event_name == 'pull_request'");
});
