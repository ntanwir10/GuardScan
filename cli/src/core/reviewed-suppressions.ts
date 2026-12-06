// Reads the reviewed-suppressions policy file and marks matching findings as suppressed.
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { entriesByFingerprint, findingOccurrences } from './finding-occurrence';
import { readInventoryText } from './package-inventory';
import type { ScanEngineResult, ScanExecutionError } from './scan-engine';
import { isGitCheckoutRoot, readLocalGit, resolveGitCommit } from './trusted-git';

const POLICY_PATH = '.guardscan/suppressions.yml';
const MAX_POLICY_BYTES = 256 * 1024;
const MAX_ENTRIES = 2000;
const OCCURRENCE_ID = /^[a-f0-9]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface ReviewedSuppressionOptions {
  suppressions?: boolean;
  suppressionsRef?: string;
  ci?: boolean;
  staged?: boolean;
}

export interface SuppressionAnnotation {
  occurrenceIds?: string[];
  suppression?: { entries: number[] };
}

export interface SuppressionSummary {
  source: 'working-tree' | 'ref';
  commit?: string;
  status: 'complete' | 'invalid';
  suppressed: number;
  expired: { entry: number; expires: string }[];
}

interface ReviewedPolicy {
  source: SuppressionSummary['source'];
  commit?: string;
  error?: ScanExecutionError;
  expired: SuppressionSummary['expired'];
  ids: Map<string, number>;
  rules: Map<string, number>;
}

interface SuppressionTarget {
  ids: readonly string[];
  ruleId: string;
  file: string;
  requiresId: boolean;
}

export class InvalidPolicyFile extends Error {}
class InvalidSuppression extends InvalidPolicyFile {}

function invalid(message: string): ScanExecutionError {
  return {scanner: 'suppressions', code: 'SUPPRESSIONS_INVALID', message, retryable: false};
}

function directoryEntry(file: string): fs.Stats | undefined {
  return fs.lstatSync(file, {throwIfNoEntry: false});
}

export function readWorkingPolicy(
  root: string, policyPath = POLICY_PATH, label = 'suppression policy', maxBytes = MAX_POLICY_BYTES
): string | undefined {
  const parent = directoryEntry(path.join(root, '.guardscan'));
  if (!parent) {return undefined;}
  if (!parent.isDirectory()) {throw new InvalidPolicyFile('The working-tree .guardscan path must be a directory.');}
  const file = path.join(root, policyPath);
  const stat = directoryEntry(file);
  if (!stat) {return undefined;}
  if (!stat.isFile()) {throw new InvalidPolicyFile(`The working-tree ${label} must be a regular file.`);}
  return readInventoryText(file, {maxBytes, noFollow: true});
}

export function readCommittedPolicy(
  root: string, commit: string, policyPath = POLICY_PATH, label = 'suppression policy', maxBytes = MAX_POLICY_BYTES
): string | undefined {
  const entry = readLocalGit(root, ['ls-tree', '--full-tree', '-z', commit, '--', policyPath],
    undefined, 1024).toString('utf8');
  if (entry === '') {return undefined;}
  const escaped = policyPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^100(?:644|755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\\t${escaped}\\0$`).exec(entry);
  if (!match) {throw new InvalidPolicyFile(`The committed ${label} must be a regular Git blob.`);}
  return readLocalGit(root, ['cat-file', 'blob', match[1]], undefined, maxBytes).toString('utf8');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE.test(value)) {return false;}
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function ruleKey(ruleId: string, file: string): string {
  return `${ruleId}\0${file}`;
}

function rulePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 &&
    !value.startsWith('commit:') && !value.startsWith('<') && !/^[A-Za-z]:/.test(value) &&
    !value.includes('\\') && ![...value].some(character => character.charCodeAt(0) < 32 || character === '\x7f') &&
    value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

function parsePolicy(content: string, policy: ReviewedPolicy, today: string): void {
  let parsed: unknown;
  try {
    parsed = yaml.load(content, {schema: yaml.JSON_SCHEMA});
  } catch {
    throw new InvalidSuppression('The suppression policy is not valid YAML.');
  }
  const root = record(parsed);
  const entries: readonly unknown[] | undefined = Array.isArray(root?.suppressions) ? root.suppressions : undefined;
  if (!root || Object.keys(root).length !== 1 || !entries || entries.length > MAX_ENTRIES) {
    throw new InvalidSuppression('The suppression policy must contain a suppressions list with at most 2000 entries.');
  }
  const selectors = new Set<string>();
  entries.forEach((value, index) => {
    const entry = index + 1;
    const item = record(value);
    if (!item || Object.keys(item).some(key => !['id', 'ruleId', 'path', 'reason', 'expires', 'owner'].includes(key)) ||
        !validText(item.reason, 1000) || !validDate(item.expires) ||
        (Object.prototype.hasOwnProperty.call(item, 'owner') && !validText(item.owner, 256))) {
      throw new InvalidSuppression(`Suppression entry ${entry} must have a reason and a valid YYYY-MM-DD expiry.`);
    }
    const hasId = Object.prototype.hasOwnProperty.call(item, 'id');
    const hasRule = Object.prototype.hasOwnProperty.call(item, 'ruleId') || Object.prototype.hasOwnProperty.call(item, 'path');
    let selector: string;
    if (hasId && !hasRule && typeof item.id === 'string' && OCCURRENCE_ID.test(item.id)) {
      selector = item.id;
    } else if (!hasId && typeof item.ruleId === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(item.ruleId) && rulePath(item.path)) {
      selector = ruleKey(item.ruleId, item.path);
    } else {
      throw new InvalidSuppression(`Suppression entry ${entry} must name an occurrence ID or an exact rule and repository-relative path.`);
    }
    if (selectors.has(selector)) {throw new InvalidSuppression(`Suppression entry ${entry} duplicates an earlier selector.`);}
    selectors.add(selector);
    if (item.expires < today) {
      policy.expired.push({entry, expires: item.expires});
    } else {
      (hasId ? policy.ids : policy.rules).set(selector, entry);
    }
  });
}

export function loadReviewedSuppressions(
  repoPath: string, options: ReviewedSuppressionOptions, now = new Date()
): ReviewedPolicy | undefined {
  const ref = options.suppressionsRef;
  if (ref === undefined && !options.suppressions) {return undefined;}
  const policy: ReviewedPolicy = {
    source: ref === undefined ? 'working-tree' : 'ref', expired: [], ids: new Map(), rules: new Map(),
  };
  try {
    if (ref !== undefined && (options.suppressions || !ref)) {
      throw new InvalidSuppression('Choose one suppression source and provide a ref for --suppressions-ref.');
    }
    if (options.suppressions && (options.ci || options.staged || /^(?:true|1)$/i.test(process.env.CI ?? ''))) {
      throw new InvalidSuppression('CI and staged scans require --suppressions-ref for reviewed suppressions.');
    }
    const root = fs.realpathSync(repoPath);
    let content: string | undefined;
    if (ref !== undefined) {
      if (!isGitCheckoutRoot(root)) {throw new InvalidSuppression('Use --suppressions-ref at the Git checkout root.');}
      policy.commit = resolveGitCommit(root, ref);
      content = readCommittedPolicy(root, policy.commit);
    } else {
      content = readWorkingPolicy(root);
    }
    if (content !== undefined) {parsePolicy(content, policy, now.toISOString().slice(0, 10));}
  } catch (error) {
    policy.error = invalid(error instanceof InvalidPolicyFile ? error.message :
      'The suppression policy could not be read. Check the file or fetch the trusted ref and its objects.');
  }
  return policy;
}

export function applyReviewedSuppressions<T>(
  policy: ReviewedPolicy, findings: readonly T[], targetFor: (finding: T) => SuppressionTarget
): {findings: (T & SuppressionAnnotation)[]; summary: SuppressionSummary; error?: ScanExecutionError} {
  let error = policy.error;
  const annotated = findings.map(finding => {
    const {ids, ruleId, file, requiresId} = targetFor(finding);
    const report: T & SuppressionAnnotation = {...finding, ...(ids.length ? {occurrenceIds: [...ids]} : {})};
    if (error) {return report;}

    const byRule = policy.rules.get(ruleKey(ruleId, file));
    const byId = ids.map(id => policy.ids.get(id));
    if (byRule !== undefined && (requiresId || byId.some(entry => entry !== undefined))) {
      error = invalid(requiresId
        ? `Suppression entry ${byRule} must use an occurrence ID for a secret or critical finding.`
        : `Suppression entry ${byRule} overlaps an occurrence ID selector.`);
      return report;
    }
    const entries = byRule !== undefined ? [byRule] :
      ids.length && byId.every(entry => entry !== undefined) ? [...new Set(byId)] : [];
    if (entries.length) {report.suppression = {entries: entries.sort((a, b) => a - b)};}
    return report;
  });
  if (error) {annotated.forEach(finding => {delete finding.suppression;});}
  return {
    findings: annotated,
    summary: {
      source: policy.source, ...(policy.commit ? {commit: policy.commit} : {}),
      status: error ? 'invalid' : 'complete',
      suppressed: annotated.filter(finding => finding.suppression).length,
      expired: policy.expired,
    },
    error,
  };
}

export function reviewScanSuppressions(result: ScanEngineResult, policy: ReviewedPolicy | undefined): ScanEngineResult {
  if (!policy) {return result;}
  const ids = entriesByFingerprint(findingOccurrences(result));
  const reviewed = applyReviewedSuppressions(policy, result.findings, finding => ({
    ids: [...(ids.get(finding.fingerprint) ?? [])],
    ruleId: finding.ruleId,
    file: finding.file,
    requiresId: finding.severity === 'critical' || finding.scanners.includes('secrets') ||
      /secret|credential|hardcoded-key/.test(finding.ruleId),
  }));
  const annotations = new Map(reviewed.findings.map(({fingerprint, occurrenceIds, suppression}) => [
    fingerprint, {...(occurrenceIds ? {occurrenceIds} : {}), ...(suppression ? {suppression} : {})},
  ]));
  return {
    ...result,
    errors: reviewed.error ? [...result.errors, reviewed.error] : result.errors,
    suppressions: reviewed.summary,
    findings: reviewed.findings,
    scannerResults: result.scannerResults.map(scanner => ({
      ...scanner, findings: scanner.findings.map(finding => ({...finding, ...annotations.get(finding.fingerprint)})),
    })),
  };
}

export function suppressionReportLines(summary: SuppressionSummary | undefined): string[] {
  if (!summary) {return [];}
  const lines = [`Reviewed suppressions ${summary.status === 'invalid' ? 'invalid, ' : ''}` +
    `${summary.suppressed} suppressed finding(s), ${summary.expired.length} expired entr${summary.expired.length === 1 ? 'y' : 'ies'}`];
  for (const {entry, expires} of summary.expired) {lines.push(`Suppression entry ${entry} expired after ${expires}`);}
  return lines;
}
