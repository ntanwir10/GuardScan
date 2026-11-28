import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { GuardScanError } from '../utils/error-handler';
import { publishJsonNoReplace } from '../utils/private-state';
import { compareFindingOccurrences, findingOccurrences } from './finding-occurrence';
import type { FindingOccurrence, FindingOccurrenceIndex } from './finding-occurrence';
import { isWithinRoot, readInventoryText } from './package-inventory';
import { scanEngine, toSecretScanFinding } from './scan-engine';
import type { ScanEngineResult, ScanExecutionError } from './scan-engine';
import { isGuardScanReport } from './scan-ignored-directories';
import { MAX_SECRET_FILE_BYTES, SECRET_IGNORED_DIRECTORIES, SecretFinding, secretsDetector } from './secrets-detector';
import { blobSizes, readGitBlobs } from './staged-secrets';

const BASELINE_FORMAT = 'guardscan.secrets-baseline.v1';
const BASELINE_MAX_BYTES = 16 * 1024 * 1024;
const HEX_HASH = /^[a-f0-9]{64}$/;
const GIT_OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export type BaselineFindingState = 'new' | 'unchanged' | 'updated';

export interface BaselineSummary {
  mode: 'ref' | 'file' | 'capture';
  scope: 'committed-secrets' | 'working-tree-secrets';
  status: 'complete' | 'incomplete';
  baseCommit?: string;
  headCommit?: string;
  counts?: Record<BaselineFindingState | 'absent', number>;
}

export interface ScanBaseline {
  summary: BaselineSummary;
  states?: ReadonlyMap<string, BaselineFindingState>;
  absent?: readonly string[];
  error?: ScanExecutionError;
}

interface BaselineOptions {
  baselineRef?: string;
  baselineFile?: string;
  writeBaseline?: string;
  output?: string;
  runProjectCode?: boolean;
}

function baselineError(message: string): GuardScanError {
  return new GuardScanError(message, 'BASELINE_INCOMPLETE');
}

export function validateBaselineOptions(options: BaselineOptions): void {
  const selected = [options.baselineRef, options.baselineFile, options.writeBaseline].filter(value => value !== undefined);
  if (selected.length === 0) {return;}
  if (selected.length !== 1 || selected[0] === '') {
    throw baselineError('Choose exactly one of --baseline-ref, --baseline-file, and --write-baseline with a value.');
  }
  if (options.runProjectCode) {
    throw baselineError('Baseline operations require static analysis. Remove --run-project-code.');
  }
  const file = options.baselineFile ?? options.writeBaseline;
  if (file && options.output) {
    const output = path.resolve(options.output);
    // Look through parent aliases, as the report writer atomically replaces the final entry.
    if (path.resolve(file) === output || outputPath(file) === outputPath(output)) {
      throw baselineError('The report and baseline must use different paths.');
    }
  }
}

function outputPath(file: string): string {
  const absolute = path.resolve(file);
  try {
    return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  } catch {
    return absolute;
  }
}

function trustedFile(file: string, root: string): string {
  const absolute = path.resolve(file);
  const canonical = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  // Also protect a checkout when the command was launched from a subdirectory.
  const roots: fs.Stats[] = [];
  for (let ancestor = root; ; ancestor = path.dirname(ancestor)) {
    if (ancestor === root || fs.existsSync(path.join(ancestor, '.git'))) {
      if (isWithinRoot(ancestor, absolute) || isWithinRoot(ancestor, canonical)) {
        throw baselineError('Use a baseline file outside the scanned project and its Git checkout.');
      }
      roots.push(fs.statSync(ancestor));
    }
    if (ancestor === path.dirname(ancestor)) {break;}
  }
  for (let directory = path.dirname(canonical); ; directory = path.dirname(directory)) {
    const {dev, ino} = fs.statSync(directory);
    if (roots.some(rootDir => ino !== 0 && rootDir.dev === dev && rootDir.ino === ino)) {
      throw baselineError('Use a baseline file outside the scanned project and its Git checkout.');
    }
    if (directory === path.dirname(directory)) {break;}
  }
  return canonical;
}

function git(root: string, args: string[], input?: string, maxBuffer = 32 * 1024 * 1024): Buffer {
  try {
    return execFileSync('git', args, {
      cwd: root, input, maxBuffer, timeout: 30_000,
      env: {...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: ''},
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    throw baselineError('Git could not read a required ref or object. Fetch the trusted base and its objects before scanning.');
  }
}

function gitFields(root: string, args: string[]): string[] {
  const raw = git(root, args);
  const text = raw.toString('utf8');
  const fields = text.split('\0');
  if (fields.pop() !== '' || !Buffer.from(text).equals(raw)) {
    throw baselineError('Git returned paths that could not be decoded unambiguously.');
  }
  return fields;
}

function resolveCommit(root: string, ref: string): string {
  const commit = git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString('ascii').trim();
  if (!GIT_OID.test(commit)) {throw baselineError('Git could not resolve a commit for the comparison.');}
  return commit;
}

function gitSecrets(root: string, commit: string): SecretFinding[] {
  const entries = gitFields(root, ['ls-tree', '--full-tree', '-r', '-z', commit]).map(entry => {
    const match = /^([0-7]{6}) (blob|commit) ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !GIT_OID.test(match[3])) {throw baselineError('Git returned an invalid tree entry.');}
    const [, mode, , oid, file] = match;
    if (path.sep === '\\' && file.includes('\\')) {throw baselineError('A Git path cannot be represented on this platform.');}
    return {mode, oid, file, path: path.join(root, file), size: 0};
  });
  const environments = new Set(entries.filter(entry =>
    /^100/.test(entry.mode) && path.posix.basename(entry.file) === 'pyvenv.cfg'
  ).map(entry => path.posix.dirname(entry.file)));
  const blobs = entries.filter(entry => {
    if (entry.mode === '160000') {throw baselineError('A comparison commit contains unsupported submodule content.');}
    if (entry.mode === '120000' || isGuardScanReport(entry.file)) {return false;}
    const directories = entry.file.split('/').slice(0, -1);
    return !directories.some((dir, index) => SECRET_IGNORED_DIRECTORIES.has(dir) ||
      environments.has(directories.slice(0, index + 1).join('/')));
  });
  const sizes = blobSizes(root, blobs.map(blob => blob.oid), git);
  blobs.forEach((blob, index) => {
    blob.size = sizes[index];
    if (blob.size > MAX_SECRET_FILE_BYTES) {
      throw baselineError('A comparison commit has a file larger than the 2 MiB Git snapshot limit.');
    }
  });
  const secrets: SecretFinding[] = [];
  for (const {blob, content} of readGitBlobs(root, blobs, git)) {
    if (content.includes(0)) {continue;}
    const text = content.toString('utf8');
    if (/^version https:\/\/git-lfs\.github\.com\/spec\/v1(?:\r?\n|$)/.test(text)) {
      throw baselineError('A comparison commit contains unsupported Git LFS content.');
    }
    for (const finding of secretsDetector.scanContent(blob.path, text)) {secrets.push(finding);}
  }
  return secrets;
}

function exactRenames(root: string, base: string, head: string): Map<string, string> {
  const fields = gitFields(root, [
    'diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv',
    '--find-renames=100%', '--diff-filter=R', base, head, '--',
  ]);
  const names = new Map<string, string>();
  for (let index = 0; index < fields.length; index += 3) {
    const [, oldName, newName] = fields.slice(index, index + 3);
    if (fields[index] !== 'R100' || !oldName || !newName || names.has(oldName)) {
      throw baselineError('Git could not prove an unambiguous rename for the comparison.');
    }
    names.set(oldName, newName);
  }
  return names;
}

async function workingSecrets(root: string, report: string | undefined): Promise<SecretFinding[]> {
  let incomplete = false;
  const skipped = (): void => {incomplete = true;};
  const files = await secretsDetector.discoverFiles(root, skipped, report ? outputPath(report) : undefined);
  const findings = await secretsDetector.detectInFiles(files, skipped);
  if (incomplete) {throw baselineError('The working-tree secrets snapshot has unreadable or unsupported inputs.');}
  return findings;
}

async function snapshot(root: string, secrets: SecretFinding[], scope: BaselineSummary['scope']): Promise<ScanEngineResult> {
  return scanEngine.runSecurityScan({
    repoPath: root, files: [], offline: true, includeGitHistory: false,
    scannerTasks: [{
      scanner: 'secrets',
      run: () => Promise.resolve({
        findings: secrets.map(secret => toSecretScanFinding(secret, root)), ruleSetVersion: scope,
      }),
    }],
  });
}

function readBaseline(file: string): FindingOccurrenceIndex {
  if (!fs.lstatSync(file).isFile()) {throw baselineError('The trusted baseline must be a regular JSON file.');}
  const artifact = JSON.parse(readInventoryText(file, {maxBytes: BASELINE_MAX_BYTES, noFollow: true})) as
    {format?: unknown; index?: Partial<FindingOccurrenceIndex>} | null;
  const index = artifact?.index;
  if (artifact?.format !== BASELINE_FORMAT || typeof index?.version !== 'string' ||
      typeof index.engineVersion !== 'string' || index.complete !== true ||
      typeof index.rulesetDigest !== 'string' || !HEX_HASH.test(index.rulesetDigest) ||
      !Array.isArray(index.occurrences)) {
    throw baselineError('The trusted file is not a complete GuardScan secrets baseline. Use --write-baseline to capture one.');
  }
  const seen = new Set<string>();
  for (const occurrence of index.occurrences as readonly FindingOccurrence[]) {
    if (typeof occurrence?.id !== 'string' || !HEX_HASH.test(occurrence.id) || seen.has(occurrence.id) ||
        !Array.isArray(occurrence.fingerprints) || occurrence.fingerprints.length === 0 ||
        !occurrence.fingerprints.every((value: unknown) => typeof value === 'string' && HEX_HASH.test(value))) {
      throw baselineError('The trusted file has invalid baseline occurrences.');
    }
    seen.add(occurrence.id);
  }
  return index as FindingOccurrenceIndex;
}

function entriesByFingerprint(index: FindingOccurrenceIndex): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const {id, fingerprints} of index.occurrences) {
    for (const fingerprint of fingerprints) {
      const ids = result.get(fingerprint) ?? new Set<string>();
      ids.add(id);
      result.set(fingerprint, ids);
    }
  }
  return result;
}

export async function runScanBaseline(
  options: BaselineOptions, repoPath: string, security: ScanEngineResult
): Promise<ScanBaseline | undefined> {
  const mode = options.baselineRef !== undefined ? 'ref' :
    options.baselineFile !== undefined ? 'file' : options.writeBaseline !== undefined ? 'capture' : undefined;
  if (!mode) {return undefined;}
  const scope = mode === 'ref' ? 'committed-secrets' : 'working-tree-secrets';
  const summary: BaselineSummary = {mode, scope, status: 'incomplete'};
  try {
    const root = fs.realpathSync(repoPath);
    let prior: FindingOccurrenceIndex | undefined;
    let head: FindingOccurrenceIndex;
    if (mode === 'ref') {
      const top = git(root, ['rev-parse', '--show-toplevel']).toString('utf8').replace(/\r?\n$/, '');
      if (fs.realpathSync(top) !== root) {throw baselineError('Run --baseline-ref from the Git checkout root.');}
      if (git(root, ['rev-parse', '--is-shallow-repository']).toString('ascii').trim() !== 'false') {
        throw baselineError('The Git checkout is shallow. Fetch full history before using --baseline-ref.');
      }
      const baseCommit = summary.baseCommit = resolveCommit(root, options.baselineRef!);
      const headCommit = summary.headCommit = resolveCommit(root, 'HEAD');
      const base = await snapshot(root, gitSecrets(root, baseCommit), scope);
      prior = findingOccurrences(base, exactRenames(root, baseCommit, headCommit));
      head = baseCommit === headCommit ? prior : findingOccurrences(await snapshot(root, gitSecrets(root, headCommit), scope));
    } else {
      const file = trustedFile((options.baselineFile ?? options.writeBaseline)!, root);
      if (mode === 'file') {prior = readBaseline(file);}
      head = findingOccurrences(await snapshot(root, await workingSecrets(root, options.output), scope));
      if (mode === 'capture') {
        if (!head.complete) {throw baselineError('The working-tree secrets snapshot is incomplete.');}
        const artifact = {format: BASELINE_FORMAT, index: head};
        if (Buffer.byteLength(JSON.stringify(artifact)) > BASELINE_MAX_BYTES) {
          throw baselineError('The baseline exceeds the 16 MiB limit.');
        }
        if (!publishJsonNoReplace(file, artifact, {privateParent: false})) {
          throw baselineError('The baseline output already exists. Choose a new baseline path.');
        }
        return {summary: {...summary, status: 'complete'}};
      }
    }
    if (!prior) {throw baselineError('A trusted secrets baseline was not available.');}
    const comparison = compareFindingOccurrences(prior, head);
    if (comparison.status === 'incompatible') {
      throw baselineError(`Secrets baseline comparison is incomplete (${comparison.reason}).`);
    }
    const previous = new Map(prior.occurrences.map(entry => [entry.id, new Set(entry.fingerprints)]));
    const report = entriesByFingerprint(findingOccurrences(security));
    const counts = {new: comparison.added.length, unchanged: 0, updated: 0, absent: comparison.removed.length};
    const stateById = new Map<string, BaselineFindingState>();
    for (const {id, fingerprints} of head.occurrences) {
      const before = previous.get(id);
      const state = !before ? 'new' : fingerprints.length === before.size &&
        fingerprints.every(fingerprint => before.has(fingerprint)) ? 'unchanged' : 'updated';
      if (state !== 'new') {counts[state]++;}
      stateById.set(id, state);
    }
    const states = new Map<string, BaselineFindingState>();
    for (const [fingerprint, ids] of entriesByFingerprint(head)) {
      // A dirty replacement can have the same masked v1 fingerprint as the committed credential.
      const actual = report.get(fingerprint);
      if (actual?.size !== ids.size || [...ids].some(id => !actual.has(id))) {continue;}
      const matched = [...ids].map(id => stateById.get(id));
      states.set(fingerprint, matched.includes('new') ? 'new' : matched.includes('updated') ? 'updated' : 'unchanged');
    }
    return {summary: {...summary, status: 'complete', counts}, states, absent: comparison.removed};
  } catch (error) {
    return {
      summary,
      error: {
        scanner: 'baseline', code: 'BASELINE_INCOMPLETE', retryable: false,
        message: error instanceof GuardScanError ? error.message :
          'The secrets baseline could not be read, captured, or compared.',
      },
    };
  }
}

export function describeBaseline(summary: BaselineSummary): string {
  const {status, scope, counts, mode} = summary;
  if (!counts) {return `Secrets baseline ${mode === 'capture' ? 'capture' : 'comparison'} (${scope}) ${status}`;}
  return `Secrets baseline (${scope}) found ${counts.new} new, ${counts.unchanged} unchanged, ` +
    `${counts.updated} updated, and ${counts.absent} absent occurrence(s)`;
}
