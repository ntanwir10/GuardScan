// Runs every scanner over a repository and merges their findings into one scan result.
// Used by the scan command.
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {glob} from 'tinyglobby';
import { Finding } from '../utils/reporter';
import { atomicReplaceText, prepareAtomicOutputTarget } from '../utils/private-state';
import { apiScanner } from './api-scanner';
import { complianceChecker } from './compliance-checker';
import { dependencyChangeFindings, DependencyChangesReport, installScriptChanges } from './dependency-changes';
import { analyzeDependencyInsights, DependencyInsightsReport, HYGIENE_RULES } from './dependency-insights';
import { dependencyScanner } from './dependency-scanner';
import { dockerfileScanner } from './dockerfile-scanner';
import { HYGIENE_RULE_SET_VERSION, hygieneScanner } from './hygiene-scanner';
import { iacScanner } from './iac-scanner';
import { licenseScanner, LicenseReport } from './license-scanner';
import { evaluateLicensePolicy } from './license-policy';
import { owaspScanner } from './owasp-scanner';
import { executableView } from './source-analysis';
import { collectPackageInventory, PackageInventory } from './package-inventory';
import { normalizeRelativePathForPlatform } from './loc-counter';
import { isGuardScanReport, walkScope } from './scan-ignored-directories';
import { copyOccurrenceSource, recordFindingOccurrences, setDependencyOccurrenceSource, setSecretOccurrenceSource } from './finding-occurrence';
import { AWS_ACCESS_KEY_PATTERN, SecretFinding, secretDigestsFor, secretsDetector } from './secrets-detector';
import { resolveProjectLicense } from './project-license';
import { resolveStagedWorkTree, scanStagedChanges, STAGED_SCOPE } from './staged-secrets';
import { CustomRuleMode, RuleDiagnostic, RuleEngine } from './rule-engine';
import { lowerTestSeverity } from './test-paths';

export type ScanSeverity = Finding['severity'];
export type ScanOutputFormat = 'json' | 'sarif';
export type ScannerStatus = 'succeeded' | 'failed' | 'skipped';
export type ScanExecutionStatus = 'complete' | 'partial' | 'failed';
export type ScannerSkipReason = 'not-applicable' | 'offline' | 'disabled';
export type ScanPolicyOutcome = 'passed' | 'policy-failed' | 'operational-failed';

export interface ScanFile {
  path: string;
  language?: string;
}

/**
 * A scanner error safe to expose in JSON, SARIF, and CI logs. Scanner adapters
 * should keep raw errors in their own debug-only logging rather than placing
 * paths, tokens, source, or response bodies here.
 */
export interface ScannerError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface ScanFinding extends Finding {
  ruleId: string;
  fingerprint: string;
  scanners: string[];
  metadata?: Record<string, unknown>;
}

export interface ScannerTask {
  scanner: string;
  required?: boolean;
  skipReason?: ScannerSkipReason;
  run: () => Promise<Finding[] | ScannerTaskOutput>;
}

export interface ScannerTaskOutput {
  findings: Finding[];
  /** Marks useful-but-incomplete scanner output as an operational failure. */
  error?: ScannerError;
  /** Scanner evidence that must survive even when the finding set is empty. */
  metadata?: Record<string, unknown>;
  /** Private compatibility version for repository-provided rules. */
  ruleSetVersion?: string;
}

function coverageAwareOutput(
  findings: Finding[],
  skippedInputs: number,
  code: string,
  label: string,
  firstSkipped?: string
): Finding[] | ScannerTaskOutput {
  if (skippedInputs === 0) {return findings;}
  return {
    findings,
    error: {
      code,
      message: `${label} coverage skipped ${skippedInputs} unreadable or malformed input(s).${firstSkipped ? ` First: ${firstSkipped}.` : ''}`,
      retryable: true,
    },
  };
}

function customRuleOutput(findings: Finding[], diagnostics: RuleDiagnostic[], ruleSetVersion?: string): ScannerTaskOutput {
  if (diagnostics.length === 0) {return {findings, ruleSetVersion};}
  const codes = [...new Set(diagnostics.map(issue => issue.code))];
  return {
    findings,
    error: {
      code: codes.length === 1 ? codes[0] : 'CUSTOM_RULES_PARTIAL',
      message: `Custom-rule coverage incomplete (${codes.join(', ')}).${diagnostics.length === 1 ? ` ${diagnostics[0].message}` : ''}`,
      retryable: codes.some(code => code === 'RULE_TIMEOUT' || code === 'SEMGREP_TIMEOUT' || code === 'RULE_INPUT_UNREADABLE'),
    },
  };
}

export interface ScanEngineOptions {
  repoPath?: string;
  files?: ScanFile[];
  /** Internal distinction between caller filters and full-repository discovery. */
  fileSelection?: 'explicit' | 'discovered';
  /** Inputs discovered by the caller but omitted after a read failure. */
  skippedFiles?: string[];
  offline?: boolean;
  includeLicenses?: boolean;
  /** Reviewed license allow and deny lists, already loaded from a trusted source. */
  licensePolicy?: import('./license-policy').LicensePolicy;
  includeVulnerabilities?: boolean;
  includeGitHistory?: boolean;
  /** False leaves the API heuristics out. Commands pass it, so these run only on request. */
  includeApi?: boolean;
  /** False leaves the compliance heuristics out. Commands pass it, so these run only on request. */
  includeCompliance?: boolean;
  /** Report heuristic findings in test and example files at their full severity instead of at most `low`. */
  fullTestSeverity?: boolean;
  /** Scan only blobs staged in the Git index: secrets, agent config and malware, plus lint and code patterns on added lines. The working tree is never read. */
  staged?: boolean;
  /** Configured project license (`projectLicense`); overrides manifest detection for license checks. */
  projectLicense?: string;
  allowPartial?: boolean;
  cache?: boolean;
  vulnerabilityScope?: 'all' | 'runtime';
  vulnerabilityEndpoint?: string;
  vulnerabilitySnapshotMaxAgeDays?: number;
  vulnerabilityEnrichKnownExploited?: boolean;
  vulnerabilityKevMaxCacheAgeDays?: number;
  /** Caller-owned inventory shared by vulnerability, license, and SBOM work. */
  packageInventory?: PackageInventory;
  /** Caller-owned report (or in-flight report) shared with SBOM generation. */
  licenseReport?: LicenseReport | Promise<LicenseReport>;
  /**
   * Adds the optional `dependency-insights` scanner (hygiene and install scripts).
   * Undefined leaves the scanner out, so only callers that opt in change their scanner list.
   */
  includeDependencyInsights?: boolean;
  customRules?: CustomRuleMode;
  /** Adds the advisory `dependency-changes` scanner (install scripts new since the base ref). */
  dependencyChanges?: DependencyChangesReport | Promise<DependencyChangesReport>;
  /** Caller-owned (or in-flight) insights report shared with the SBOM section. */
  dependencyInsights?: DependencyInsightsReport | Promise<DependencyInsightsReport>;
  concurrency?: number;
  /** This run's `--output`; a copy left by an earlier run is GuardScan output, not source. */
  reportOutputPath?: string;
  onProgress?: (scanner: ScannerRunResult) => void;
  /** Test and extension seam. Supplying tasks replaces the built-in registry. */
  scannerTasks?: readonly ScannerTask[];
}

export interface ScannerRunResult {
  scanner: string;
  required: boolean;
  status: ScannerStatus;
  findings: ScanFinding[];
  rawCount: number;
  findingCount: number;
  deduplicatedCount: number;
  durationMs: number;
  skipReason?: ScannerSkipReason;
  /** Kept as an explicit legacy signal while commands migrate to status. */
  skipped?: boolean;
  error?: ScannerError;
  metadata?: Record<string, unknown>;
}

export interface ScanExecutionError extends ScannerError {
  scanner: string;
}

export interface ScanEngineResult {
  runId: string;
  startedAt: string;
  completedAt: string;
  status: ScanExecutionStatus;
  findings: ScanFinding[];
  scannerResults: ScannerRunResult[];
  errors: ScanExecutionError[];
  durationMs: number;
  offline: boolean;
  repository: string;
  suppressions?: import('./reviewed-suppressions').SuppressionSummary;
}

export interface ScanPolicy {
  failOn?: ScanSeverity;
  maxFindings?: number;
  allowPartial?: boolean;
  /** Count only findings marked new by `--new-since`. */
  newOnly?: boolean;
}

export interface ScanPolicyResult {
  failed: boolean;
  operationalFailure: boolean;
  outcome: ScanPolicyOutcome;
  exitCode: 0 | 1 | 2;
  reasons: string[];
}

export interface ScanSerializationContext {
  command?: 'scan' | 'security' | string;
  ci?: boolean;
  allowPartial?: boolean;
  quality?: unknown;
  sbom?: unknown;
  ai?: unknown;
  policy?: ScanPolicy;
  policyResult?: ScanPolicyResult;
  executionStatus?: ScanExecutionStatus;
  executionErrors?: ScanExecutionError[];
  executionMode?: 'static-analysis' | 'project-code-executed';
  baseline?: import('./scan-baseline').ScanBaseline;
  dependencyChanges?: DependencyChangesReport;
}

export interface GuardScanResultEnvelope {
  schemaVersion: 'guardscan.scan.v1';
  command: string;
  run: {
    id: string;
    startedAt: string;
    completedAt: string;
    durationMs: number;
    status: ScanExecutionStatus;
    offline: boolean;
    ci: boolean;
    allowPartial: boolean;
    executionMode: 'static-analysis' | 'project-code-executed';
    repository: string;
  };
  summary: Record<ScanSeverity, number> & { total: number };
  baseline?: import('./scan-baseline').BaselineSummary;
  dependencyChanges?: DependencyChangesReport;
  suppressions?: ScanEngineResult['suppressions'];
  security: {
    status: ScanExecutionStatus;
    findings: ScanFinding[];
    scanners: ScannerRunResult[];
    knownExploitedEnrichment?: Record<string, unknown>;
    snapshotPersistenceError?: Record<string, unknown>;
  };
  quality: Record<string, unknown>;
  sbom: Record<string, unknown>;
  ai: Record<string, unknown>;
  policy: {
    status: ScanPolicyOutcome;
    configuration: ScanPolicy;
    reasons: string[];
    exitCode: 0 | 1 | 2;
  };
  errors: ScanExecutionError[];
}

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 16;
const PACKAGE_VERSION = (require('../../package.json') as { version: string }).version;
const OFFICIAL_SARIF_SCHEMA =
  'https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json';

const SEVERITY_RANK: Record<ScanSeverity, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export class ScanEngine {
  async runSecurityScan(options: ScanEngineOptions = {}): Promise<ScanEngineResult> {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const requestedRoot = resolveRepositoryRoot(options.repoPath || process.cwd());
    // Staged paths are relative to the work-tree root, so findings normalize against it.
    const repoPath = options.staged ? resolveStagedWorkTree(requestedRoot) : requestedRoot;
    const offline = options.offline === true;
    const concurrency = validateConcurrency(options.concurrency);
    const files = options.staged
      ? []
      : options.files
        ? resolveScanFiles(options.files, repoPath)
        : await this.loadFiles(repoPath);
    const fileSelection = options.files !== undefined && options.fileSelection !== 'discovered'
      ? 'explicit'
      : 'discovered';
    const tasks = options.scannerTasks
      ? [...options.scannerTasks]
      : options.staged
        ? [stagedTask(repoPath)]
        : this.createBuiltInTasks({...options, fileSelection}, repoPath, files, offline);

    const executions = await runBounded(
      tasks,
      concurrency,
      // Staged scans keep full severity: that gate looks only at what the commit adds.
      task => this.runScanner(task, repoPath, options.onProgress, !options.staged && options.fullTestSeverity !== true)
    );
    const scannerResults = executions.map(execution => execution.result);
    const findings = mergeAndSortFindings(
      scannerResults.flatMap(scanner => scanner.findings)
    );
    const errors: ScanExecutionError[] = scannerResults
      .filter((scanner): scanner is ScannerRunResult & { error: ScannerError } => Boolean(scanner.error))
      .map(scanner => ({ scanner: scanner.scanner, ...scanner.error }));
    const status = determineExecutionStatus(scannerResults);
    const completedAtMs = Date.now();

    const result: ScanEngineResult = {
      runId: randomUUID(),
      startedAt,
      completedAt: new Date(completedAtMs).toISOString(),
      status,
      findings,
      scannerResults,
      errors,
      durationMs: completedAtMs - startedAtMs,
      offline,
      repository: '.',
    };
    const rulesetDigest = createHash('sha256').update(JSON.stringify([
      offline, options.staged === true, fileSelection, options.includeGitHistory !== false, options.vulnerabilityScope ?? 'all',
      executions.filter(({result: scanner}) => scanner.status !== 'skipped').map(({result: scanner, ruleSetVersion}) =>
        JSON.stringify([scanner.scanner, ruleSetVersion])).sort(),
    ])).digest('hex');
    recordFindingOccurrences(result, PACKAGE_VERSION, rulesetDigest);
    return result;
  }

  private createBuiltInTasks(
    options: ScanEngineOptions,
    repoPath: string,
    inputFiles: ScanFile[],
    offline: boolean
  ): ScannerTask[] {
    const reportOutputPath = canonicalReportOutputPath(options.reportOutputPath);
    // LOC discovery or --files can hand back an earlier report with a source extension (`--output report.js`).
    const files = inputFiles.filter(file => !isGuardScanReport(path.resolve(repoPath, file.path), reportOutputPath));
    const tasks: ScannerTask[] = [
      {
        scanner: 'patterns',
        required: true,
        run: async () => {
          const patternFindings: Finding[] = [];
          let skippedFiles = options.skippedFiles?.length || 0;
          for (const file of files) {
            try {
              const content = fs.readFileSync(file.path, 'utf-8');
              patternFindings.push(...scanFileForVulnerabilities(file.path, content));
            } catch {
              skippedFiles += 1;
            }
          }
          if (skippedFiles > 0) {
            return {
              findings: patternFindings,
              error: {
                code: 'PATTERN_SCAN_PARTIAL',
                message: `Pattern coverage skipped ${skippedFiles} unreadable or missing file(s).`,
                retryable: true,
              },
            };
          }
          return patternFindings;
        },
      },
      options.includeVulnerabilities === false
        ? {
          scanner: 'dependencies',
          required: false,
          skipReason: 'disabled',
          run: async () => [],
        }
        : {
        scanner: 'dependencies',
        required: true,
        run: async () => {
          const results = await dependencyScanner.scan(repoPath, {
            offline,
            allowPartial: options.allowPartial,
            cache: options.cache,
            strictInventory: true,
            concurrency: options.concurrency,
            scope: options.vulnerabilityScope,
            endpoint: options.vulnerabilityEndpoint,
            maxSnapshotAgeDays: options.vulnerabilitySnapshotMaxAgeDays,
            enrichKnownExploited: options.vulnerabilityEnrichKnownExploited,
            kevMaxCacheAgeDays: options.vulnerabilityKevMaxCacheAgeDays,
            inventory: options.packageInventory,
          });
          const dependencyFindings: ScanFinding[] = [];
          for (const result of results) {
            for (const vuln of result.vulnerabilities) {
              const finding: ScanFinding = {
                severity: normalizeSeverity(vuln.severity),
                category: `Dependency Vulnerability (${result.ecosystem})`,
                file: vuln.lockfilePath || dependencyManifestFor(result.ecosystem),
                description: `${vuln.package}@${vuln.version}: ${vuln.title}`,
                suggestion: vuln.recommendation,
                ruleId: vuln.canonicalId,
                fingerprint: vuln.fingerprint,
                scanners: ['dependencies'],
                metadata: {
                  package: vuln.package,
                  version: vuln.version,
                  ecosystem: vuln.ecosystem,
                  aliases: vuln.aliases,
                  cveIds: vuln.cveIds,
                  fixedVersions: vuln.fixedVersions,
                  knownExploited: vuln.knownExploited,
                  knownExploitedEnrichment: result.knownExploitedEnrichment,
                  cvss: vuln.cvss,
                  scope: vuln.scope,
                  direct: vuln.direct,
                },
              };
              setDependencyOccurrenceSource(finding, vuln.osvEcosystem || vuln.ecosystem, vuln.package, vuln.version);
              dependencyFindings.push(finding);
            }
          }
          const partialResults = results.filter(result => result.status === 'partial');
          const enrichment = results[0]?.knownExploitedEnrichment;
          const snapshotPersistenceError = results.find(result => result.snapshotPersistenceError)
            ?.snapshotPersistenceError;
          const metadata = enrichment || snapshotPersistenceError
            ? {
                ...(enrichment ? {knownExploitedEnrichment: enrichment} : {}),
                ...(snapshotPersistenceError ? {snapshotPersistenceError} : {}),
              }
            : undefined;
          if (partialResults.length > 0) {
            const errorCodes = Array.from(new Set(
              partialResults.flatMap(result => result.errors.map(error => error.code))
            )).sort();
            return {
              findings: dependencyFindings,
              metadata,
              error: {
                code: 'DEPENDENCY_SCAN_PARTIAL',
                message: `Dependency vulnerability coverage is incomplete${
                  errorCodes.length > 0 ? ` (${errorCodes.join(', ')})` : ''
                }`,
                retryable: true,
              },
            };
          }
          return {findings: dependencyFindings, metadata};
        },
      },
      {
        scanner: 'secrets',
        required: true,
        run: async () => {
          let skippedInputs = options.skippedFiles?.length || 0;
          const onSkippedInput = (): void => {skippedInputs += 1;};
          const discoveredFiles = options.fileSelection === 'explicit'
            ? []
            : await secretsDetector.discoverFiles(repoPath, onSkippedInput, reportOutputPath);
          const filePaths = [...new Set([
            ...files.map(file => path.isAbsolute(file.path) ? file.path : path.resolve(repoPath, file.path)),
            ...discoveredFiles,
          ])].sort();
          const fileSecrets = await secretsDetector.detectInFiles(filePaths, onSkippedInput);
          const gitSecrets = options.includeGitHistory === false || options.fileSelection === 'explicit'
            ? []
            : await secretsDetector.scanGitHistory(repoPath, onSkippedInput);

          const findings = [...fileSecrets, ...gitSecrets].map(secret => toSecretScanFinding(secret, repoPath));
          return coverageAwareOutput(findings, skippedInputs, 'SECRET_SCAN_PARTIAL', 'Secret');
        },
      },
      {
        scanner: 'dockerfile',
        required: true,
        run: async () => {
          let skippedInputs = 0;
          const findings = await dockerfileScanner.scan(repoPath, () => {skippedInputs += 1;});
          return coverageAwareOutput(findings, skippedInputs, 'DOCKERFILE_SCAN_PARTIAL', 'Dockerfile');
        },
      },
      {
        scanner: 'iac',
        required: true,
        run: async () => {
          let skippedInputs = 0;
          const findings = await iacScanner.scan(repoPath, () => {skippedInputs += 1;});
          return coverageAwareOutput(findings, skippedInputs, 'IAC_SCAN_PARTIAL', 'IaC');
        },
      },
      {
        scanner: 'owasp',
        required: true,
        run: async () => {
          let skippedInputs = 0;
          const findings = await owaspScanner.scan(repoPath, () => {skippedInputs += 1;});
          return coverageAwareOutput(findings, skippedInputs, 'OWASP_SCAN_PARTIAL', 'OWASP');
        },
      },
      {
        scanner: 'api',
        required: options.includeApi !== false,
        ...(options.includeApi === false ? {skipReason: 'disabled' as const} : {}),
        run: async () => {
          let skippedInputs = 0;
          let firstSkipped: string | undefined;
          const apiFindings = await apiScanner.scan(repoPath, reason => {skippedInputs += 1; firstSkipped ??= reason;});
          const findings = apiFindings.map(finding => ({
            severity: normalizeSeverity(finding.severity),
            category: `${finding.category} API: ${finding.type}`,
            file: finding.file,
            line: finding.line,
            description: finding.description,
            suggestion: finding.recommendation,
          }));
          return coverageAwareOutput(findings, skippedInputs, 'API_SCAN_PARTIAL', 'API', firstSkipped);
        },
      },
      {
        scanner: 'compliance',
        required: options.includeCompliance !== false,
        ...(options.includeCompliance === false ? {skipReason: 'disabled' as const} : {}),
        run: async () => {
          let skippedInputs = 0;
          const complianceReports = await complianceChecker.check(
            repoPath,
            () => {skippedInputs += 1;},
            reportOutputPath
          );
          const complianceFindings: Finding[] = [];
          for (const report of complianceReports) {
            for (const violation of report.violations) {
              complianceFindings.push({
                severity: normalizeSeverity(violation.severity),
                category: `${report.standard} Compliance: ${violation.type}`,
                file: violation.file,
                line: violation.line,
                description: violation.description,
                suggestion: violation.recommendation,
              });
            }
          }
          return coverageAwareOutput(
            complianceFindings,
            skippedInputs,
            'COMPLIANCE_SCAN_PARTIAL',
            'Compliance'
          );
        },
      },
      {
        // Payment, agent-config, instruction-file, and malware hygiene checks; one walk, own rule IDs.
        scanner: 'hygiene',
        required: true,
        run: async () => {
          let skippedInputs = options.skippedFiles?.length || 0;
          const findings = await hygieneScanner.scan(repoPath, () => {skippedInputs += 1;}, {
            files: options.fileSelection === 'explicit'
              ? files.map(file => path.isAbsolute(file.path) ? file.path : path.resolve(repoPath, file.path))
              : undefined,
            reportOutputPath,
            inventory: options.packageInventory,
          });
          const coverage = coverageAwareOutput(findings, skippedInputs, 'HYGIENE_SCAN_PARTIAL', 'Hygiene');
          return {
            findings,
            ruleSetVersion: HYGIENE_RULE_SET_VERSION,
            error: Array.isArray(coverage) ? undefined : coverage.error,
          };
        },
      },
    ];

    if (options.customRules) {
      tasks.push({
        scanner: 'custom-rules',
        required: options.customRules === 'required',
        run: async () => {
          const engine = new RuleEngine(false);
          const diagnostics = engine.loadRepositoryRules(repoPath, true);
          if (engine.getRules().length === 0) {
            if (diagnostics.length === 0) {diagnostics.push({code: 'RULE_INVALID', message: 'No custom rules were found.'});}
            return customRuleOutput([], diagnostics);
          }
          let skipped = options.skippedFiles?.length ?? 0;
          const inputs = options.fileSelection === 'explicit'
            ? files.map(file => file.path)
            : await secretsDetector.discoverFiles(repoPath, () => {skipped++;}, reportOutputPath);
          if (skipped > 0) {
            diagnostics.push({code: 'RULE_INPUT_UNREADABLE', message: 'At least one selected rule input was not readable.'});
          }
          const result = await engine.runRules(inputs, undefined, {includeAutofix: false});
          diagnostics.push(...(result.errors ?? []));
          const findings = result.violations.map(violation => ({
            ruleId: violation.ruleId,
            severity: violation.severity,
            category: violation.category,
            file: violation.file,
            line: violation.line,
            description: violation.message,
            suggestion: violation.suggestion,
          }));
          return customRuleOutput(findings, diagnostics, engine.ruleSetVersion());
        },
      });
    }

    if (options.includeDependencyInsights === false) {
      tasks.push({scanner: 'dependency-insights', required: false, skipReason: 'disabled', run: () => Promise.resolve([])});
    } else if (options.includeDependencyInsights) {
      tasks.push({
        scanner: 'dependency-insights',
        // Advisory checks: their failures are reported but never fail the scan's coverage.
        required: false,
        run: async () => {
          const report = options.dependencyInsights
            ? await options.dependencyInsights
            : await analyzeDependencyInsights(options.packageInventory || collectPackageInventory(repoPath));
          // A newly scripted package gets one finding: the dependency-changes one carries the base-ref context.
          const changes = options.dependencyChanges ? await options.dependencyChanges : undefined;
          const renamed = new Set((changes ? installScriptChanges(changes) : [])
            .map(change => `${change.ecosystem}\0${change.package}`));
          const insightFindings = renamed.size === 0 ? report.findings : report.findings.filter(finding =>
            finding.ruleId !== HYGIENE_RULES.installScript ||
            !renamed.has(`${String(finding.metadata.ecosystem)}\0${String(finding.metadata.package)}`));
          const skipped = report.coverage.sourceFilesSkipped;
          if (skipped === 0) {return insightFindings;}
          return {
            findings: insightFindings,
            error: {
              code: 'DEPENDENCY_INSIGHTS_PARTIAL',
              message: `Dependency insights skipped ${skipped} unreadable or malformed input(s).`,
              retryable: true,
            },
          };
        },
      });
    }

    if (options.dependencyChanges) {
      tasks.push({
        scanner: 'dependency-changes',
        required: false,
        run: async () => {
          const report = await options.dependencyChanges!;
          // --no-dependency-insights also turns off install-script evidence; the change table stays.
          const findings = options.includeDependencyInsights === false ? [] : dependencyChangeFindings(report);
          return report.status === 'complete' ? findings : {
            findings,
            error: {
              code: 'DEPENDENCY_CHANGES_INCOMPLETE',
              message: 'The dependency comparison with the base ref is partial; absent changes are not proof of none.',
              retryable: false,
            },
          };
        },
      });
    }

    if (options.includeLicenses) {
      tasks.push({
        scanner: 'licenses',
        required: true,
        run: async () => {
          const projectLicense = resolveProjectLicense(repoPath, options.projectLicense);
          const report = options.licenseReport
            ? await options.licenseReport
            : await licenseScanner.scan(repoPath, projectLicense.projectType, {
              offline,
              inventory: options.packageInventory,
              projectLicense: projectLicense.license,
            });
          const licenseFindings: Finding[] = [];

          for (const licenseFinding of report.findings) {
            if (licenseFinding.risk === 'critical' || licenseFinding.risk === 'high'
              || (licenseFinding.risk === 'medium' && licenseFinding.license === 'Unknown')) {
              licenseFindings.push({
                severity: normalizeSeverity(licenseFinding.risk),
                category: `License Compliance: ${licenseFinding.category}`,
                file: 'dependencies',
                description: `${licenseFinding.package}@${licenseFinding.version}: ${licenseFinding.license}`,
                suggestion: `Review license compatibility - ${licenseFinding.description}`,
              });
            }
          }

          if (options.licensePolicy) {
            licenseFindings.push(...evaluateLicensePolicy(options.licensePolicy, report.findings));
          }

          for (const issue of report.compatibilityIssues) {
            licenseFindings.push({
              severity: normalizeSeverity(issue.severity),
              category: 'License Compatibility',
              file: 'dependencies',
              description: issue.conflict,
              suggestion: issue.recommendation,
            });
          }

          if (report.inventoryErrors.length > 0) {
            const first = report.inventoryErrors[0];
            return {
              findings: licenseFindings,
              metadata: {projectLicense},
              error: {
                code: 'LICENSE_INVENTORY_PARTIAL',
                message: `License dependency inventory is incomplete (${report.inventoryErrors.length} error(s)); first: ${sanitizeErrorMessage(first.message, repoPath)} (${first.code} in ${first.file})`,
                retryable: true,
              },
            };
          }

          return {findings: licenseFindings, metadata: {projectLicense}};
        },
      });
    }

    return tasks;
  }

  private async runScanner(
    task: ScannerTask,
    repoRoot: string,
    onProgress?: (scanner: ScannerRunResult) => void,
    lowerTests = false
  ): Promise<{result: ScannerRunResult; ruleSetVersion?: string}> {
    const scannerStartedAt = Date.now();
    const required = task.required !== false;
    let result: ScannerRunResult;
    let ruleSetVersion: string | undefined;

    if (task.skipReason) {
      result = {
        scanner: task.scanner,
        required,
        status: 'skipped',
        findings: [],
        rawCount: 0,
        findingCount: 0,
        deduplicatedCount: 0,
        durationMs: Date.now() - scannerStartedAt,
        skipReason: task.skipReason,
        skipped: true,
      };
    } else {
      try {
        const output = await task.run();
        const rawFindings = Array.isArray(output) ? output : output.findings;
        const normalized = normalizeAndDedupeFindings(rawFindings, task.scanner, repoRoot);
        const findings = lowerTests ? lowerTestSeverity(task.scanner, normalized) : normalized;
        const partialError = Array.isArray(output) ? undefined : output.error;
        const metadata = Array.isArray(output) ? undefined : output.metadata;
        ruleSetVersion = Array.isArray(output) ? undefined : output.ruleSetVersion;
        result = {
          scanner: task.scanner,
          required,
          status: partialError ? 'failed' : 'succeeded',
          findings,
          rawCount: rawFindings.length,
          findingCount: findings.length,
          deduplicatedCount: rawFindings.length - findings.length,
          durationMs: Date.now() - scannerStartedAt,
          error: partialError,
          metadata,
        };
      } catch (error) {
        result = {
          scanner: task.scanner,
          required,
          status: 'failed',
          findings: [],
          rawCount: 0,
          findingCount: 0,
          deduplicatedCount: 0,
          durationMs: Date.now() - scannerStartedAt,
          error: sanitizeScannerError(task.scanner, error, repoRoot),
        };
      }
    }

    try {
      onProgress?.(result);
    } catch {
      // UI progress callbacks are advisory and must not alter scan integrity.
    }
    return {result, ruleSetVersion};
  }

  private async loadFiles(repoRoot: string): Promise<ScanFile[]> {
    const files = [...new Set(await glob(
      ['**/*.{js,jsx,ts,tsx,py,java,go,rs,c,cpp,h,hpp,cs,rb,php,swift,kt,scala,sh,bash}'],
      {
        cwd: repoRoot,
        absolute: true,
        onlyFiles: true,
        followSymbolicLinks: false,
        dot: true,
        expandDirectories: false,
        ignore: [
          '**/node_modules/**',
          '**/.git/**',
          '**/dist/**',
          '**/build/**',
          '**/coverage/**',
          '**/.venv/**',
          'venv/**',
          '**/.tox/**',
          '**/.nox/**',
          '**/.cache/**',
          '**/.pytest_cache/**',
          '**/.mypy_cache/**',
          '**/.ruff_cache/**',
          '**/__pycache__/**',
          '**/*.min.js',
          '**/*.map',
        ],
      }
    ))];

    const resolved: ScanFile[] = [];
    const scope = walkScope(repoRoot);
    for (const file of files) {
      if (scope.skipsFile(file)) {continue;}
      try {
        resolved.push({ path: assertInsideRepository(file, repoRoot) });
      } catch {
        // Files can disappear or become unreadable between globbing and canonicalization.
      }
    }
    return resolved.sort((a, b) => a.path.localeCompare(b.path));
  }
}

/** The only task in staged mode: index blobs only, no working tree and no Git history. */
function stagedTask(repoPath: string): ScannerTask {
  return {
    // Line checks share this task, and so its one read of each blob and its exclusions; it keeps the `secrets` name.
    scanner: 'secrets',
    required: true,
    // Synchronous git work; runScanner still records a throw as a scanner failure.
    run: () => {
      const staged = scanStagedChanges(repoPath);
      return Promise.resolve({
        findings: [...staged.findings.map(secret => toSecretScanFinding(secret, repoPath)), ...staged.lint, ...staged.hygiene],
        // Exclusions are unsupported content (binary, link, submodule, oversized), not a scanner failure.
        metadata: {scope: STAGED_SCOPE, excluded: staged.excluded},
        ...(staged.hygieneSkipped ? {error: {
          code: 'HYGIENE_SCAN_PARTIAL',
          message: `Hygiene coverage skipped ${staged.hygieneSkipped} unreadable or malformed input(s).`,
          retryable: true,
        }} : {}),
      });
    },
  };
}

export function toSecretScanFinding(secret: SecretFinding, repoPath: string): ScanFinding {
  const normalizedFile = normalizeArtifactPath(secret.file, repoPath) || '<unknown>';
  const secretDigest = createHash('sha256').update(secret.secret).digest('hex');
  const fingerprint = createHash('sha256').update([
    'guardscan.secret.v1',
    normalizedFile,
    String(secret.line),
    secretDigest,
  ].join('\0')).digest('hex');
  const finding: ScanFinding = {
    severity: normalizeSeverity(secret.severity),
    category: secret.file.startsWith('commit:')
      ? `Secret in Git History: ${secret.type}`
      : `Secret Detection: ${secret.type}`,
    file: secret.file,
    line: secret.line,
    description: `Potential secret detected (entropy: ${secret.entropy.toFixed(2)})`,
    suggestion: secret.recommendation,
    ruleId: `guardscan.secret.${sanitizeRuleId(secret.type)}`,
    fingerprint,
    scanners: ['secrets'],
    ...(secret.history ? {metadata: {historyFile: secret.history.path, historyLineAdded: secret.history.added}} : {}),
  };
  setSecretOccurrenceSource(finding, secretDigestsFor(secret));
  return finding;
}

/** Findings a policy counts: not suppressed and, with `newOnly`, not already in the base commit. */
function countedFindings(findings: readonly Finding[], newOnly?: boolean): Finding[] {
  return findings.filter(finding => !finding.suppression && !(newOnly && finding.baselineState === 'unchanged'));
}

/** Counted findings that a `--fail-on` threshold matches. */
export function findingsAtOrAbove(findings: readonly Finding[], failOn: ScanSeverity, newOnly?: boolean): Finding[] {
  const threshold = SEVERITY_RANK[failOn];
  if (threshold === undefined) {
    throw new Error(`Invalid --fail-on severity: ${failOn}. Use critical, high, medium, low, or info.`);
  }
  return countedFindings(findings, newOnly).filter(finding => SEVERITY_RANK[finding.severity] >= threshold);
}

export function evaluateScanPolicy(
  scan: readonly Finding[] | ScanEngineResult,
  policy: ScanPolicy = {}
): ScanPolicyResult {
  const allFindings: readonly Finding[] = Array.isArray(scan)
    ? scan as readonly Finding[]
    : (scan as ScanEngineResult).findings;
  const findings = countedFindings(allFindings, policy.newOnly);
  const scanResult = Array.isArray(scan) ? undefined : scan as ScanEngineResult;
  const policyReasons: string[] = [];
  const operationalReasons: string[] = [];
  const failOn = policy.failOn;
  const suppressionError = scanResult?.errors.find(error => error.scanner === 'suppressions');
  if (suppressionError) {operationalReasons.push(suppressionError.message);}

  if (failOn) {
    const matching = findingsAtOrAbove(findings, failOn);
    if (matching.length > 0) {
      policyReasons.push(`${matching.length} ${policy.newOnly ? 'new ' : ''}finding(s) at or above ${failOn} severity`);
    }
  }

  if (policy.maxFindings !== undefined) {
    if (!Number.isInteger(policy.maxFindings) || policy.maxFindings < 0) {
      throw new Error('Invalid max findings policy. Use a non-negative integer.');
    }
    if (findings.length > policy.maxFindings) {
      policyReasons.push(`${findings.length} ${policy.newOnly ? 'new ' : ''}finding(s) exceeds maximum ${policy.maxFindings}`);
    }
  }

  const failedRequiredRules = scanResult?.scannerResults.some(
    scanner => scanner.scanner === 'custom-rules' && scanner.required && scanner.status === 'failed'
  );
  if (scanResult && (
    failedRequiredRules ||
    scanResult.status === 'failed' ||
    (scanResult.status !== 'complete' && !policy.allowPartial)
  )) {
    const failedRequired = scanResult.scannerResults
      .filter(scanner => scanner.required && scanner.status === 'failed')
      .map(scanner => scanner.scanner)
      .sort();
    operationalReasons.push(
      failedRequired.length > 0
        ? `Required scanner failure(s): ${failedRequired.join(', ')}`
        : `Scan execution is ${scanResult.status}`
    );
  }

  const operationalFailure = operationalReasons.length > 0;
  const outcome: ScanPolicyOutcome = operationalFailure
    ? 'operational-failed'
    : policyReasons.length > 0
      ? 'policy-failed'
      : 'passed';

  return {
    failed: outcome !== 'passed',
    operationalFailure,
    outcome,
    exitCode: outcome === 'operational-failed' ? 2 : outcome === 'policy-failed' ? 1 : 0,
    reasons: [...operationalReasons, ...policyReasons],
  };
}

export function createScanEnvelope(
  result: ScanEngineResult,
  context: ScanSerializationContext = {}
): GuardScanResultEnvelope {
  const effectivePolicy: ScanPolicy = {
    ...context.policy,
    allowPartial: context.allowPartial ?? context.policy?.allowPartial,
  };
  const policyResult = context.policyResult || evaluateScanPolicy(result, effectivePolicy);

  return {
    schemaVersion: 'guardscan.scan.v1',
    command: context.command || 'security',
    run: {
      id: result.runId,
      startedAt: result.startedAt,
      completedAt: result.completedAt,
      durationMs: result.durationMs,
      status: context.executionStatus || (result.suppressions?.status === 'invalid' && result.status === 'complete'
        ? 'partial' : result.status),
      offline: result.offline,
      ci: context.ci === true,
      allowPartial: effectivePolicy.allowPartial === true,
      executionMode: context.executionMode || 'static-analysis',
      repository: result.repository || '.',
    },
    summary: summarizeFindings(result.findings),
    ...(context.baseline ? {baseline: context.baseline.summary} : {}),
    ...(context.dependencyChanges ? {dependencyChanges: context.dependencyChanges} : {}),
    ...(result.suppressions ? {suppressions: result.suppressions} : {}),
    security: {
      status: result.status,
      findings: annotateBaselineFindings(result.findings, context.baseline),
      scanners: context.baseline?.states ? result.scannerResults.map(scanner => ({
        ...scanner, findings: annotateBaselineFindings(scanner.findings, context.baseline),
      })) : result.scannerResults,
      knownExploitedEnrichment: collectKnownExploitedEnrichment(result),
      snapshotPersistenceError: collectSnapshotPersistenceError(result),
    },
    quality: normalizeEnvelopeSection(context.quality, 'not-provided'),
    sbom: normalizeEnvelopeSection(context.sbom, 'not-provided'),
    ai: normalizeEnvelopeSection(context.ai, 'not-requested'),
    policy: {
      status: policyResult.outcome,
      configuration: effectivePolicy,
      reasons: policyResult.reasons,
      exitCode: policyResult.exitCode,
    },
    errors: mergeExecutionErrors(result.errors, context.executionErrors || []),
  };
}

export function annotateBaselineFindings(
  findings: ScanFinding[], baseline: ScanSerializationContext['baseline']
): ScanFinding[] {
  const states = baseline?.states;
  return states ? findings.map(finding => {
    const baselineState = states.get(finding.fingerprint);
    return baselineState ? {...finding, baselineState} : finding;
  }) : findings;
}

function mergeExecutionErrors(
  left: readonly ScanExecutionError[],
  right: readonly ScanExecutionError[]
): ScanExecutionError[] {
  const errors = new Map<string, ScanExecutionError>();
  for (const error of [...left, ...right]) {
    const key = `${error.scanner}\0${error.code}\0${error.message}`;
    errors.set(key, error);
  }
  return [...errors.values()].sort((a, b) =>
    a.scanner.localeCompare(b.scanner) || a.code.localeCompare(b.code)
  );
}

function collectKnownExploitedEnrichment(
  result: ScanEngineResult
): Record<string, unknown> | undefined {
  const scannerEnrichment = result.scannerResults
    .find(scanner => scanner.scanner === 'dependencies')
    ?.metadata?.knownExploitedEnrichment;
  if (scannerEnrichment && typeof scannerEnrichment === 'object' && !Array.isArray(scannerEnrichment)) {
    return scannerEnrichment as Record<string, unknown>;
  }
  for (const finding of result.findings) {
    const enrichment = finding.metadata?.knownExploitedEnrichment;
    if (enrichment && typeof enrichment === 'object' && !Array.isArray(enrichment)) {
      return enrichment as Record<string, unknown>;
    }
  }
  const unavailable = result.errors.find(error => error.code === 'KEV_COVERAGE_UNAVAILABLE');
  if (!unavailable) {return undefined;}
  return {
    status: 'unavailable',
    source: 'cisa-kev',
    error: {
      code: unavailable.code,
      message: unavailable.message,
      retryable: unavailable.retryable,
    },
  };
}

function collectSnapshotPersistenceError(
  result: ScanEngineResult
): Record<string, unknown> | undefined {
  const error = result.scannerResults
    .find(scanner => scanner.scanner === 'dependencies')
    ?.metadata?.snapshotPersistenceError;
  return error && typeof error === 'object' && !Array.isArray(error)
    ? error as Record<string, unknown>
    : undefined;
}

export function serializeScanResult(
  result: ScanEngineResult,
  format: ScanOutputFormat,
  repoRoot: string = process.cwd(),
  context: ScanSerializationContext = {}
): string {
  if (format === 'sarif') {
    return JSON.stringify(toSarif(result, repoRoot, context), null, 2);
  }

  return JSON.stringify(createScanEnvelope(result, context), null, 2);
}

export function writeScanResult(
  result: ScanEngineResult,
  format: ScanOutputFormat,
  outputPath: string,
  repoRoot: string = process.cwd(),
  context: ScanSerializationContext = {}
): string {
  const target = prepareAtomicOutputTarget(outputPath, repoRoot);
  atomicReplaceText(target, serializeScanResult(result, format, repoRoot, context), {privateParent: false});
  return outputPath;
}

function normalizeEnvelopeSection(
  value: unknown,
  reason: string
): Record<string, unknown> {
  if (value === undefined || value === null) {
    return { status: 'skipped', reason };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return record.status ? record : { status: 'succeeded', data: record };
  }
  return { status: 'succeeded', data: value };
}

function summarizeFindings(
  findings: readonly Finding[]
): Record<ScanSeverity, number> & { total: number } {
  const summary = findings.reduce(
    (counts, finding) => {
      counts[finding.severity]++;
      return counts;
    },
    { critical: 0, high: 0, medium: 0, low: 0, info: 0 } as Record<ScanSeverity, number>
  );
  return { ...summary, total: findings.length };
}

function toSarif(
  result: ScanEngineResult,
  repoRoot: string,
  context: ScanSerializationContext = {}
): Record<string, unknown> {
  const failedScanners = result.scannerResults.filter(scanner => scanner.status === 'failed');
  const notifications = new Map<string, Record<string, unknown>>();
  for (const scanner of failedScanners) {
    notifications.set(scanner.scanner, {
      level: scanner.required ? 'error' : 'warning',
      message: {
        text: scanner.error?.message || `Scanner ${scanner.scanner} failed`,
      },
      descriptor: {
        id: `guardscan.scanner.${sanitizeRuleId(scanner.scanner)}`,
      },
    });
  }
  for (const error of [...result.errors.filter(error => error.scanner === 'suppressions'), ...(context.executionErrors || [])]) {
    notifications.set(error.scanner, {
      level: 'error',
      message: { text: error.message },
      descriptor: {
        id: `guardscan.scanner.${sanitizeRuleId(error.scanner)}`,
      },
    });
  }
  const policyResult = context.policyResult;
  if (policyResult?.failed) {
    notifications.set('policy', {
      level: 'error',
      message: {
        text: `GuardScan policy ${policyResult.outcome}: ${policyResult.reasons.join('; ') || 'policy failed'}`,
      },
      descriptor: {id: 'guardscan.policy'},
    });
  }
  const overallStatus = context.executionStatus || result.status;
  const customRules = result.scannerResults.find(scanner => scanner.scanner === 'custom-rules');
  const baseline = context.baseline;
  const absentRule = 'guardscan.baseline.absent';

  return {
    version: '2.1.0',
    $schema: OFFICIAL_SARIF_SCHEMA,
    runs: [
      {
        tool: {
          driver: {
            name: 'GuardScan',
            semanticVersion: PACKAGE_VERSION,
            informationUri: 'https://github.com/ntanwir10/GuardScan',
            rules: [
              ...buildSarifRules(result.findings),
              ...(baseline?.absent?.length ? [{id: absentRule, shortDescription: {text: 'Absent secret occurrence'}}] : []),
            ],
          },
        },
        invocations: [
          {
            executionSuccessful: overallStatus === 'complete' && result.suppressions?.status !== 'invalid',
            properties: {
              ...(baseline ? {baseline: baseline.summary} : {}),
              ...(result.suppressions ? {suppressions: result.suppressions} : {}),
              ...(customRules ? {customRules: {
                status: customRules.status, required: customRules.required, findingCount: customRules.findingCount,
              }} : {}),
              knownExploitedEnrichment: collectKnownExploitedEnrichment(result),
              snapshotPersistenceError: collectSnapshotPersistenceError(result),
              policy: policyResult ? {
                status: policyResult.outcome,
                reasons: policyResult.reasons,
                exitCode: policyResult.exitCode,
              } : undefined,
            },
            toolExecutionNotifications: notifications.size > 0
              ? [...notifications.values()]
              : undefined,
          },
        ],
        results: [...result.findings.map(finding => {
          const location = sarifLocationFor(finding, repoRoot);
          return {
            ruleId: finding.ruleId || ruleIdFor(finding),
            level: sarifLevelFor(finding.severity),
            message: { text: finding.description },
            locations: location ? [location] : undefined,
            baselineState: baseline?.states?.get(finding.fingerprint),
            suppressions: finding.suppression ? [{kind: 'external', properties: finding.suppression}] : undefined,
            partialFingerprints: {
              'guardscanFinding/v1': finding.fingerprint || fingerprintFor(finding, repoRoot),
            },
            properties: {
              severity: finding.severity,
              scanners: finding.scanners,
              suggestion: finding.suggestion,
              ...finding.metadata,
              ...(finding.occurrenceIds ? {occurrenceIds: finding.occurrenceIds} : {}),
            },
          };
        }), ...(baseline?.absent ?? []).map(id => ({
          ruleId: absentRule,
          kind: 'informational',
          level: 'none',
          baselineState: 'absent',
          message: {text: 'A previously observed secret occurrence is absent from this comparison scope.'},
          partialFingerprints: {'guardscanOccurrence/v2': id},
        }))],
      },
    ],
  };
}

function buildSarifRules(findings: readonly ScanFinding[]): Record<string, unknown>[] {
  const rules = new Map<string, ScanFinding>();
  for (const finding of findings) {
    // One rule can have lowered findings in tests, so its default level comes from the most severe one.
    const known = rules.get(finding.ruleId);
    if (!known || SEVERITY_RANK[finding.severity] > SEVERITY_RANK[known.severity]) {
      rules.set(finding.ruleId, finding);
    }
  }

  return Array.from(rules.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, finding]) => ({
      id,
      name: sanitizeRuleId(finding.category),
      shortDescription: { text: finding.category },
      help: finding.suggestion ? { text: finding.suggestion } : undefined,
      defaultConfiguration: { level: sarifLevelFor(finding.severity) },
      properties: { tags: ['security', `severity/${finding.severity}`] },
    }));
}

function sarifLocationFor(
  finding: Finding,
  repoRoot: string
): Record<string, unknown> | undefined {
  const normalized = normalizeArtifactPath(finding.file, repoRoot);
  if (!normalized || normalized.startsWith('<') || normalized.startsWith('commit:')) {
    return undefined;
  }

  return {
    physicalLocation: {
      artifactLocation: { uri: encodeSarifUri(normalized) },
      region: Number.isInteger(finding.line) && (finding.line || 0) > 0
        ? { startLine: finding.line }
        : undefined,
    },
  };
}

function encodeSarifUri(filePath: string): string {
  return filePath
    .split('/')
    .filter(segment => segment.length > 0)
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function ruleIdFor(finding: Finding): string {
  const explicitRuleId = (finding as Partial<ScanFinding>).ruleId;
  return explicitRuleId || `guardscan.${sanitizeRuleId(finding.category)}`;
}

function sanitizeRuleId(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-|-$/g, '') || 'finding';
}

function sarifLevelFor(severity: ScanSeverity): 'error' | 'warning' | 'note' {
  if (severity === 'critical' || severity === 'high') {
    return 'error';
  }
  if (severity === 'medium' || severity === 'low') {
    return 'warning';
  }
  return 'note';
}

function validateConcurrency(value?: number): number {
  const concurrency = value ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new Error(`Invalid scan concurrency: ${String(value)}. Use an integer from 1 to ${MAX_CONCURRENCY}.`);
  }
  return concurrency;
}

async function runBounded<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;

  const runners = Array.from(
    { length: Math.min(concurrency, values.length) },
    async () => {
      while (true) {
        const index = cursor++;
        if (index >= values.length) {
          return;
        }
        results[index] = await worker(values[index], index);
      }
    }
  );

  await Promise.all(runners);
  return results;
}

function determineExecutionStatus(scannerResults: readonly ScannerRunResult[]): ScanExecutionStatus {
  const required = scannerResults.filter(scanner => scanner.required);
  const failed = required.filter(scanner => scanner.status === 'failed');
  if (failed.length === 0) {
    return scannerResults.some(scanner => scanner.scanner === 'custom-rules' && scanner.status === 'failed')
      ? 'partial' : 'complete';
  }
  const succeeded = required.filter(scanner => scanner.status === 'succeeded');
  return succeeded.length === 0 ? 'failed' : 'partial';
}

function normalizeAndDedupeFindings(
  findings: readonly Finding[],
  scanner: string,
  repoRoot: string
): ScanFinding[] {
  const normalized = findings.map(finding => normalizeFinding(finding, scanner, repoRoot));
  return mergeAndSortFindings(normalized);
}

function normalizeFinding(finding: Finding, scanner: string, repoRoot: string): ScanFinding {
  const existing = finding as Partial<ScanFinding>;
  const normalizedFile = normalizeArtifactPath(finding.file, repoRoot) || '<unknown>';
  const ruleId = existing.ruleId || ruleIdFor(finding);
  const scanners = Array.from(new Set([...(existing.scanners || []), scanner])).sort();
  const normalized: ScanFinding = {
    ...finding,
    file: normalizedFile,
    ruleId,
    scanners,
    fingerprint: '',
  };
  normalized.fingerprint = existing.fingerprint || fingerprintFor(normalized, repoRoot);
  copyOccurrenceSource(finding, normalized);
  return normalized;
}

function mergeAndSortFindings(findings: readonly ScanFinding[]): ScanFinding[] {
  const merged = new Map<string, ScanFinding>();
  for (const finding of findings) {
    const current = merged.get(finding.fingerprint);
    if (!current) {
      const copy = { ...finding, scanners: [...finding.scanners] };
      copyOccurrenceSource(finding, copy);
      merged.set(finding.fingerprint, copy);
      continue;
    }
    copyOccurrenceSource(finding, current);
    current.scanners = Array.from(new Set([...current.scanners, ...finding.scanners])).sort();
    if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[current.severity]) {
      current.severity = finding.severity;
    }
    if (!current.suggestion && finding.suggestion) {
      current.suggestion = finding.suggestion;
    }
  }

  return Array.from(merged.values()).sort((left, right) =>
    left.file.localeCompare(right.file) ||
    (left.line || 0) - (right.line || 0) ||
    left.ruleId.localeCompare(right.ruleId) ||
    SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity] ||
    left.fingerprint.localeCompare(right.fingerprint)
  );
}

function fingerprintFor(finding: Finding, repoRoot: string): string {
  const file = normalizeArtifactPath(finding.file, repoRoot) || '<unknown>';
  const payload = [
    ruleIdFor(finding),
    file,
    Number.isInteger(finding.line) && (finding.line || 0) > 0 ? String(finding.line) : '',
    finding.description.replace(/\s+/g, ' ').trim().toLowerCase(),
  ].join('\u0000');
  return createHash('sha256').update(payload).digest('hex');
}

function resolveRepositoryRoot(repoPath: string): string {
  const resolved = fs.realpathSync(path.resolve(repoPath));
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error('Scan repository path must be a directory.');
  }
  return resolved;
}

/** Walkers report canonical paths. A report that does not exist yet cannot be discovered. */
function canonicalReportOutputPath(output: string | undefined): string | undefined {
  if (!output) {return undefined;}
  try {
    return fs.realpathSync(path.resolve(output));
  } catch {
    return path.resolve(output);
  }
}

function resolveScanFiles(files: readonly ScanFile[], repoRoot: string): ScanFile[] {
  return files
    .map(file => ({
      ...file,
      path: assertInsideRepository(
        path.isAbsolute(file.path) ? file.path : path.resolve(repoRoot, file.path),
        repoRoot
      ),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function assertInsideRepository(filePath: string, repoRoot: string): string {
  const resolved = fs.realpathSync(path.resolve(filePath));
  const relative = path.relative(repoRoot, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Scan file resolves outside the repository root.');
  }
  return resolved;
}

function normalizeArtifactPath(filePath: string, repoRoot: string): string | undefined {
  if (!filePath) {
    return undefined;
  }
  if (filePath.startsWith('commit:')) {
    return filePath;
  }
  if (filePath.startsWith('<')) {
    return filePath;
  }

  // A backslash separates directories only on Windows; on POSIX it is a literal filename character.
  const normalizedInput = normalizeRelativePathForPlatform(filePath);
  const absolute = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(repoRoot, normalizedInput);
  const relative = path.relative(repoRoot, absolute);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return '<external>';
  }
  return normalizeRelativePathForPlatform(relative) || '.';
}

function sanitizeScannerError(scanner: string, error: unknown, repoRoot: string): ScannerError {
  const source = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : 'Unexpected scanner error';
  const errorCode = extractErrorCode(error);
  const message = sanitizeErrorMessage(source, repoRoot);
  return {
    code: errorCode,
    message: `${scanner} scanner failed${message ? `: ${message}` : ''}`,
    retryable: ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'RATE_LIMITED', 'SERVICE_UNAVAILABLE']
      .includes(errorCode),
  };
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const raw = String((error as { code?: unknown }).code || '');
    const normalized = raw.toUpperCase().replace(/[^A-Z0-9_.-]/g, '');
    if (normalized) {
      return normalized.slice(0, 64);
    }
  }
  if (error instanceof Error && error.name && error.name !== 'Error') {
    return error.name.toUpperCase().replace(/[^A-Z0-9_.-]/g, '').slice(0, 64) || 'SCANNER_FAILED';
  }
  return 'SCANNER_FAILED';
}

function sanitizeErrorMessage(message: string, repoRoot: string): string {
  const escapedRoot = escapeRegExp(repoRoot);
  const escapedHome = escapeRegExp(os.homedir());
  return message
    .replace(new RegExp(escapedRoot, 'g'), '<repo>')
    .replace(new RegExp(escapedHome, 'g'), '~')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/\b(api[_-]?key|token|password|secret)\s*[=:]\s*[^\s,;]+/gi, '$1=<redacted>')
    .replace(AWS_ACCESS_KEY_PATTERN, '<redacted>')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function dependencyManifestFor(ecosystem: string): string {
  const manifests: Record<string, string> = {
    npm: 'package.json',
    pip: 'requirements.txt',
    go: 'go.mod',
    ruby: 'Gemfile',
    cargo: 'Cargo.toml',
    maven: 'pom.xml',
  };
  return manifests[ecosystem] || 'dependencies';
}

function normalizeSeverity(severity: string): ScanSeverity {
  if (
    severity === 'critical' ||
    severity === 'high' ||
    severity === 'medium' ||
    severity === 'low' ||
    severity === 'info'
  ) {
    return severity;
  }
  return 'medium';
}

function hasSqlConcatenation(line: string): boolean {
  // Match within the same segment as the old non-dotAll pattern.
  for (const segment of line.split(/[\r\u2028\u2029]/)) {
    const plus = segment.indexOf('+');
    if (plus < 0) {continue;}
    if (/where/i.test(segment.slice(plus + 1))) {return true;}
    const keyword = /select|insert|update|delete/i.exec(segment);
    if (keyword) {
      const concatenation = segment.indexOf('+', keyword.index + keyword[0].length);
      if (concatenation >= 0 && segment.includes('$', concatenation + 1)) {return true;}
    }
  }
  return false;
}

function scanFileForVulnerabilities(filePath: string, content: string): Finding[] {
  const findings: Finding[] = [];
  const lines = content.split('\n');
  // Comments and string/regex bodies blanked: calls must be code, while secrets and SQL live inside strings.
  const codeLines = executableView(content, filePath).split('\n');
  const securityPatterns = [
    {
      code: false,
      pattern: /(password|passwd|pwd|secret|api[_-]?key|apikey|token|auth[_-]?token)\s*[=:]\s*['"][^'"]+['"]/i,
      severity: 'critical' as const,
      category: 'Hardcoded Secrets',
      description: 'Potential hardcoded credentials or secrets detected',
      suggestion: 'Use environment variables or secure secret management',
    },
    {
      code: false,
      pattern: {test: hasSqlConcatenation},
      severity: 'high' as const,
      category: 'SQL Injection',
      description: 'Potential SQL injection vulnerability',
      suggestion: 'Use parameterized queries or prepared statements',
    },
    {
      code: true,
      pattern: /innerHTML\s*=|document\.write\(/,
      severity: 'high' as const,
      category: 'XSS',
      description: 'Potential cross-site scripting vulnerability',
      suggestion: 'Use textContent or properly sanitize HTML',
    },
    {
      code: true,
      pattern: /\beval\s*\(|new Function\s*\(/,
      severity: 'high' as const,
      category: 'Code Injection',
      description: 'Dynamic code execution detected',
      suggestion: 'Avoid eval/new Function and use safer parsing strategies',
    },
    {
      code: true,
      pattern: /child_process\.(exec|execSync)\s*\(/,
      severity: 'high' as const,
      category: 'Command Injection',
      description: 'Shell command execution can be vulnerable when arguments are interpolated',
      suggestion: 'Use execFile/spawn with argv arrays and validate inputs',
    },
  ];

  lines.forEach((line, index) => {
    for (const pattern of securityPatterns) {
      if (pattern.pattern.test(pattern.code ? codeLines[index] ?? line : line)) {
        findings.push({
          severity: pattern.severity,
          category: pattern.category,
          file: filePath,
          line: index + 1,
          description: pattern.description,
          suggestion: pattern.suggestion,
        });
      }
    }
  });

  return findings;
}

export const scanEngine = new ScanEngine();
