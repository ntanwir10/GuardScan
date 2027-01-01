// Compares a scan with a scan of the base commit, so a gate can count only the findings a change adds.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GuardScanError } from '../utils/error-handler';
import { secretCredentialDigests } from './finding-occurrence';
import type { PackageInventory } from './package-inventory';
import type { BaselineFindingState, ScanBaseline } from './scan-baseline';
import { annotateBaselineFindings, toSecretScanFinding } from './scan-engine';
import type { ScanEngineResult, ScanFile, ScanFinding } from './scan-engine';
import { secretsDetector } from './secrets-detector';
import { blobSizes, readGitBlobs } from './staged-secrets';
import { GIT_OBJECT_ID, isolateGitLocation, readLocalGit, resolveGitCommit } from './trusted-git';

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
  const noHooks = ['-c', `core.hooksPath=${path.join(target, '.git', 'no-hooks')}`];
  readLocalGit(target, [...noHooks, 'init', '-q', '--template=', ...(commit.length === 64 ? ['--object-format=sha256'] : [])]);
  readLocalGit(target, [...noHooks, 'update-index', '-z', '--index-info'], index.map(entry => `${entry}\0`).join(''));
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

/** Files that differ between two commits, with each one's name in the older commit. */
type ChangedFiles = ReadonlyMap<string, string>;

/**
 * Git shows the oldest commits of a shallow clone as if they added every file. For each of those this change adds, by
 * 8-character commit ID, the files that really differ from the base. Empty in a full clone.
 */
function shallowChanges(root: string, {baseCommit}: ComparisonBase, addedCommits: ReadonlySet<string>): Map<string, ChangedFiles> {
  const changes = new Map<string, ChangedFiles>();
  const file = path.resolve(root, readLocalGit(root, ['rev-parse', '--git-path', 'shallow']).toString('utf8').trim());
  if (!fs.existsSync(file)) {return changes;}
  for (const commit of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!GIT_OBJECT_ID.test(commit) || !addedCommits.has(commit.slice(0, 8))) {continue;}
    const fields = readLocalGit(root, [
      '-c', 'diff.relative=false', 'diff', '--name-status', '-z', '--no-ext-diff', '--find-renames', baseCommit, commit, '--',
    ]).toString('utf8').split('\0');
    const files = new Map<string, string>();
    for (let index = 0; index + 1 < fields.length;) {
      const renamed = /^[RC]/.test(fields[index]);
      files.set(fields[index + (renamed ? 2 : 1)], fields[index + 1]);
      index += renamed ? 3 : 2;
    }
    changes.set(commit.slice(0, 8), files);
  }
  return changes;
}

/** A finding from a commit's patch. The path alone is no proof: `commit:name` is also a valid file name. */
function isHistoryFinding(finding: ScanFinding): boolean {
  return finding.file.startsWith('commit:') && typeof finding.metadata?.historyLineAdded === 'boolean';
}

const PRIVATE_KEY_RULE = 'guardscan.secret.private-key';

/**
 * The source line of a finding. A private key without a digest (one inside a string, for example) is read to its END
 * line, since its first line says nothing about the key.
 */
function findingText(finding: ScanFinding, lines: readonly string[]): string {
  const start = (finding.line ?? 0) - 1;
  if (finding.ruleId === PRIVATE_KEY_RULE && secretCredentialDigests(finding).length === 0) {
    const end = lines.findIndex((text, index) => index >= start && text.includes('-----END '));
    return lines.slice(start, end < 0 ? undefined : end + 1).map(text => text.trim()).join('\n');
  }
  return (lines[start] ?? '').trim();
}

/** Reads the text of a finding from its file, so that a moved line matches and a changed one does not. */
function lineReader(root: string): (finding: ScanFinding) => string {
  const files = new Map<string, string[]>();
  return finding => {
    const {file, line} = finding;
    if (!line || isHistoryFinding(finding)) {return '';}
    let lines = files.get(file);
    if (!lines) {
      try {
        lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
      } catch {
        lines = [];
      }
      files.set(file, lines);
    }
    return findingText(finding, lines);
  };
}

function identity(finding: ScanFinding, file: string, text: string): string {
  // The digest tells two credentials apart where the line does not, such as the body of a private key.
  return JSON.stringify([finding.ruleId, file, finding.description, text, [...secretCredentialDigests(finding)].sort()]);
}

function dependencyKey(ecosystem: unknown, name: unknown, version: unknown, lockfile: string): string {
  return JSON.stringify([ecosystem, name, version, lockfile]);
}

/**
 * Whether a file in the oldest commit of a shallow clone holds only credentials its base version has. Git's patch for
 * that commit cannot tell, because it shows the whole file as added.
 */
function credentialsInBase(root: string, baseCommit: string): (commit: string, file: string, baseFile: string, ruleId: string) => boolean {
  const verdicts = new Map<string, boolean>();
  const credentials = (commit: string, file: string, ruleId: string): string[] => {
    const text = readLocalGit(root, ['cat-file', 'blob', `${commit}:${file}`]).toString('utf8');
    const lines = text.split('\n');
    return secretsDetector.scanContent(file, text).map(secret => toSecretScanFinding(secret, root))
      .filter(finding => finding.ruleId === ruleId).map(finding => identity(finding, '', findingText(finding, lines)));
  };
  return (commit, file, baseFile, ruleId) => {
    const key = JSON.stringify([commit, file, ruleId]);
    let verdict = verdicts.get(key);
    if (verdict === undefined) {
      try {
        const remaining = credentials(baseCommit, baseFile, ruleId);
        const current = credentials(commit, file, ruleId);
        verdict = current.length > 0 && current.every(credential => {
          const index = remaining.indexOf(credential);
          if (index >= 0) {remaining.splice(index, 1);}
          return index >= 0;
        });
      } catch {
        // No such file in the base, or Git cannot read one of them: count its credentials as new.
        verdict = false;
      }
      verdicts.set(key, verdict);
    }
    return verdict;
  };
}

/** Mark each finding of `head` as new or unchanged against `base`, a scan of the files under `baseRoot`. */
function classifyFindings(
  head: ScanEngineResult, headRoot: string, {result: base, inventory}: BaseScan, baseRoot: string,
  renames: ReadonlyMap<string, string>, addedCommits: ReadonlySet<string>, shallow: ReadonlyMap<string, ChangedFiles>, baseCommit: string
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
  for (const finding of head.findings.filter(item => !isHistoryFinding(item))) {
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
  const unchangedCredentials = credentialsInBase(headRoot, baseCommit);
  for (const finding of head.findings.filter(isHistoryFinding)) {
    // The base copy has no history. A commit this change adds also shows lines it did not add, and can repeat a
    // credential the base already had.
    const digests = secretCredentialDigests(finding);
    const commit = finding.file.slice('commit:'.length);
    const source = finding.metadata?.historyFile;
    const changed = shallow.get(commit);
    // Read both versions even if Git lists no change, so a name this misread counts as new. Git escapes unusual names.
    const sameAsBase = changed !== undefined && typeof source === 'string' && !source.includes('\\') &&
      unchangedCredentials(commit, source, changed.get(source) ?? source, finding.ruleId);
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
  const endIsolation = isolateGitLocation(baseRoot);
  try {
    let renames: Map<string, string>;
    let addedCommits: Set<string>;
    let shallow: Map<string, ChangedFiles>;
    try {
      writeBaseTree(root, comparison.baseCommit, baseRoot);
      renames = renamedFiles(root, comparison);
      addedCommits = new Set(readLocalGit(root, ['rev-list', `${comparison.baseCommit}..${comparison.headCommit}`])
        .toString('ascii').split('\n').filter(Boolean).map(commit => commit.slice(0, 8)));
      shallow = shallowChanges(root, comparison, addedCommits);
    } catch {
      throw comparisonError('The base commit could not be read. Fetch it and its files before using --new-since.');
    }
    const {states, absent} = classifyFindings(head, root, await scanBase(baseRoot, renames), baseRoot, renames, addedCommits, shallow, comparison.baseCommit);
    const added = [...states.values()].filter(state => state === 'new').length;
    return {
      summary: {
        mode: 'new-since', scope: 'all-findings', status: 'complete', ...comparison,
        counts: {new: added, unchanged: states.size - added, updated: 0, absent},
      },
      states,
    };
  } finally {
    endIsolation();
    fs.rmSync(baseRoot, {recursive: true, force: true});
  }
}
