// Implements `guardscan scan`: parses its flags, runs the scan engine and prints or writes the report.
import chalk from 'chalk';
import { ConfigManager } from '../core/config';
import { codeMetricsAnalyzer } from '../core/code-metrics';
import { codeSmellDetector } from '../core/code-smells';
import {
  analyzeDependencyInsights,
  DependencyInsightsCoverage,
  DependencyInsightsReport,
} from '../core/dependency-insights';
import { projectLicenseNotice, resolveProjectLicense } from '../core/project-license';
import { licenseScanner, LicenseReport } from '../core/license-scanner';
import { linterIntegration } from '../core/linter-integration';
import { LOCCounter, locCounter } from '../core/loc-counter';
import { compareWithBaseCommit, markNewFindings, resolveComparisonBase } from '../core/new-findings';
import { optionalCheckLines, resolveOptionalChecks } from '../core/optional-checks';
import { collectPackageInventory, PackageInventory, PackageInventoryError } from '../core/package-inventory';
import { repositoryManager } from '../core/repository';
import { loadLicensePolicy, LicensePolicyOptions } from '../core/license-policy';
import { loadReviewedSuppressions, ReviewedSuppressionOptions, reviewScanSuppressions, suppressionReportLines } from '../core/reviewed-suppressions';
import { resolveCustomRuleMode } from '../core/rule-engine';
import { compareDependenciesToRef, dependencyChangesMarkdown, describeDependencyChanges, DependencyChangesReport } from '../core/dependency-changes';
import { describeBaseline, runScanBaseline, ScanBaseline, validateBaselineOptions } from '../core/scan-baseline';
import { detectServices, ServiceDetection } from '../core/service-catalog';
import {
  annotateBaselineFindings,
  evaluateScanPolicy,
  ScanEngineOptions,
  ScanEngineResult,
  ScanExecutionError,
  ScanExecutionStatus,
  ScanOutputFormat,
  ScanPolicy,
  ScanPolicyResult,
  scanEngine,
  writeScanResult,
} from '../core/scan-engine';
import { createTelemetryRecorder } from '../core/telemetry';
import { hasConfiguredJestRunner, testRunner } from '../core/test-runner';
import { handleCommandError } from '../utils/error-handler';
import { reporter, ReviewResult } from '../utils/reporter';
import { EffectiveExecutionPolicy, environmentDisablesCache, resolveExecutionPolicy } from '../utils/execution-policy';
import { classifySbomInventoryErrors } from './sbom';

interface ScanOptions extends ReviewedSuppressionOptions, LicensePolicyOptions {
  skipTests?: boolean;
  skipPerf?: boolean;
  skipMutation?: boolean;
  skipAi?: boolean;
  coverage?: boolean;
  licenses?: boolean;
  cve?: boolean;
  allowPartial?: boolean;
  runProjectCode?: boolean;
  isolateProjectNetwork?: boolean;
  concurrency?: string;
  scope?: string;
  cloud?: boolean;
  cache?: boolean;
  offline?: boolean;
  format?: 'markdown' | 'html' | ScanOutputFormat;
  output?: string;
  failOn?: 'critical' | 'high' | 'medium' | 'low' | 'info';
  maxFindings?: string;
  dependencyInsights?: boolean;
  rules?: boolean;
  requireRules?: boolean;
  baselineRef?: string;
  baselineFile?: string;
  writeBaseline?: string;
  api?: boolean;
  compliance?: boolean;
  newSince?: string;
  fullTestSeverity?: boolean;
}

type CheckStatus = 'succeeded' | 'failed' | 'skipped';

export interface CheckResult {
  status: CheckStatus;
  durationMs: number;
  data?: unknown;
  error?: { code: string; message: string; retryable: boolean };
  reason?: string;
}

export interface QualitySection {
  status: 'complete' | 'partial' | 'failed' | 'skipped';
  checks: {
    tests: CheckResult;
    metrics: CheckResult;
    smells: CheckResult;
    lint: CheckResult;
    performance: CheckResult;
    mutation: CheckResult;
  };
}

export interface SbomSection {
  status: 'succeeded' | 'partial' | 'failed';
  format?: string;
  document?: unknown;
  error?: { code: string; message: string; retryable: boolean };
  metadata?: { coverageWarnings: PackageInventoryError[] };
  /** Services and SDKs detected from direct inventory coordinates. */
  services?: ServiceDetection[];
  /** Coverage of the optional dependency-insights scanner, when it ran. */
  dependencyInsights?: { status: 'succeeded' | 'partial' | 'failed'; coverage?: DependencyInsightsCoverage };
}

export async function scanCommand(options: ScanOptions): Promise<void> {
  const startedAt = Date.now();
  console.log(chalk.cyan.bold('\n🛡️  GuardScan - Comprehensive Security & Quality Analysis\n'));

  try {
    validateBaselineOptions(options);
    const repoInfo = repositoryManager.getRepoInfo();
    const reviewedPolicy = loadReviewedSuppressions(repoInfo.path, options);
    const licensePolicy = loadLicensePolicy(repoInfo.path, options);
    const config = new ConfigManager().loadOrInit();
    warnDeprecatedNoCloud(options.cloud);
    const executionPolicy = resolveExecutionPolicy({
      configOffline: config.offlineMode,
      offline: options.offline,
      cloud: options.cloud,
      runProjectCode: options.runProjectCode,
      isolateProjectNetwork: options.isolateProjectNetwork,
      cve: options.cve === true && config.vulnerabilities?.enabled !== false,
      allowPartial: options.allowPartial,
    });
    if (options.runProjectCode && !executionPolicy.runProjectCode) {
      console.warn(chalk.yellow(
        'Warning: --run-project-code is disabled in offline mode. Use guardscan test for explicit offline local tests.'
      ));
    }
    const { offline } = executionPolicy;
    const allowPartial = executionPolicy.allowPartial;
    const concurrency = parseConcurrency(options.concurrency);
    const vulnerabilityScope = parseScope(options.scope || config.vulnerabilities?.scope);
    const useCache = options.cache !== false &&
      !environmentDisablesCache() &&
      config.cache?.enabled !== false;
    const includeVulnerabilities = executionPolicy.includeCve;
    const inventory = collectPackageInventory(repoInfo.path);
    const comparisonBase = options.newSince === undefined ? undefined : resolveComparisonBase(repoInfo.path, options.newSince);
    const locResult = await locCounter.count();

    const executionNotices = [chalk.gray(`Repository: ${repoInfo.name}`)];
    if (!includeVulnerabilities) {
      executionNotices.push(chalk.gray('Dependency vulnerability scanning: disabled'));
    }
    if (executionPolicy.runProjectCode) {
      executionNotices.push(chalk.yellow.bold('\n⚠ Trust warning: repository-controlled code execution enabled.'));
      executionNotices.push(chalk.yellow(
        executionPolicy.isolateProjectNetwork
          ? '  Tests and linters can read accessible files and modify the repository; network isolation was requested.'
          : '  Tests and linters can read accessible files, modify the repository, and use the network.'
      ));
      executionNotices.push(chalk.yellow('  Run this only for repositories you trust.\n'));
    }
    console.log(executionNotices.join('\n'));

    // One inventory and one license report feed CVE, license, and SBOM work.
    const projectLicense = resolveProjectLicense(repoInfo.path, config.projectLicense);
    const licenseNotice = projectLicenseNotice(projectLicense);
    if (licenseNotice) {console.warn(chalk.yellow(licenseNotice));}
    const licenseReportPromise = licenseScanner.scan(repoInfo.path, projectLicense.projectType, {
      offline,
      runProjectCode: executionPolicy.runProjectCode,
      networkIsolation: executionPolicy.isolateProjectNetwork,
      inventory,
      projectLicense: projectLicense.license,
    });
    const includeDependencyInsights = options.dependencyInsights !== false;
    const dependencyChanges = options.baselineRef !== undefined
      ? compareDependenciesToRef(repoInfo.path, options.baselineRef, inventory) : undefined;
    const insightsPromise = includeDependencyInsights ? analyzeDependencyInsights(inventory) : undefined;

    const scanOptions: ScanEngineOptions = {
      repoPath: repoInfo.path,
      files: locResult.fileBreakdown,
      fileSelection: 'discovered',
      skippedFiles: locResult.skippedFiles,
      offline,
      includeLicenses: options.licenses === true,
      licensePolicy,
      includeVulnerabilities,
      allowPartial,
      cache: useCache,
      concurrency,
      reportOutputPath: options.output,
      vulnerabilityScope,
      vulnerabilityEndpoint: config.vulnerabilities?.endpoint,
      vulnerabilitySnapshotMaxAgeDays: config.vulnerabilities?.snapshotMaxAgeDays,
      vulnerabilityEnrichKnownExploited:
        config.vulnerabilities?.enrichKnownExploited !== false,
      packageInventory: inventory,
      licenseReport: licenseReportPromise,
      projectLicense: config.projectLicense,
      includeDependencyInsights,
      dependencyInsights: insightsPromise,
      customRules: resolveCustomRuleMode(options, config.customRules),
      dependencyChanges,
      ...resolveOptionalChecks(options, config.optionalChecks),
      fullTestSeverity: options.fullTestSeverity === true,
    };
    const securityPromise = scanEngine.runSecurityScan(scanOptions);
    const qualityPromise = runQualityAnalysis(repoInfo.path, options, executionPolicy);
    const sbomPromise = createSbomSection(licenseReportPromise, inventory, repoInfo.name, insightsPromise);

    const [unreviewedSecurity, quality, sbom] = await Promise.all([
      securityPromise,
      qualityPromise,
      sbomPromise,
    ]);
    const comparison = comparisonBase && await compareWithBaseCommit(repoInfo.path, comparisonBase, unreviewedSecurity, async baseRoot => {
      const baseFiles = await new LOCCounter(baseRoot).count();
      const baseInventory = collectPackageInventory(baseRoot);
      const result = await scanEngine.runSecurityScan({
        ...scanOptions,
        repoPath: baseRoot,
        files: baseFiles.fileBreakdown,
        skippedFiles: baseFiles.skippedFiles,
        includeGitHistory: false,
        reportOutputPath: undefined,
        includeVulnerabilities: false,
        packageInventory: baseInventory,
        licenseReport: undefined,
        dependencyInsights: undefined,
      });
      return {result, inventory: baseInventory};
    });
    const baseline = comparison ?? await runScanBaseline(options, repoInfo.path, unreviewedSecurity);
    const securityResult = markNewFindings(reviewScanSuppressions(unreviewedSecurity, reviewedPolicy), comparison);

    const ai = aiState(options.skipAi === true, config.provider);
    const policy: ScanPolicy = {
      failOn: options.failOn || (options.ci ? 'high' : undefined),
      maxFindings: parseMaxFindings(options.maxFindings),
      allowPartial,
      ...(comparison ? {newOnly: true} : {}),
    };
    const { result: policyResult, executionStatus, errors } = evaluateComprehensivePolicy(
      securityResult,
      quality,
      sbom,
      policy,
      baseline?.error
    );

    const outputFormat = resolveOutputFormat(options.format, options.ci);
    let reportPath: string;
    if (outputFormat === 'markdown' || outputFormat === 'html') {
      const review = comprehensiveReview(
        securityResult,
        quality,
        sbom,
        policyResult,
        repoInfo,
        locResult,
        Date.now() - startedAt,
        executionPolicy.runProjectCode,
        baseline,
        dependencyChanges
      );
      reportPath = await reporter.saveReport(
        review,
        outputFormat,
        options.output,
        'comprehensive',
        repoInfo.path
      );
    } else {
      reportPath = writeScanResult(
        securityResult,
        outputFormat,
        options.output || `guardscan-scan.${outputFormat === 'sarif' ? 'sarif' : 'json'}`,
        repoInfo.path,
        {
          command: 'scan',
          ci: options.ci,
          allowPartial,
          quality,
          sbom,
          ai,
          policy,
          policyResult,
          executionStatus,
          executionErrors: errors,
          baseline,
          dependencyChanges,
          executionMode: executionPolicy.runProjectCode
            ? 'project-code-executed'
            : 'static-analysis',
        }
      );
    }

    console.log(chalk.green(`\n✓ Report saved: ${reportPath}`));
    displaySummary(securityResult, quality, sbom, policyResult, Date.now() - startedAt, baseline, dependencyChanges);
    applyExitCode(policyResult.exitCode);

    await createTelemetryRecorder(config).record({
      action: 'scan',
      loc: locResult.codeLines,
      durationMs: Date.now() - startedAt,
      model: 'comprehensive-scan',
    });
  } catch (error) {
    handleCommandError(error, 'Scan', 2);
  }
}

export async function runQualityAnalysis(
  repoPath: string,
  options: ScanOptions,
  executionPolicy: EffectiveExecutionPolicy = resolveExecutionPolicy()
): Promise<QualitySection> {
  const skippedTests: CheckResult = {
    status: 'skipped',
    durationMs: 0,
    reason: executionPolicy.runProjectCode ? 'disabled-by---skip-tests' : 'project-code-execution-not-enabled',
  };
  const [rawTests, metrics, smells, rawLint] = await Promise.all([
    options.skipTests || !executionPolicy.runProjectCode
      ? Promise.resolve(skippedTests)
      : runCheck('tests', () => testRunner.runTests(repoPath, options.coverage === true, executionPolicy)),
    runCheck('metrics', () => codeMetricsAnalyzer.analyze(repoPath)),
    runCheck('smells', () => codeSmellDetector.detect(repoPath)),
    executionPolicy.runProjectCode
      ? runCheck('lint', () => linterIntegration.runAll(repoPath, executionPolicy))
      : Promise.resolve(skippedTests),
  ]);
  const tests = requireConfiguredToolOutput(
    'tests',
    markRetainedExecutionErrors('tests', rawTests),
    hasConfiguredJestRunner(repoPath)
  );
  const lint = requireConfiguredToolOutput(
    'lint',
    markRetainedExecutionErrors('lint', rawLint),
    linterIntegration.hasConfiguredLinter(repoPath)
  );
  const checks = {
    tests,
    metrics,
    smells,
    lint,
    performance: {
      status: 'skipped' as const,
      durationMs: 0,
      reason: options.skipPerf ? 'disabled-by---skip-perf' : 'not-part-of-default-scan',
    },
    mutation: {
      status: 'skipped' as const,
      durationMs: 0,
      reason: options.skipMutation ? 'disabled-by---skip-mutation' : 'not-part-of-default-scan',
    },
  };
  const attempted = [tests, metrics, smells, lint].filter(check => check.status !== 'skipped');
  const failures = attempted.filter(check => check.status === 'failed').length;
  return {
    status: attempted.length === 0
      ? 'skipped'
      : failures === 0
        ? 'complete'
        : failures === attempted.length
          ? 'failed'
          : 'partial',
    checks,
  };
}

function markRetainedExecutionErrors(name: string, check: CheckResult): CheckResult {
  if (check.status !== 'succeeded' || !Array.isArray(check.data)) {return check;}
  const messages = check.data.flatMap(value => {
    if (!value || typeof value !== 'object' || !('executionError' in value)) {return [];}
    const message = (value as { executionError?: unknown }).executionError;
    return typeof message === 'string' && message.trim() ? [message.trim()] : [];
  });
  if (messages.length === 0) {return check;}
  return {
    ...check,
    status: 'failed',
    error: {
      code: 'TOOL_EXECUTION_PARTIAL',
      message: `${name} execution was incomplete: ${messages.join('; ')}`,
      retryable: true,
    },
  };
}

function requireConfiguredToolOutput(
  name: string,
  check: CheckResult,
  configured: boolean
): CheckResult {
  if (configured && check.status === 'succeeded' && Array.isArray(check.data) && check.data.length === 0) {
    return {
      status: 'failed',
      durationMs: check.durationMs,
      error: {
        code: 'TOOL_OUTPUT_UNAVAILABLE',
        message: `${name} tool was configured but produced no parseable result`,
        retryable: false,
      },
    };
  }
  return check;
}

async function runCheck(name: string, operation: () => Promise<unknown>): Promise<CheckResult> {
  const startedAt = Date.now();
  try {
    const data = await operation();
    return {
      status: 'succeeded',
      durationMs: Date.now() - startedAt,
      data,
    };
  } catch (error) {
    return {
      status: 'failed',
      durationMs: Date.now() - startedAt,
      error: safeOperationalError(name, error),
    };
  }
}

export async function createSbomSection(
  report: Promise<LicenseReport>,
  inventory: PackageInventory,
  projectName: string,
  insights?: Promise<DependencyInsightsReport>
): Promise<SbomSection> {
  // Attach the handler now; the scan engine awaits the same promise later.
  const insightsSection = insights?.then(
    result => ({
      status: result.coverage.sourceFilesSkipped > 0 ? 'partial' as const : 'succeeded' as const,
      coverage: result.coverage,
    }),
    () => ({ status: 'failed' as const })
  );
  const section = await createSbomDocumentSection(report, inventory, projectName);
  return {
    ...section,
    services: detectServices(inventory.coordinates),
    ...(insightsSection ? { dependencyInsights: await insightsSection } : {}),
  };
}

async function createSbomDocumentSection(
  report: Promise<LicenseReport>,
  inventory: PackageInventory,
  projectName: string
): Promise<SbomSection> {
  try {
    const resolved = await report;
    const {fatal, warnings} = classifySbomInventoryErrors(inventory.errors);
    const incomplete = fatal.length > 0;
    return {
      status: incomplete ? 'partial' : 'succeeded',
      format: 'spdx',
      document: licenseScanner.generateSBOM(resolved.findings, 'spdx', projectName),
      error: incomplete
        ? {
          code: 'INVENTORY_INCOMPLETE',
          message: `SBOM inventory is incomplete (${fatal.length} package metadata error(s))`,
          retryable: false,
        }
        : undefined,
      metadata: warnings.length > 0 ? {coverageWarnings: warnings} : undefined,
    };
  } catch (error) {
    return { status: 'failed', error: safeOperationalError('sbom', error) };
  }
}

export function evaluateComprehensivePolicy(
  security: ScanEngineResult,
  quality: QualitySection,
  sbom: SbomSection,
  policy: ScanPolicy,
  baselineError?: ScanExecutionError
): { result: ScanPolicyResult; executionStatus: ScanExecutionStatus; errors: ScanExecutionError[] } {
  const findingPolicy = evaluateScanPolicy(security.findings, {
    failOn: policy.failOn,
    maxFindings: policy.maxFindings,
    newOnly: policy.newOnly,
  });
  const coveragePolicy = evaluateScanPolicy(security, {
    allowPartial: policy.allowPartial,
  });
  const operationalReasons = coveragePolicy.operationalFailure ? [...coveragePolicy.reasons] : [];
  const policyReasons = [...findingPolicy.reasons];
  const errors: ScanExecutionError[] = [...security.errors];
  if (baselineError) {
    operationalReasons.push(baselineError.message);
    errors.push(baselineError);
  }

  for (const [name, check] of Object.entries(quality.checks)) {
    if (check.status === 'failed' && check.error) {
      if (!policy.allowPartial || quality.status === 'failed') {
        operationalReasons.push(`Quality check failed to execute: ${name}`);
      }
      errors.push({ scanner: `quality.${name}`, ...check.error });
    }
  }
  if (sbom.status !== 'succeeded' && sbom.error) {
    if (!policy.allowPartial || sbom.status === 'failed') {
      operationalReasons.push(
        sbom.status === 'failed' ? 'SBOM generation failed' : 'SBOM inventory is incomplete'
      );
    }
    errors.push({ scanner: 'sbom', ...sbom.error });
  }

  const tests = checkDataArray(quality.checks.tests);
  const failedTests = tests.reduce((total, result: any) => total + finiteCount(result?.failed), 0);
  if (failedTests > 0) {
    policyReasons.push(`${failedTests} test(s) failed`);
  }
  const lintReports = checkDataArray(quality.checks.lint);
  const lintErrors = lintReports.reduce((total, report: any) => total + finiteCount(report?.errors), 0);
  if (lintErrors > 0) {
    policyReasons.push(`${lintErrors} lint error(s) found`);
  }

  const reasons = [...operationalReasons, ...policyReasons];
  const operationalFailure = operationalReasons.length > 0;
  const outcome = operationalFailure
    ? 'operational-failed' as const
    : policyReasons.length > 0
      ? 'policy-failed' as const
      : 'passed' as const;
  const result: ScanPolicyResult = {
    failed: outcome !== 'passed',
    operationalFailure,
    outcome,
    exitCode: outcome === 'operational-failed' ? 2 : outcome === 'policy-failed' ? 1 : 0,
    reasons,
  };
  const anyOperationalFailure = operationalReasons.length > 0
    || security.status !== 'complete'
    || quality.status !== 'complete'
    || sbom.status !== 'succeeded';
  const everyMajorSectionFailed = security.status === 'failed' && quality.status === 'failed' && sbom.status === 'failed';
  return {
    result,
    executionStatus: everyMajorSectionFailed ? 'failed' : anyOperationalFailure ? 'partial' : 'complete',
    errors,
  };
}

function checkDataArray(check: CheckResult): any[] {
  return Array.isArray(check.data) ? check.data : [];
}

function finiteCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function safeOperationalError(name: string, error: unknown): CheckResult['error'] {
  const candidate = error as { code?: unknown } | undefined;
  const code = typeof candidate?.code === 'string'
    ? candidate.code.toUpperCase().replace(/[^A-Z0-9_.-]/g, '').slice(0, 64)
    : 'CHECK_FAILED';
  return {
    code: code || 'CHECK_FAILED',
    message: `${name} check failed`,
    retryable: ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(code),
  };
}

function comprehensiveReview(
  security: ScanEngineResult,
  quality: QualitySection,
  sbom: SbomSection,
  policy: ScanPolicyResult,
  repoInfo: ReturnType<typeof repositoryManager.getRepoInfo>,
  locStats: Awaited<ReturnType<typeof locCounter.count>>,
  durationMs: number,
  ranProjectCode: boolean,
  baseline?: ScanBaseline,
  dependencyChanges?: DependencyChangesReport
): ReviewResult {
  const tests = checkDataArray(quality.checks.tests);
  const failedTests = tests.reduce((sum, result: any) => sum + finiteCount(result?.failed), 0);
  const customRules = security.scannerResults.find(scanner => scanner.scanner === 'custom-rules');
  const summary = [
    `Security findings: ${security.findings.length}`,
    `Security coverage: ${security.status}`,
    ...(customRules ? [`Custom rules: ${customRules.status}${customRules.error ? ` (${customRules.error.message})` : ''}`] : []),
    `Quality coverage: ${quality.status}`,
    `Failing tests: ${failedTests}`,
    `SBOM: ${sbom.status}`,
    `Policy: ${policy.outcome}`,
    ...(baseline ? [describeBaseline(baseline.summary)] : []),
    ...suppressionReportLines(security.suppressions),
    ...optionalCheckLines(security),
  ].join('\n') + dependencyInsightsMarkdown(sbom) +
    (dependencyChanges ? dependencyChangesMarkdown(dependencyChanges) : '');
  return {
    summary,
    findings: annotateBaselineFindings(security.findings, baseline),
    recommendations: policy.reasons.length > 0
      ? policy.reasons.map(reason => `Resolve: ${reason}`)
      : ['Continue scanning on every pull request.'],
    metadata: {
      timestamp: new Date().toISOString(),
      repoInfo,
      locStats,
      provider: 'comprehensive-scan',
      model: 'multi-tool',
      durationMs,
      executionMode: ranProjectCode ? 'project-code-executed' : 'static-analysis',
    },
  };
}

function dependencyInsightsMarkdown(sbom: SbomSection): string {
  const lines: string[] = [];
  if (sbom.services && sbom.services.length > 0) {
    lines.push('', '### Services and SDKs', '');
    for (const service of sbom.services) {
      lines.push(`- **${service.service}** (${service.category}): \`${service.package}@${service.version}\` ` +
        `in \`${service.manifestPath}\` (${service.scope})`);
    }
  }
  const insights = sbom.dependencyInsights;
  if (insights) {
    lines.push('', '### Dependency insights', '', `- Status: ${insights.status}`);
    const coverage = insights.coverage;
    if (coverage) {
      const analyzed = coverage.manifestsAnalyzed;
      lines.push(`- Manifests analyzed: npm ${analyzed.npm}, pip ${analyzed.pip}, go ${analyzed.go}`);
      lines.push(`- Source files analyzed: ${coverage.sourceFilesAnalyzed} ` +
        `(unreadable: ${coverage.sourceFilesSkipped}, over size limit: ${coverage.sourceFilesTooLarge})`);
      lines.push(`- Uncertain results: ${coverage.uncertain}`);
      if (coverage.installScripts.notDeterminable.length > 0) {
        lines.push(`- Install scripts not determinable: ${coverage.installScripts.notDeterminable.join(', ')}`);
      }
      if (coverage.manifestsNotAnalyzed.length > 0) {
        lines.push(`- Manifests not analyzed: ${coverage.manifestsNotAnalyzed.join(', ')}`);
      }
    }
  }
  return lines.join('\n');
}

function displaySummary(
  security: ScanEngineResult,
  quality: QualitySection,
  sbom: SbomSection,
  policy: ScanPolicyResult,
  durationMs: number,
  baseline?: ScanBaseline,
  dependencyChanges?: DependencyChangesReport
): void {
  console.log(chalk.white.bold('\n📊 Scan Summary'));
  console.log(`  Security: ${security.findings.length} finding(s), coverage ${security.status}`);
  console.log(`  Quality: ${quality.status}`);
  console.log(`  SBOM: ${sbom.status}`);
  console.log(`  Policy: ${policy.outcome}`);
  for (const reason of policy.reasons) {
    console.log(chalk.red(`    - ${reason}`));
  }
  console.log([
    ...(baseline ? [`  ${describeBaseline(baseline.summary)}`] : []),
    ...(dependencyChanges ? [`  ${describeDependencyChanges(dependencyChanges)}`] : []),
    ...[...suppressionReportLines(security.suppressions), ...optionalCheckLines(security)].map(line => `  ${line}`),
    chalk.gray(`  Duration: ${(durationMs / 1000).toFixed(1)}s`),
  ].join('\n'));
}

function aiState(skipAi: boolean, provider: string): Record<string, unknown> {
  if (skipAi) {
    return { status: 'skipped', reason: 'disabled-by---skip-ai' };
  }
  if (!provider || provider === 'none') {
    return { status: 'skipped', reason: 'provider-not-configured' };
  }
  return {
    status: 'not-run',
    reason: 'AI review is a separate workflow; use guardscan run',
    provider,
  };
}

function warnDeprecatedNoCloud(cloud?: boolean): void {
  if (cloud === false || process.argv.slice(2).includes('--no-cloud')) {
    console.warn('Warning: --no-cloud is deprecated; use --offline instead.');
  }
}

function resolveOutputFormat(format: ScanOptions['format'], ci?: boolean): 'markdown' | 'html' | ScanOutputFormat {
  const resolved = format || (ci ? 'json' : 'markdown');
  if (resolved !== 'markdown' && resolved !== 'html' && resolved !== 'json' && resolved !== 'sarif') {
    throw new Error(`Invalid report format: ${resolved}. Use markdown, html, json, or sarif.`);
  }
  return resolved;
}

function parseConcurrency(value?: string): number {
  const parsed = value === undefined ? 4 : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 16) {
    throw new Error('Invalid --concurrency value. Use an integer from 1 to 16.');
  }
  return parsed;
}

function parseScope(value?: string): 'all' | 'runtime' {
  const scope = value || 'all';
  if (scope !== 'all' && scope !== 'runtime') {
    throw new Error('Invalid --scope value. Use all or runtime.');
  }
  return scope;
}

function parseMaxFindings(value?: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error('Invalid --max-findings value. Use a non-negative integer.');
  }
  return parsed;
}

function applyExitCode(exitCode: 0 | 1 | 2): void {
  const current = Number(process.exitCode || 0);
  process.exitCode = Math.max(Number.isFinite(current) ? current : 0, exitCode);
}
