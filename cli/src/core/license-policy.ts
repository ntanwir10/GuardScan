// Loads a project's license allow and deny policy and checks dependency licenses against it.
import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { GuardScanError } from '../utils/error-handler';
import type { LicenseFinding } from './license-scanner';
import { dependencyIdentities } from './license-scanner';
import { InvalidPolicyFile, readCommittedPolicy, readWorkingPolicy } from './reviewed-suppressions';
import { isGitCheckoutRoot, resolveGitCommit } from './trusted-git';

const POLICY_PATH = '.guardscan/license-policy.yml';
const LABEL = 'license policy';
const MAX_POLICY_BYTES = 64 * 1024;
const MAX_ENTRIES = 500;
const MAX_TOKENS = 256;
const MAX_DEPTH = 64;
const MAX_PATHS = 3;

export interface LicensePolicyOptions {
  licenses?: boolean;
  licensePolicy?: boolean;
  licensePolicyRef?: string;
  ci?: boolean;
  staged?: boolean;
}

export interface LicensePolicy {
  source: 'working-tree' | 'ref';
  commit?: string;
  allow?: Set<string>;
  deny: Set<string>;
}

export interface LicensePolicyFinding {
  severity: 'high' | 'medium';
  category: string;
  file: string;
  description: string;
  suggestion: string;
}

function fail(message: string): GuardScanError {
  return new GuardScanError(message, 'LICENSE_POLICY_INVALID');
}

/** Case-folds and maps the legacy GPL-family spellings the scanner also rewrites (GPL-3.0 and GPL-3.0+). */
function canonical(id: string): string {
  return id.toLowerCase().replace(/^((?:a|l)?gpl-\d\.\d)\+$/, '$1-or-later').replace(/^((?:a|l)?gpl-\d\.\d)$/, '$1-only');
}

function parseList(root: Record<string, unknown>, key: 'allow' | 'deny'): Set<string> | undefined {
  if (!Object.prototype.hasOwnProperty.call(root, key)) {return undefined;}
  const list = root[key];
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ENTRIES) {
    throw fail(`The license policy "${key}" must be a list of 1 to ${MAX_ENTRIES} SPDX license identifiers.`);
  }
  const entries = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+:-]{0,127}$/.test(item)) {
      throw fail(`The license policy "${key}" entries must be single SPDX license identifiers such as MIT.`);
    }
    entries.add(canonical(item));
  }
  return entries;
}

function parsePolicy(content: string, source: LicensePolicy['source'], commit?: string): LicensePolicy {
  let parsed: unknown;
  try {
    parsed = yaml.load(content, {schema: yaml.JSON_SCHEMA});
  } catch {
    throw fail('The license policy is not valid YAML.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw fail('The license policy must be a mapping with an allow list, a deny list, or both.');
  }
  const root = parsed as Record<string, unknown>;
  const keys = Object.keys(root);
  if (keys.length === 0 || keys.some(key => key !== 'allow' && key !== 'deny')) {
    throw fail('The license policy accepts only the keys allow and deny, and needs at least one.');
  }
  return {source, ...(commit ? {commit} : {}), allow: parseList(root, 'allow'), deny: parseList(root, 'deny') ?? new Set()};
}

/**
 * Loads the license policy named by the options, or returns undefined when none was requested.
 * A working-tree file can be edited by the change under review, so CI and staged scans need a trusted ref.
 */
export function loadLicensePolicy(repoPath: string, options: LicensePolicyOptions): LicensePolicy | undefined {
  const ref = options.licensePolicyRef;
  if (ref === undefined && !options.licensePolicy) {return undefined;}
  if (!options.licenses) {throw fail('License policy options require --licenses.');}
  if (ref !== undefined && (options.licensePolicy || !ref || ref.startsWith('-'))) {
    throw fail('Choose one license policy source and provide a ref for --license-policy-ref.');
  }
  if (options.licensePolicy && (options.ci || options.staged || /^(?:true|1)$/i.test(process.env.CI ?? ''))) {
    throw fail('CI and staged scans require --license-policy-ref for the license policy.');
  }
  try {
    const root = fs.realpathSync(repoPath);
    let content: string | undefined;
    let commit: string | undefined;
    if (ref !== undefined) {
      if (!isGitCheckoutRoot(root)) {throw fail('Use --license-policy-ref at the Git checkout root.');}
      commit = resolveGitCommit(root, ref);
      content = readCommittedPolicy(root, commit, POLICY_PATH, LABEL, MAX_POLICY_BYTES);
    } else {
      content = readWorkingPolicy(root, POLICY_PATH, LABEL, MAX_POLICY_BYTES);
    }
    // A requested policy that is missing must fail, or a typo would silently disable enforcement.
    if (content === undefined) {throw fail(`The license policy ${POLICY_PATH} was not found.`);}
    return parsePolicy(content, ref === undefined ? 'working-tree' : 'ref', commit);
  } catch (error) {
    if (error instanceof GuardScanError) {throw error;}
    throw fail(error instanceof InvalidPolicyFile ? error.message :
      'The license policy could not be read. Check the file or fetch the trusted ref and its objects.');
  }
}

type Verdict = 'ok' | 'denied' | 'not-allowed';

/**
 * Evaluates an SPDX expression. An OR passes when any alternative is acceptable, so the licensee can choose it;
 * an AND needs every part to pass. WITH exceptions are judged by their base license.
 * Anything that is not a well-formed expression (for example Unknown) is judged as a single identifier.
 */
export function licenseVerdict(license: string, policy: Pick<LicensePolicy, 'allow' | 'deny'>): Verdict {
  const atom = (id: string): Verdict => {
    const key = canonical(id);
    return policy.deny.has(key) ? 'denied' : policy.allow && !policy.allow.has(key) ? 'not-allowed' : 'ok';
  };
  const tokens = license.match(/[()]|[^\s()]+/g) ?? [];
  if (tokens.length < 2 || tokens.length > MAX_TOKENS) {return atom(license.trim());}
  let index = 0;
  const combine = (verdicts: Verdict[], either: boolean): Verdict => {
    if (either) {
      return verdicts.includes('ok') ? 'ok' : verdicts.includes('not-allowed') ? 'not-allowed' : 'denied';
    }
    return verdicts.includes('denied') ? 'denied' : verdicts.includes('not-allowed') ? 'not-allowed' : 'ok';
  };
  const primary = (depth: number): Verdict => {
    const token = tokens[index++];
    if (token === '(') {
      if (depth >= MAX_DEPTH) {throw new RangeError('too deep');}
      const inner = or(depth + 1);
      if (tokens[index++] !== ')') {throw new SyntaxError('unbalanced');}
      return inner;
    }
    if (token === undefined || token === ')' || /^(?:AND|OR|WITH)$/i.test(token)) {throw new SyntaxError('operand');}
    if (/^WITH$/i.test(tokens[index] ?? '')) {
      const exception = tokens[index + 1];
      if (exception === undefined || /^(?:[()]|AND|OR|WITH)$/i.test(exception)) {throw new SyntaxError('exception');}
      index += 2;
    }
    return atom(token);
  };
  const and = (depth: number): Verdict => {
    const parts = [primary(depth)];
    while (/^AND$/i.test(tokens[index] ?? '')) {index++; parts.push(primary(depth));}
    return combine(parts, false);
  };
  const or = (depth: number): Verdict => {
    const parts = [and(depth)];
    while (/^OR$/i.test(tokens[index] ?? '')) {index++; parts.push(and(depth));}
    return combine(parts, true);
  };
  try {
    const verdict = or(0);
    if (index === tokens.length) {return verdict;}
  } catch {
    // Fall through to the whole-string judgement below.
  }
  return atom(license.trim());
}

function pathLabel(dependencyPath: string): string {
  return dependencyIdentities(dependencyPath)
    .map(({name, version}) => version ? `${name}@${version}` : name).join(' > ');
}

function pulledInBy(finding: LicenseFinding): string {
  if (finding.direct) {return 'It is a direct dependency.';}
  const labels = [...new Set((finding.dependencyPaths ?? []).map(pathLabel).filter(Boolean))].sort();
  if (labels.length === 0) {return 'Its dependency path is not known.';}
  const shown = labels.slice(0, MAX_PATHS).join('; ');
  return `Pulled in by ${shown}${labels.length > MAX_PATHS ? `; and ${labels.length - MAX_PATHS} more path(s)` : ''}.`;
}

/** Denied licenses are high severity (they fail `--ci`); licenses off the allow list are medium. */
export function evaluateLicensePolicy(policy: LicensePolicy, findings: readonly LicenseFinding[]): LicensePolicyFinding[] {
  const violations: LicensePolicyFinding[] = [];
  for (const finding of findings) {
    const verdict = licenseVerdict(finding.license, policy);
    if (verdict === 'ok') {continue;}
    const denied = verdict === 'denied';
    violations.push({
      severity: denied ? 'high' : 'medium',
      category: denied ? 'License Policy: denied' : 'License Policy: not allowed',
      file: 'dependencies',
      description: `${finding.package}@${finding.version}: ${finding.license} ` +
        (denied ? 'is on the license deny list' : 'is not on the license allow list'),
      suggestion: `${pulledInBy(finding)} Replace the dependency or change the reviewed license policy.`,
    });
  }
  return violations;
}
