// Recognises test and example files, and lowers the severity of heuristic findings in them.
import type { ScanFinding } from './scan-engine';

const TEST_DIRECTORY =
  /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|tests?|specs?|e2e|fixtures?|testdata|test-fixtures|examples?|samples?)\//i;
const TEST_FILE =
  /\.(?:test|spec)\.[a-z]+$|(?:^|\/)(?:test_[^/]+|conftest)\.py$|_test\.(?:py|go|rb)$|_spec\.rb$/i;

/** `file` is repository-relative with `/` separators, as findings report it. */
export function isTestOrExamplePath(file: string): boolean {
  return TEST_DIRECTORY.test(file) || TEST_FILE.test(file);
}

// Scanners that match code shapes. Dependency, hygiene, license and custom-rule findings keep their severity.
const HEURISTIC_SCANNERS: ReadonlySet<string> = new Set(['patterns', 'owasp', 'api', 'compliance', 'dockerfile', 'iac']);
// Secret types that guess from a name or from entropy. A recognised key format is a leak wherever it is committed.
const HEURISTIC_SECRETS: ReadonlySet<string> = new Set([
  'guardscan.secret.generic-api-key', 'guardscan.secret.high-entropy-string', 'guardscan.secret.medium-entropy-string',
]);

/** Cap heuristic findings in test and example files at `low`, keeping the scanner's severity in the metadata. */
export function lowerTestSeverity(scanner: string, findings: readonly ScanFinding[]): ScanFinding[] {
  for (const finding of findings) {
    const heuristic = HEURISTIC_SCANNERS.has(scanner) || (scanner === 'secrets' && HEURISTIC_SECRETS.has(finding.ruleId));
    if (!heuristic || finding.severity === 'low' || finding.severity === 'info') {continue;}
    const historyFile = finding.metadata?.historyFile;
    if (!isTestOrExamplePath(typeof historyFile === 'string' ? historyFile : finding.file)) {continue;}
    // Changed in place: occurrence identities are keyed by the finding object.
    finding.metadata = {...finding.metadata, originalSeverity: finding.severity, severityReason: 'test-or-example-file'};
    finding.severity = 'low';
  }
  return [...findings];
}
