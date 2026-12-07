// Compares dependency manifests between two git revisions and reports added, removed and changed packages.
// Flags newly added install scripts. Used by the scan command.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import semver from 'semver';
import { GuardScanError } from '../utils/error-handler';
import { installScriptEvidence } from './dependency-insights';
import type { DependencyInsightFinding } from './dependency-insights';
import {
  collectPackageInventory, DependencyCoordinate, DependencyScope, IGNORED_DIRS, isRequirementsInventoryFile, isTargetInventoryFile,
  isWithinRoot, PackageEcosystem, PackageInventory,
} from './package-inventory';
import { isNestedGitRepository } from './scan-ignored-directories';
import { blobSizes, readGitBlobs } from './staged-secrets';
import { GIT_OBJECT_ID, isGitCheckoutRoot, readLocalGit, resolveGitCommit } from './trusted-git';

export const DEPENDENCY_CHANGE_RULE = 'guardscan.dependency.install-script-added';
const MAX_BASE_FILE_BYTES = 32 * 1024 * 1024;
// A base coordinate from a lockless manifest says nothing about scripts, so it cannot support a "gained" claim.
const SCRIPT_LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml']);
const MAX_LISTED_CHANGES = 500;
const MAX_REASONS = 10;

export type DependencyChangeKind = 'added' | 'removed' | 'upgraded' | 'downgraded' | 'changed';

export interface DependencyChange {
  ecosystem: PackageEcosystem;
  package: string;
  change: DependencyChangeKind;
  from?: string;
  to?: string;
  direct: boolean;
  scope: DependencyScope;
  manifestPath: string;
  /** Review evidence only: the active lockfile records an install script now and did not before. */
  installScript?: 'added' | 'gained';
}

export interface DependencyChangesReport {
  status: 'complete' | 'incomplete';
  baseCommit?: string;
  counts: {added: number; removed: number; upgraded: number; downgraded: number; changed: number; unchanged: number};
  changes: DependencyChange[];
  /** True when `changes` was cut at the listing limit; `counts` stay exact. */
  truncated?: boolean;
  /** Why the comparison cannot claim to be complete; never contains absolute paths. */
  incompleteReasons: string[];
}

// The listing is capped, but review evidence is not: findings come from the full comparison.
const scriptedChanges = new WeakMap<DependencyChangesReport, DependencyChange[]>();

export function installScriptChanges(report: DependencyChangesReport): DependencyChange[] {
  return scriptedChanges.get(report) ?? report.changes.filter(change => change.installScript);
}

export function emptyChangeCounts(): DependencyChangesReport['counts'] {
  return {added: 0, removed: 0, upgraded: 0, downgraded: 0, changed: 0, unchanged: 0};
}

function ls(root: string, commit: string): Array<{mode: string; oid: string; file: string}> {
  const raw = readLocalGit(root, ['ls-tree', '--full-tree', '-r', '-z', commit]);
  const text = raw.toString('utf8');
  const fields = text.split('\0');
  if (fields.pop() !== '' || !Buffer.from(text).equals(raw)) {
    throw new GuardScanError('Git returned paths that could not be decoded unambiguously.', 'DEPENDENCY_CHANGES_INCOMPLETE');
  }
  return fields.map(entry => {
    const match = /^([0-7]{6}) (blob|commit) ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !GIT_OBJECT_ID.test(match[3])) {
      throw new GuardScanError('Git returned an invalid tree entry.', 'DEPENDENCY_CHANGES_INCOMPLETE');
    }
    return {mode: match[1], oid: match[3], file: match[4]};
  });
}

const MAX_INCLUDED_FILES = 200;

/** In-repository `-r`/`-c` include targets of a requirements file, as repository-relative paths. */
function requirementIncludes(file: string, text: string): string[] {
  const targets: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const match = raw.trim().match(/^(?:-r|--requirement|-c|--constraint)(?:=|\s+)(.+)$/);
    if (!match) {continue;}
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1].trim()));
    if (target !== '..' && !target.startsWith('../') && !path.posix.isAbsolute(target)) {targets.push(target);}
  }
  return targets;
}

/** Writes the commit's dependency files (and the requirement files they include) into `dir`. */
function materialize(root: string, commit: string, dir: string, reasons: string[]): void {
  const tree = ls(root, commit);
  const byFile = new Map(tree.map(entry => [entry.file, entry]));
  const selected = new Set(tree.filter(entry => !entry.file.split('/').some(part => IGNORED_DIRS.has(part)) &&
    isTargetInventoryFile(entry.file)).map(entry => entry.file));
  const included = new Set<string>();
  let written = 0;
  for (let pending = [...selected]; pending.length > 0;) {
    const blobs: Array<{path: string; oid: string; size: number; file: string}> = [];
    for (const file of pending) {
      const entry = byFile.get(file)!;
      if (entry.mode === '160000') {continue;}
      if (entry.mode === '120000') {
        reasons.push(`base: symlinked inventory file skipped (${file})`);
        continue;
      }
      const destination = path.join(dir, ...file.split('/'));
      if (file.split('/').includes('..') || !isWithinRoot(dir, destination)) {
        reasons.push(`base: unsafe path skipped (${file})`);
        continue;
      }
      blobs.push({path: destination, oid: entry.oid, size: 0, file});
    }
    const sizes = blobSizes(root, blobs.map(blob => blob.oid), readLocalGit);
    const kept = blobs.filter((blob, index) => {
      blob.size = sizes[index];
      if (blob.size <= MAX_BASE_FILE_BYTES) {return true;}
      reasons.push(`base: file over the size limit skipped (${blob.file})`);
      return false;
    });
    pending = [];
    for (const {blob, content} of readGitBlobs(root, kept, readLocalGit)) {
      fs.mkdirSync(path.dirname(blob.path), {recursive: true});
      fs.writeFileSync(blob.path, content, {flag: 'wx'});
      if (!isRequirementsInventoryFile(blob.file) && !included.has(blob.file)) {continue;}
      for (const target of requirementIncludes(blob.file, content.toString('utf8'))) {
        if (selected.has(target) || !byFile.has(target)) {continue;}
        if (++written > MAX_INCLUDED_FILES) {reasons.push('base: too many requirement includes'); return;}
        selected.add(target);
        included.add(target);
        pending.push(target);
      }
    }
  }
}

type ScriptEvidence = ReturnType<typeof installScriptEvidence>;

// Script evidence reads the lockfiles again, so it must run before the temp dir is removed.
function baseInventory(root: string, commit: string, reasons: string[]): {inventory: PackageInventory; scripts: ScriptEvidence} {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-base-')));
  try {
    materialize(root, commit, dir, reasons);
    const inventory = collectPackageInventory(dir);
    return {inventory, scripts: installScriptEvidence(inventory)};
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

function comparable(version: string): string | null {
  const text = version.replace(/^v/, '');
  const padded = /^\d+(?:\.\d+){0,2}$/.test(text) ? text.split('.').concat(['0', '0']).slice(0, 3).join('.') : text;
  return semver.valid(padded);
}

function highest(versions: readonly string[]): string | undefined {
  const valid = versions.map(version => ({version, parsed: comparable(version)}))
    .filter((entry): entry is {version: string; parsed: string} => entry.parsed !== null);
  return valid.length === versions.length && valid.length > 0
    ? valid.sort((a, b) => semver.compare(a.parsed, b.parsed)).pop()!.version : undefined;
}

function summarize(coordinates: readonly DependencyCoordinate[]): Pick<DependencyChange, 'direct' | 'scope' | 'manifestPath'> {
  const first = [...coordinates].sort((a, b) => Number(b.direct) - Number(a.direct) ||
    a.manifestPath.localeCompare(b.manifestPath))[0];
  const scope = coordinates.some(c => c.scope === 'runtime') ? 'runtime' : first.scope;
  return {direct: coordinates.some(c => c.direct), scope, manifestPath: first.manifestPath};
}

function groupByPackage(inventory: PackageInventory): Map<string, DependencyCoordinate[]> {
  const groups = new Map<string, DependencyCoordinate[]>();
  for (const coordinate of inventory.coordinates) {
    const key = `${coordinate.ecosystem}\0${coordinate.name}`;
    const group = groups.get(key);
    if (group) {group.push(coordinate);} else {groups.set(key, [coordinate]);}
  }
  return groups;
}

function inventoryGaps(side: 'base' | 'head', inventory: PackageInventory): string[] {
  return inventory.errors.map(error => `${side}: ${error.file} (${error.code})`);
}

/** Pure comparison of two inventories; install-script claims are made only where both sides can tell. */
export function compareInventories(
  base: PackageInventory, head: PackageInventory, reasons: string[] = [], baseScripts: ScriptEvidence = installScriptEvidence(base)
): DependencyChangesReport {
  const before = groupByPackage(base);
  const after = groupByPackage(head);
  const headScripts = installScriptEvidence(head);
  const counts = emptyChangeCounts();
  const changes: DependencyChange[] = [];
  const versions = (group: readonly DependencyCoordinate[] | undefined): string[] =>
    [...new Set((group ?? []).map(coordinate => coordinate.exactVersion))].sort();

  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const baseGroup = before.get(key);
    const headGroup = after.get(key);
    const from = versions(baseGroup);
    const to = versions(headGroup);
    const removedVersions = from.filter(version => !to.includes(version));
    const addedVersions = to.filter(version => !from.includes(version));
    const script: DependencyChange['installScript'] = headScripts.packages.has(key) && (!baseGroup || (!baseScripts.packages.has(key) &&
      baseGroup.every(coordinate => SCRIPT_LOCKFILES.has(path.posix.basename(coordinate.lockfilePath)) &&
        !baseScripts.notDeterminable.has(coordinate.lockfilePath))))
      ? (baseGroup ? 'gained' : 'added') : undefined;
    if (removedVersions.length === 0 && addedVersions.length === 0 && !script) {counts.unchanged++; continue;}
    let kind: DependencyChangeKind | undefined;
    if (baseGroup && headGroup && removedVersions.length === 0 && addedVersions.length === 0) {kind = 'changed';}
    else if (!baseGroup) {kind = 'added';}
    else if (!headGroup) {kind = 'removed';}
    else if (removedVersions.length === 0) {kind = 'added';}
    else if (addedVersions.length === 0) {kind = 'removed';}
    else {
      const previous = highest(removedVersions);
      const next = highest(addedVersions);
      const order = previous && next ? semver.compare(comparable(previous)!, comparable(next)!) : 0;
      kind = order < 0 ? 'upgraded' : order > 0 ? 'downgraded' : 'changed';
    }
    if (removedVersions.length === 0 && addedVersions.length === 0) {
      counts.unchanged++;
    } else {
      counts[kind]++;
    }
    const [ecosystem, name] = key.split('\0') as [PackageEcosystem, string];
    changes.push({
      ecosystem, package: name, change: kind,
      ...(from.length > 0 ? {from: from.join(', ')} : {}),
      ...(to.length > 0 ? {to: to.join(', ')} : {}),
      ...summarize(headGroup ?? baseGroup!),
      ...(script ? {installScript: script} : {}),
    });
  }
  changes.sort((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.package.localeCompare(b.package));
  const gaps = [...reasons, ...inventoryGaps('base', base), ...inventoryGaps('head', head)];
  const report: DependencyChangesReport = {
    status: gaps.length === 0 ? 'complete' : 'incomplete',
    counts,
    changes: changes.slice(0, MAX_LISTED_CHANGES),
    ...(changes.length > MAX_LISTED_CHANGES ? {truncated: true} : {}),
    incompleteReasons: gaps.slice(0, MAX_REASONS).concat(gaps.length > MAX_REASONS ? [`${gaps.length - MAX_REASONS} more`] : []),
  };
  scriptedChanges.set(report, changes.filter(change => change.installScript));
  return report;
}

/** The base skips gitlinks, so the head side must not read inventory files inside submodules either. */
function excludeSubmodules(root: string, head: PackageInventory, reasons: string[]): PackageInventory {
  // Only current gitlinks: a path that was a submodule at the base but holds tracked files now is real content.
  const paths = new Set(ls(root, resolveGitCommit(root, 'HEAD')).filter(entry => entry.mode === '160000').map(entry => entry.file));
  if (paths.size === 0) {return head;}
  const inside = (file: string): boolean => [...paths].some(prefix => file === prefix || file.startsWith(`${prefix}/`));
  const coordinates = head.coordinates.filter(c => !inside(c.manifestPath) && !inside(c.lockfilePath));
  const errors = head.errors.filter(error => !inside(error.file));
  const manifests = head.manifests.filter(file => !inside(file));
  // The inventory already skips a checked-out submodule (it holds a .git); dependency content there is excluded too.
  const skippedContent = [...paths].some(file => {
    const directory = path.join(root, file);
    try {
      // Like the inventory walk: no link out of the repository, so nothing outside it is read.
      if (!fs.lstatSync(directory).isDirectory() || !isWithinRoot(root, fs.realpathSync(directory))) {return false;}
    } catch {
      return false;
    }
    if (!isNestedGitRepository(directory)) {return false;}
    const inventory = collectPackageInventory(directory);
    return inventory.coordinates.length > 0 || inventory.errors.length > 0 || inventory.manifests.length > 0;
  });
  if (coordinates.length !== head.coordinates.length || errors.length !== head.errors.length || manifests.length !== head.manifests.length ||
    skippedContent) {
    reasons.push('head: submodule content is excluded from the comparison');
  }
  return {...head, coordinates, errors, manifests};
}

/** Compares the dependencies committed at `ref` with the working tree's inventory. Never throws. */
export function compareDependenciesToRef(repoPath: string, ref: string, head: PackageInventory): DependencyChangesReport {
  const incomplete = (reason: string, baseCommit?: string): DependencyChangesReport =>
    ({status: 'incomplete', baseCommit, counts: emptyChangeCounts(), changes: [], incompleteReasons: [reason]});
  let baseCommit: string | undefined;
  try {
    const root = fs.realpathSync(repoPath);
    if (!isGitCheckoutRoot(root)) {return incomplete('Run --baseline-ref from the Git checkout root.');}
    baseCommit = resolveGitCommit(root, ref);
    const reasons: string[] = [];
    const base = baseInventory(root, baseCommit, reasons);
    const compared = compareInventories(base.inventory, excludeSubmodules(root, head, reasons), reasons, base.scripts);
    const report = {...compared, baseCommit};
    scriptedChanges.set(report, installScriptChanges(compared));
    return report;
  } catch {
    return incomplete('Git could not read the base ref or its dependency files.', baseCommit);
  }
}

export function dependencyChangeFindings(report: DependencyChangesReport): DependencyInsightFinding[] {
  return installScriptChanges(report).map(change => ({
    severity: 'low',
    category: 'Dependency change',
    file: change.manifestPath,
    description: `${change.package}@${change.to ?? '?'} newly declares an install script (${change.installScript}); review evidence, not a verdict`,
    suggestion: 'Review the package\'s install-time script before merging; install with --ignore-scripts or allow only trusted packages to run scripts.',
    ruleId: DEPENDENCY_CHANGE_RULE,
    metadata: {ecosystem: change.ecosystem, package: change.package, version: change.to, change: change.change, direct: change.direct, scope: change.scope},
  }));
}

const cell = (text: string): string => text.replace(/[|\r\n]/g, ' ');

export function dependencyChangesMarkdown(report: DependencyChangesReport): string {
  const {counts} = report;
  const lines = ['', '### Dependency changes', '',
    `- Status: ${report.status}${report.status === 'incomplete' ? ' (partial comparison; unchanged or missing packages are not proof)' : ''}`,
    `- Added ${counts.added}, removed ${counts.removed}, upgraded ${counts.upgraded}, downgraded ${counts.downgraded}, ` +
      `changed ${counts.changed}, unchanged ${counts.unchanged}`];
  for (const reason of report.incompleteReasons) {lines.push(`- Gap: ${cell(reason)}`);}
  if (report.changes.length > 0) {
    lines.push('', '| Ecosystem | Package | Change | From | To | Type | Scope | Install script |', '|---|---|---|---|---|---|---|---|');
    for (const c of report.changes) {
      lines.push(`| ${c.ecosystem} | ${cell(c.package)} | ${c.change} | ${cell(c.from ?? '')} | ${cell(c.to ?? '')} | ` +
        `${c.direct ? 'direct' : 'transitive'} | ${c.scope} | ${c.installScript ? `${c.installScript} (review)` : ''} |`);
    }
    if (report.truncated) {lines.push('', `Listing truncated at ${MAX_LISTED_CHANGES} changes.`);}
  }
  return lines.join('\n');
}

export function describeDependencyChanges(report: DependencyChangesReport): string {
  const {counts} = report;
  return `Dependency changes (${report.status}): ${counts.added} added, ${counts.removed} removed, ` +
    `${counts.upgraded} upgraded, ${counts.downgraded} downgraded, ${counts.changed} changed`;
}
