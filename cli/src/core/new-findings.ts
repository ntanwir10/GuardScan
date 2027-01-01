// Compares a scan with a scan of the base commit, so a gate can count only the findings a change adds.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GuardScanError } from '../utils/error-handler';
import { secretCredentialDigests } from './finding-occurrence';
import type { PackageInventory } from './package-inventory';
import type { BaselineFindingState, ScanBaseline } from './scan-baseline';
import { annotateBaselineFindings } from './scan-engine';
import type { ScanEngineResult, ScanFile, ScanFinding } from './scan-engine';
import { blobSizes, readGitBlobs } from './staged-secrets';
import { GIT_OBJECT_ID, readLocalGit, resolveGitCommit } from './trusted-git';

// Larger files are left out of the base copy, so any findings in them count as new.
const MAX_BASE_FILE_BYTES = 16 * 1024 * 1024;

/** A scan of the base copy, and its dependencies when the command reports vulnerable ones. */
export interface BaseScan {
  result: ScanEngineResult;
  inventory?: PackageInventory;
}

export interface ComparisonBase {
  baseCommit: string;
  headCommit: string;
}

function comparisonError(message: string): GuardScanError {
  return new GuardScanError(message, 'NEW_SINCE_UNAVAILABLE');
}

/** The commit this change started from: the merge base with `ref`, or `ref` itself when history is too shallow to tell. */
export function resolveComparisonBase(root: string, ref: string): ComparisonBase {
  let headCommit: string;
  let refCommit: string;
  try {
    headCommit = resolveGitCommit(root, 'HEAD');
    refCommit = resolveGitCommit(root, ref);
  } catch {
    throw comparisonError('--new-since needs a Git checkout and a commit that is available locally. Fetch the base ref before scanning.');
  }
  try {
    const mergeBase = readLocalGit(root, ['merge-base', refCommit, headCommit]).toString('ascii').trim();
    if (GIT_OBJECT_ID.test(mergeBase)) {return {baseCommit: mergeBase, headCommit};}
  } catch {
    // No common ancestor in a shallow clone: compare with the ref as given.
  }
  return {baseCommit: refCommit, headCommit};
}

function safeTreePath(file: string): boolean {
  return !(path.sep === '\\' && /[\\:]/.test(file)) &&
    file.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && !/^\.git$/i.test(segment));
}

/** The base copies of the files a scan selected, under their names in the base. Files the change adds have none. */
export function baseFilesFor(baseRoot: string, selected: readonly ScanFile[], renames: ReadonlyMap<string, string>): ScanFile[] {
  return selected.map(file => ({...file, path: renames.get(file.path) ?? file.path}))
    .filter(file => fs.existsSync(path.join(baseRoot, file.path)));
}

/** Write the base commit's regular files below `target`. No checkout, so no filters, hooks or links run. */
function writeBaseTree(root: string, commit: string, target: string): void {
  const index: string[] = [];
  const blobs: {oid: string; path: string; size: number}[] = [];
  // From a subdirectory, ls-tree lists only that subdirectory, with paths relative to it.
  const output = readLocalGit(root, ['ls-tree', '-r', '-z', commit], undefined, 256 * 1024 * 1024).toString('utf8');
  for (const entry of output.split('\0')) {
    const match = /^(100[0-7]{3}) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !GIT_OBJECT_ID.test(match[2]) || !safeTreePath(match[3])) {continue;}
    index.push(entry);
    blobs.push({oid: match[2], path: match[3], size: 0});
  }
  const sizes = blobSizes(root, blobs.map(blob => blob.oid));
  blobs.forEach((blob, position) => {blob.size = sizes[position];});
  for (const {blob, content} of readGitBlobs(root, blobs.filter(item => item.size <= MAX_BASE_FILE_BYTES))) {
    const file = path.join(target, ...blob.path.split('/'));
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content, {mode: 0o600});
  }
  // Walkers keep ignored directories that Git tracks, so the copy needs an index. Objects are not needed for that.
  readLocalGit(target, ['init', '-q', '--template=', ...(commit.length === 64 ? ['--object-format=sha256'] : [])]);
  readLocalGit(target, ['update-index', '-z', '--index-info'], index.map(entry => `${entry}\0`).join(''));
}

/** New path to old path, for files Git detects as renamed between the two commits. */
function renamedFiles(root: string, {baseCommit, headCommit}: ComparisonBase): Map<string, string> {
  const fields = readLocalGit(root, [
    'diff', '--name-status', '-z', '--relative', '--no-ext-diff', '--no-textconv', '--find-renames', '--diff-filter=R',
    baseCommit, headCommit, '--',
  ]).toString('utf8').split('\0');
  const names = new Map<string, string>();
  for (let index = 0; index + 2 < fields.length; index += 3) {names.set(fields[index + 2], fields[index + 1]);}
  return names;
}

/**
 * Git shows the oldest commit of a shallow clone as if it added every file. For those commits, the files that really
 * differ from the base, by 8-character commit ID. Empty in a full clone.
 */
function shallowChanges(root: string, {baseCommit}: ComparisonBase, addedCommits: ReadonlySet<string>): Map<string, Set<string>> {
  const changes = new Map<string, Set<string>>();
  const file = path.resolve(root, readLocalGit(root, ['rev-parse', '--git-path', 'shallow']).toString('utf8').trim());
  if (!fs.existsSync(file)) {return changes;}
  for (const commit of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!GIT_OBJECT_ID.test(commit) || !addedCommits.has(commit.slice(0, 8))) {continue;}
    const names = readLocalGit(root, ['-c', 'diff.relative=false', 'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', baseCommit, commit, '--']);
    changes.set(commit.slice(0, 8), new Set(names.toString('utf8').split('\0')));
  }
  return changes;
}

const PRIVATE_KEY_RULE = 'guardscan.secret.private-key';

/**
 * Reads the source line of a finding, so that a moved line matches and a changed one does not. A private key without
 * a digest (one inside a string, for example) is read to its END line, since its first line says nothing about the key.
 */
function lineReader(root: string): (finding: ScanFinding) => string {
  const files = new Map<string, string[]>();
  return finding => {
    const {file, line, ruleId} = finding;
    if (!line || file.startsWith('<') || file.startsWith('commit:')) {return '';}
    let lines = files.get(file);
    if (!lines) {
      try {
        lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
      } catch {
        lines = [];
      }
      files.set(file, lines);
    }
    if (ruleId === PRIVATE_KEY_RULE && secretCredentialDigests(finding).length === 0) {
      const end = lines.findIndex((text, index) => index >= line - 1 && text.includes('-----END '));
      return lines.slice(line - 1, end < 0 ? undefined : end + 1).map(text => text.trim()).join('\n');
    }
    return (lines[line - 1] ?? '').trim();
  };
}

function identity(finding: ScanFinding, file: string, text: string): string {
  // The digest tells two credentials apart where the line does not, such as the body of a private key.
  return JSON.stringify([finding.ruleId, file, finding.description, text, [...secretCredentialDigests(finding)].sort()]);
}

function dependencyKey(ecosystem: unknown, name: unknown, version: unknown, lockfile: string): string {
  return JSON.stringify([ecosystem, name, version, lockfile]);
}

/** History of a shallow clone: what its oldest commits really change, and where the scan root and HEAD are. */
interface ShallowHistory {
  changes: ReadonlyMap<string, ReadonlySet<string>>;
  head: string;
  /** The scan root below the repository root, ending in `/`, or empty. Patches name files from the repository root. */
  prefix: string;
}

/**
 * When HEAD is the oldest commit of a shallow clone, its patch is the whole committed tree. The tree comparison has then
 * already judged the same credentials, with more context than a patch gives. Accept its verdict for a rule in a file only
 * if it saw exactly as many findings there and none is new.
 */
function unchangedInTree(
  findings: readonly ScanFinding[], states: ReadonlyMap<string, BaselineFindingState>, {head, prefix}: ShallowHistory
): (finding: ScanFinding) => boolean {
  const key = (finding: ScanFinding, file: unknown): string => JSON.stringify([finding.ruleId, file]);
  const tree = new Map<string, {count: number; added: boolean}>();
  const history = new Map<string, number>();
  for (const finding of findings) {
    if (finding.file === `commit:${head}`) {
      const name = key(finding, finding.metadata?.historyFile);
      history.set(name, (history.get(name) ?? 0) + 1);
    } else if (!finding.file.startsWith('commit:')) {
      const name = key(finding, prefix + finding.file);
      const seen = tree.get(name) ?? {count: 0, added: false};
      tree.set(name, {count: seen.count + 1, added: seen.added || states.get(finding.fingerprint) !== 'unchanged'});
    }
  }
  return finding => {
    if (finding.file !== `commit:${head}`) {return false;}
    const name = key(finding, finding.metadata?.historyFile);
    const seen = tree.get(name);
    return seen !== undefined && !seen.added && seen.count === history.get(name);
  };
}

/** Mark each finding of `head` as new or unchanged against `base`, a scan of the files under `baseRoot`. */
function classifyFindings(
  head: ScanEngineResult, headRoot: string, {result: base, inventory}: BaseScan, baseRoot: string,
  renames: ReadonlyMap<string, string>, addedCommits: ReadonlySet<string>, shallow: ShallowHistory
): {states: Map<string, BaselineFindingState>; absent: number} {
  const known = new Map<string, number>();
  const baseDigests = new Set<string>();
  const baseLine = lineReader(baseRoot);
  for (const finding of base.findings) {
    const key = identity(finding, finding.file, baseLine(finding));
    known.set(key, (known.get(key) ?? 0) + 1);
    for (const digest of secretCredentialDigests(finding)) {baseDigests.add(digest);}
  }
  // Whether a change adds a vulnerable package depends only on the versions in the base, so its advisories are not
  // looked up: that would need the network or a snapshot for a directory that is about to be deleted.
  const baseDependencies = new Set(inventory?.coordinates.map(item =>
    dependencyKey(item.ecosystem, item.name, item.exactVersion, item.lockfilePath)));
  const states = new Map<string, BaselineFindingState>();
  const headLine = lineReader(headRoot);
  const isHistory = (finding: ScanFinding): boolean => finding.file.startsWith('commit:');
  for (const finding of head.findings.filter(item => !isHistory(item))) {
    const baseFile = renames.get(finding.file) ?? finding.file;
    if (finding.scanners.includes('dependencies')) {
      const {ecosystem, package: name, version} = finding.metadata ?? {};
      states.set(finding.fingerprint, baseDependencies.has(dependencyKey(ecosystem, name, version, baseFile)) ? 'unchanged' : 'new');
      continue;
    }
    const key = identity(finding, baseFile, headLine(finding));
    const count = known.get(key) ?? 0;
    if (count > 0) {known.set(key, count - 1);}
    states.set(finding.fingerprint, count > 0 ? 'unchanged' : 'new');
  }
  const judgedInTree = unchangedInTree(head.findings, states, shallow);
  for (const finding of head.findings.filter(isHistory)) {
    // The base copy has no history. A commit this change adds also shows lines it did not add, and can repeat a
    // credential the base already had.
    const digests = secretCredentialDigests(finding);
    const commit = finding.file.slice('commit:'.length);
    const source = finding.metadata?.historyFile;
    const changed = shallow.changes.get(commit);
    // Git escapes unusual names in a patch, so a name with a backslash is not proof that the file is unchanged.
    const sameAsBase = changed !== undefined && typeof source === 'string' && !source.includes('\\') &&
      (!changed.has(source) || judgedInTree(finding));
    const old = !addedCommits.has(commit) || finding.metadata?.historyLineAdded === false || sameAsBase ||
      (digests.length > 0 && digests.every(digest => baseDigests.has(digest)));
    states.set(finding.fingerprint, old ? 'unchanged' : 'new');
  }
  return {states, absent: [...known.values()].reduce((total, count) => total + count, 0)};
}

/** The result with each finding marked, for the policy and the reports. Call it after suppressions are applied. */
export function markNewFindings(result: ScanEngineResult, comparison: ScanBaseline | undefined): ScanEngineResult {
  return comparison ? {...result, findings: annotateBaselineFindings(result.findings, comparison)} : result;
}

/**
 * Scan a copy of the base commit with `scanBase` and compare `head` with it. Anything the base scan could not see
 * counts as new, so an incomplete base scan makes the gate stricter and never hides a finding.
 */
export async function compareWithBaseCommit(
  root: string, comparison: ComparisonBase, head: ScanEngineResult,
  scanBase: (baseRoot: string, renames: ReadonlyMap<string, string>) => Promise<BaseScan>
): Promise<ScanBaseline> {
  const baseRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-base-')));
  try {
    let renames: Map<string, string>;
    let addedCommits: Set<string>;
    let shallow: ShallowHistory;
    try {
      writeBaseTree(root, comparison.baseCommit, baseRoot);
      renames = renamedFiles(root, comparison);
      addedCommits = new Set(readLocalGit(root, ['rev-list', `${comparison.baseCommit}..${comparison.headCommit}`])
        .toString('ascii').split('\n').filter(Boolean).map(commit => commit.slice(0, 8)));
      shallow = {
        changes: shallowChanges(root, comparison, addedCommits),
        head: comparison.headCommit.slice(0, 8),
        prefix: readLocalGit(root, ['rev-parse', '--show-prefix']).toString('utf8').replace(/\r?\n$/, ''),
      };
    } catch {
      throw comparisonError('The base commit could not be read. Fetch it and its files before using --new-since.');
    }
    const {states, absent} = classifyFindings(head, root, await scanBase(baseRoot, renames), baseRoot, renames, addedCommits, shallow);
    const added = [...states.values()].filter(state => state === 'new').length;
    return {
      summary: {
        mode: 'new-since', scope: 'all-findings', status: 'complete', ...comparison,
        counts: {new: added, unchanged: states.size - added, updated: 0, absent},
      },
      states,
    };
  } finally {
    fs.rmSync(baseRoot, {recursive: true, force: true});
  }
}
