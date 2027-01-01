// Builds stable identities for findings so the baseline and suppression features can match them across scans.
import { createHash } from 'node:crypto';
import type { ScanEngineResult, ScanFinding } from './scan-engine';
import type { Finding } from '../utils/reporter';

export const OCCURRENCE_VERSION = 'occurrence/v2';

type OccurrenceSource =
  | {kind: 'secret'; credentials: Map<string, {ruleId: string; digest: string}>}
  | {kind: 'dependency'; ecosystem: string; name: string; version: string};

const sources = new WeakMap<Finding, OccurrenceSource>();

export function setDependencyOccurrenceSource(finding: Finding, ecosystem: string, name: string, version: string): void {
  sources.set(finding, {kind: 'dependency', ecosystem, name, version});
}

export function setSecretOccurrenceSource(finding: ScanFinding, digests: readonly string[]): void {
  const {ruleId} = finding;
  sources.set(finding, {
    kind: 'secret',
    credentials: new Map(digests.map(digest => [JSON.stringify([ruleId, digest]), {ruleId, digest}])),
  });
}

/** Digests of the credentials behind a secret finding. Internal: never serialize them. */
export function secretCredentialDigests(finding: Finding): readonly string[] {
  const source = sources.get(finding);
  return source?.kind === 'secret' ? [...source.credentials.values()].map(credential => credential.digest) : [];
}

export function copyOccurrenceSource(from: Finding, to: Finding): void {
  const source = sources.get(from);
  if (!source) {return;}
  const existing = sources.get(to);
  if (!existing) {
    sources.set(to, source.kind === 'secret' ? {kind: 'secret', credentials: new Map(source.credentials)} : source);
  } else if (source.kind === 'secret' && existing.kind === 'secret') {
    for (const [key, credential] of source.credentials) {existing.credentials.set(key, credential);}
  }
}

export interface FindingOccurrence {
  readonly id: string;
  readonly fingerprints: readonly string[];
}

export interface FindingOccurrenceIndex {
  readonly version: string;
  readonly engineVersion: string;
  readonly rulesetDigest: string;
  readonly complete: boolean;
  readonly occurrences: readonly FindingOccurrence[];
}

type Incompatibility = 'identity-version' | 'engine-version' | 'ruleset' | 'incomplete-coverage';

export type FindingOccurrenceComparison =
  | {status: 'incompatible'; reason: Incompatibility}
  | {status: 'compatible'; unchanged: string[]; added: string[]; removed: string[]};

type OccurrenceInput = Pick<ScanFinding, 'file' | 'line' | 'ruleId' | 'fingerprint'> &
  {description: string; source?: OccurrenceSource};
type Compatibility = Omit<FindingOccurrenceIndex, 'occurrences'>;
const indexes = new WeakMap<ScanEngineResult, {
  inputs: readonly OccurrenceInput[];
  index: FindingOccurrenceIndex;
}>();

export function recordFindingOccurrences(result: ScanEngineResult, engineVersion: string, rulesetDigest: string): void {
  const inputs = result.findings.map(finding => {
    const {file, line, ruleId, description, fingerprint} = finding;
    return {
      file, line, ruleId, fingerprint,
      description: description.replace(/\s+/g, ' ').trim().toLowerCase(),
      source: sources.get(finding),
    };
  });
  // Same-line descriptions give ties a stable order independent of the line-based v1 hash.
  inputs.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) ||
    (a.description < b.description ? -1 : a.description > b.description ? 1 : 0));
  const complete = result.status === 'complete' && result.scannerResults.every(scanner => scanner.status !== 'failed') &&
    inputs.every(input => input.source?.kind !== 'secret' || input.source.credentials.size > 0);
  const compatibility = {version: OCCURRENCE_VERSION, engineVersion, rulesetDigest, complete};
  indexes.set(result, {inputs, index: buildIndex(inputs, compatibility)});
}

/** Read a live scan's private index. Rename mappings are old-to-new paths verified by the comparison caller. */
export function findingOccurrences(
  result: ScanEngineResult,
  provenRenames?: ReadonlyMap<string, string>
): FindingOccurrenceIndex {
  const saved = indexes.get(result);
  if (!saved) {throw new Error('Occurrence identities require a live scan result.');}
  if (!provenRenames?.size) {return saved.index;}
  validateRenames(saved.inputs, provenRenames);
  return buildIndex(saved.inputs, saved.index, provenRenames);
}

function isRepositoryPath(value: string): boolean {
  return !value.startsWith('commit:') && !value.startsWith('<') && !value.includes('\0') &&
    !/^[A-Za-z]:\//.test(value) &&
    value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

function validateRenames(inputs: readonly OccurrenceInput[], renames: ReadonlyMap<string, string>): void {
  const destinations = new Set<string>();
  const unchanged = new Set(inputs.map(input => input.file).filter(file => !renames.has(file)));
  for (const [oldPath, newPath] of renames) {
    if (!isRepositoryPath(oldPath) || !isRepositoryPath(newPath) || destinations.has(newPath) || unchanged.has(newPath)) {
      throw new Error('Occurrence rename mappings must identify distinct repository paths.');
    }
    destinations.add(newPath);
  }
}

function buildIndex(
  inputs: readonly OccurrenceInput[],
  {version, engineVersion, rulesetDigest, complete}: Compatibility,
  renames?: ReadonlyMap<string, string>
): FindingOccurrenceIndex {
  const ordinals = new Map<string, number>();
  const occurrences = new Map<string, Set<string>>();
  const append = (id: string, fingerprint: string): void => {
    const fingerprints = occurrences.get(id) ?? new Set<string>();
    fingerprints.add(fingerprint);
    occurrences.set(id, fingerprints);
  };
  const next = (group: string): number => {
    const ordinal = (ordinals.get(group) ?? 0) + 1;
    ordinals.set(group, ordinal);
    return ordinal;
  };
  for (const {file, ruleId, description, fingerprint, source} of inputs) {
    const logicalPath = renames?.get(file) ?? file;
    if (source?.kind === 'dependency') {
      append(dependencyOccurrenceId(ruleId, source.ecosystem, source.name, source.version), fingerprint);
    } else if (source?.kind === 'secret') {
      for (const credential of source.credentials.values()) {
        const key = JSON.stringify(['secret', credential.ruleId, logicalPath, credential.digest]);
        append(occurrenceId(key, next(key)), fingerprint);
      }
    } else {
      const group = JSON.stringify(['finding', ruleId, logicalPath]);
      const key = JSON.stringify([group, description]);
      append(occurrenceId(key, next(key)), fingerprint);
    }
  }
  const entries = Object.freeze([...occurrences.keys()].sort().map(id => Object.freeze({
    id, fingerprints: Object.freeze([...(occurrences.get(id) ?? [])].sort()),
  })));
  return Object.freeze({version, engineVersion, rulesetDigest, complete, occurrences: entries});
}

function occurrenceId(key: string, ordinal?: number): string {
  return createHash('sha256').update(JSON.stringify([OCCURRENCE_VERSION, key, ordinal])).digest('hex');
}

export function dependencyOccurrenceId(ruleId: string, ecosystem: string, name: string, version: string): string {
  return occurrenceId(JSON.stringify(['dependency', ruleId, ecosystem, name, version]));
}

export function entriesByFingerprint(index: FindingOccurrenceIndex): Map<string, Set<string>> {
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

export function compareFindingOccurrences(
  baseline: FindingOccurrenceIndex,
  current: FindingOccurrenceIndex
): FindingOccurrenceComparison {
  if (baseline.version !== OCCURRENCE_VERSION || current.version !== OCCURRENCE_VERSION) {
    return {status: 'incompatible', reason: 'identity-version'};
  }
  if (baseline.engineVersion !== current.engineVersion) {return {status: 'incompatible', reason: 'engine-version'};}
  if (!baseline.complete || !current.complete) {return {status: 'incompatible', reason: 'incomplete-coverage'};}
  if (baseline.rulesetDigest !== current.rulesetDigest) {return {status: 'incompatible', reason: 'ruleset'};}
  const before = new Set(baseline.occurrences.map(entry => entry.id));
  const after = new Set(current.occurrences.map(entry => entry.id));
  return {
    status: 'compatible',
    unchanged: [...after].filter(id => before.has(id)).sort(),
    added: [...after].filter(id => !before.has(id)).sort(),
    removed: [...before].filter(id => !after.has(id)).sort(),
  };
}
