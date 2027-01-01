// Implements `guardscan security`: scans for secrets, vulnerabilities and insecure code patterns and reports the findings.
/* eslint-disable no-console -- The security command reports scan progress and its summary. */
import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';
import { AICache } from '../core/ai-cache';
import { CodebaseIndexer } from '../core/codebase-indexer';
import { configManager, Config } from '../core/config';
import { licenseScanner } from '../core/license-scanner';
import { LOCCounter, locCounter } from '../core/loc-counter';
import { baseFilesFor, compareWithBaseCommit, markNewFindings, resolveComparisonBase } from '../core/new-findings';
import { optionalCheckLines, resolveOptionalChecks } from '../core/optional-checks';
import { collectPackageInventory } from '../core/package-inventory';
import { repositoryManager } from '../core/repository';
import { loadLicensePolicy, LicensePolicyOptions } from '../core/license-policy';
import { loadReviewedSuppressions, ReviewedSuppressionOptions, reviewScanSuppressions, suppressionReportLines } from '../core/reviewed-suppressions';
import { resolveCustomRuleMode } from '../core/rule-engine';
import { describeBaseline, ScanBaseline } from '../core/scan-baseline';
import {
  evaluateScanPolicy,
  findingsAtOrAbove,
  ScanEngineOptions,
  ScanOutputFormat,
  ScanPolicy,
  ScanPolicyResult,
  ScanEngineResult,
  scanEngine,
  writeScanResult,
} from '../core/scan-engine';
import { projectLicenseNotice, resolveProjectLicense } from '../core/project-license';
import { STAGED_SCOPE, StagedExclusion } from '../core/staged-secrets';
import { createTelemetryRecorder } from '../core/telemetry';
import { FixSuggestionsGenerator, SecurityIssue } from '../features/fix-suggestions';
import {
  ProviderConfigurationError,
  ProviderFactory,
} from '../providers/factory';
import { displaySimpleBanner } from '../utils/ascii-art';
import { GuardScanError, handleCommandError } from '../utils/error-handler';
import { environmentDisablesCache, resolveExecutionPolicy } from '../utils/execution-policy';
import { Finding, reporter, ReviewResult } from '../utils/reporter';
import { SECURITY_CONSTANTS } from '../constants/security-constants';

interface SecurityOptions extends ReviewedSuppressionOptions, LicensePolicyOptions {
  files?: string[];
  licenses?: boolean;
  cve?: boolean;
  allowPartial?: boolean;
  concurrency?: string;
  scope?: string;
  aiFix?: boolean;
  interactive?: boolean;
  debug?: boolean;
  cloud?: boolean;
  cache?: boolean;
  offline?: boolean;
  format?: 'markdown' | 'html' | ScanOutputFormat;
  output?: string;
  failOn?: 'critical' | 'high' | 'medium' | 'low' | 'info';
  maxFindings?: string;
  rules?: boolean;
  requireRules?: boolean;
  api?: boolean;
  compliance?: boolean;
  newSince?: string;
  fullTestSeverity?: boolean;
}

export async function securityCommand(options: SecurityOptions): Promise<void> {
  const startedAt = Date.now();
  displaySimpleBanner('security');

  try {
    assertStagedOptions(options);
    const config = configManager.loadOrInit();
    warnDeprecatedNoCloud(options.cloud);
    const repoInfo = repositoryManager.getRepoInfo();
    const reviewedPolicy = loadReviewedSuppressions(repoInfo.path, options);
    const licensePolicy = loadLicensePolicy(repoInfo.path, options);
    const includeVulnerabilities = options.cve === true && config.vulnerabilities?.enabled !== false;
    const executionPolicy = resolveExecutionPolicy({
      configOffline: config.offlineMode,
      offline: options.offline,
      cloud: options.cloud,
      cve: includeVulnerabilities,
      allowPartial: options.allowPartial,
    });
    const { offline, allowPartial } = executionPolicy;
    const concurrency = parseConcurrency(options.concurrency);
    const vulnerabilityScope = parseScope(options.scope || config.vulnerabilities?.scope);
    const useCache = options.cache !== false &&
      !environmentDisablesCache() &&
      config.cache?.enabled !== false;
    const inventory = includeVulnerabilities || options.licenses
      ? collectPackageInventory(repoInfo.path)
      : undefined;
    // Staged mode reads only the Git index, so working-tree line counts do not apply.
    const locResult = options.staged ? emptyLocResult() : await locCounter.count(options.files);
    // Only license scans need it, and staged mode must not read working-tree manifests.
    const projectLicense = options.licenses ? resolveProjectLicense(repoInfo.path, config.projectLicense) : undefined;
    const licenseNotice = projectLicense ? projectLicenseNotice(projectLicense) : undefined;
    if (licenseNotice) {console.warn(chalk.yellow(licenseNotice));}
    const licenseReport = projectLicense
      ? licenseScanner.scan(repoInfo.path, projectLicense.projectType, { offline, inventory, projectLicense: projectLicense.license })
      : undefined;

    console.log(chalk.gray(`Repository: ${repoInfo.name}\n`));
    const comparisonBase = options.newSince === undefined ? undefined : resolveComparisonBase(repoInfo.path, options.newSince);
    const scanOptions: ScanEngineOptions = {
      repoPath: repoInfo.path,
      files: locResult.fileBreakdown,
      fileSelection: options.files ? 'explicit' : 'discovered',
      skippedFiles: locResult.skippedFiles,
      staged: options.staged === true,
      customRules: options.staged ? undefined : resolveCustomRuleMode(options, config.customRules),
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
      licenseReport,
      projectLicense: config.projectLicense,
      ...resolveOptionalChecks(options, config.optionalChecks),
      fullTestSeverity: options.fullTestSeverity === true,
    };
    const unreviewed = await scanEngine.runSecurityScan(scanOptions);
    const comparison = comparisonBase && await compareWithBaseCommit(repoInfo.path, comparisonBase, unreviewed, async (baseRoot, renames) => {
      // The --files patterns can be absolute or name a renamed file, so select the same files by their base names.
      const baseFiles = options.files
        ? {fileBreakdown: baseFilesFor(baseRoot, locResult.fileBreakdown, renames), skippedFiles: []}
        : await new LOCCounter(baseRoot).count();
      const baseInventory = inventory ? collectPackageInventory(baseRoot) : undefined;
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
      });
      return {result, inventory: baseInventory};
    });
    const scanResult = markNewFindings(reviewScanSuppressions(unreviewed, reviewedPolicy), comparison);

    let ai: Record<string, unknown> = {
      status: 'skipped',
      reason: options.aiFix ? 'no-findings' : 'not-requested',
    };
    if (options.aiFix && scanResult.findings.length > 0) {
      ai = await generateAIFixes(
        scanResult.findings,
        repoInfo.path,
        config,
        options.interactive === true,
        offline
      );
    }

    const policy: ScanPolicy = {
      failOn: options.failOn || (options.ci ? 'high' : undefined),
      maxFindings: parseMaxFindings(options.maxFindings),
      allowPartial,
      ...(comparison ? {newOnly: true} : {}),
    };
    const policyResult = evaluateScanPolicy(scanResult, policy);
    const outputFormat = resolveOutputFormat(options.format, options.ci);
    let reportPath: string;
    if (outputFormat === 'markdown' || outputFormat === 'html') {
      reportPath = await reporter.saveReport(
        securityReview(scanResult, policyResult, repoInfo, locResult, Date.now() - startedAt, comparison),
        outputFormat,
        options.output,
        'security',
        repoInfo.path
      );
    } else {
      reportPath = writeScanResult(
        scanResult,
        outputFormat,
        options.output || `guardscan-security.${outputFormat === 'sarif' ? 'sarif' : 'json'}`,
        repoInfo.path,
        {
          command: 'security',
          ci: options.ci,
          allowPartial,
          quality: { status: 'skipped', reason: 'not-part-of-security-command' },
          sbom: { status: 'skipped', reason: 'use-guardscan-sbom-or-scan' },
          ai,
          policy,
          policyResult,
          baseline: comparison,
        }
      );
    }

    console.log(chalk.green(`✓ Report saved: ${reportPath}`));
    displaySecuritySummary(scanResult, policyResult, policy, comparison);
    applyExitCode(policyResult.exitCode);

    await createTelemetryRecorder(config).record({
      action: 'security',
      loc: locResult.codeLines,
      durationMs: Date.now() - startedAt,
      model: 'sast',
    });
  } catch (error) {
    handleCommandError(error, 'Security scan', 2);
  }
}

export function securityReview(
  scanResult: ScanEngineResult,
  policy: ScanPolicyResult,
  repoInfo: ReturnType<typeof repositoryManager.getRepoInfo>,
  locStats: Awaited<ReturnType<typeof locCounter.count>>,
  durationMs: number,
  comparison?: ScanBaseline
): ReviewResult {
  const findings = scanResult.findings;
  const counts = countSeverities(findings);
  return {
    summary: [
      `Security scan found ${findings.length} issue(s).`,
      ...stagedScopeLines(scanResult),
      ...suppressionReportLines(scanResult.suppressions),
      ...(comparison ? [describeBaseline(comparison.summary)] : []),
      ...optionalCheckLines(scanResult),
      ...Object.entries(counts).map(([severity, count]) => `${severity}: ${count}`),
      `Coverage: ${scanResult.status}`,
      `Policy: ${policy.outcome}`,
    ].join('\n'),
    findings,
    recommendations: policy.reasons.length > 0
      ? policy.reasons.map(reason => `Resolve: ${reason}`)
      : ['Continue scanning on every pull request.'],
    metadata: {
      timestamp: new Date().toISOString(),
      repoInfo,
      locStats,
      provider: 'security-scanner',
      model: 'multi-scanner',
      durationMs,
      operationalFailure: policy.operationalFailure,
      scannerCoverage: {
        status: scanResult.status,
        scanners: scanResult.scannerResults.map(scanner => ({
          name: scanner.scanner,
          status: scanner.status,
          required: scanner.required,
          detail: scanner.error?.message || scanner.skipReason,
        })),
        errors: scanResult.errors.map(error => ({
          scanner: error.scanner,
          code: error.code,
          message: error.message,
        })),
      },
    },
  };
}

const MAX_LISTED_LOCATIONS = 10;

/** Repository text can hold control or bidi characters that would rewrite the terminal output. */
function printable(text: string): string {
  return text.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
    char === '\\' ? '\\\\' : `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

/** Where the findings that break the policy are, most severe first. Never prints descriptions, which can quote source. */
export function blockingFindingLines(findings: readonly Finding[], failOn: ScanPolicy['failOn'], newOnly?: boolean): string[] {
  if (!failOn) {return [];}
  const blocking = findingsAtOrAbove(findings, failOn, newOnly);
  const locations = new Map<string, {severity: Finding['severity']; location: string; categories: Set<string>}>();
  for (const severity of ['critical', 'high', 'medium', 'low', 'info'] as const) {
    for (const finding of blocking.filter(candidate => candidate.severity === severity)) {
      const location = printable(finding.line ? `${finding.file}:${finding.line}` : finding.file);
      const key = JSON.stringify([finding.file, finding.line || 0]);
      const listed = locations.get(key) ?? {severity, location, categories: new Set<string>()};
      listed.categories.add(printable(finding.category));
      locations.set(key, listed);
    }
  }
  const lines = [...locations.values()].slice(0, MAX_LISTED_LOCATIONS).map(({severity, location, categories}) =>
    `${severity.padEnd(8)}  ${location}  ${[...categories].join(', ')}`);
  const hidden = locations.size - lines.length;
  return hidden > 0 ? [...lines, `...and ${hidden} more location(s) in the report`] : lines;
}

function displaySecuritySummary(
  scanResult: ScanEngineResult, policyResult: ScanPolicyResult, policy: ScanPolicy, comparison?: ScanBaseline
): void {
  const findings = scanResult.findings;
  console.log(chalk.white.bold('\n🔒 Security Summary'));
  for (const line of [
    ...stagedScopeLines(scanResult), ...suppressionReportLines(scanResult.suppressions), ...optionalCheckLines(scanResult),
    ...(comparison ? [describeBaseline(comparison.summary)] : []),
  ]) {
    console.log(`  ${line}`);
  }
  const counts = countSeverities(findings);
  for (const [severity, count] of Object.entries(counts)) {
    if (count > 0) {
      console.log(`  ${severity}: ${count}`);
    }
  }
  if (findings.length === 0) {
    console.log(chalk.green('  No security findings'));
  }
  console.log(`  Coverage: ${scanResult.status}`);
  console.log(`  Policy: ${policyResult.outcome}`);
  for (const reason of policyResult.reasons) {
    console.log(chalk.red(`    - ${reason}`));
  }
  for (const line of blockingFindingLines(findings, policy.failOn, policy.newOnly)) {
    console.log(`      ${line}`);
  }
}

/** Scope and per-entry exclusions of a staged scan, so a clean result never overstates what was checked. */
function stagedScopeLines(scanResult: ScanEngineResult): string[] {
  const metadata = scanResult.scannerResults.find(scanner => scanner.metadata?.scope === STAGED_SCOPE)?.metadata;
  if (!metadata) {return [];}
  const excluded = Array.isArray(metadata.excluded) ? metadata.excluded as StagedExclusion[] : [];
  return [
    `Scope: ${STAGED_SCOPE}`,
    ...excluded.map(entry => `Not scanned (${entry.reason}): ${JSON.stringify(entry.path)}`),
  ];
}

function assertStagedOptions(options: SecurityOptions): void {
  if (!options.staged) {return;}
  const conflicts = ([
    ['--files', options.files !== undefined],
    ['--licenses', options.licenses === true],
    ['--cve', options.cve === true],
    ['--ai-fix', options.aiFix === true],
    ['--interactive', options.interactive === true],
    ['--rules', options.rules === true],
    ['--require-rules', options.requireRules === true],
    ['--api', options.api === true],
    ['--compliance', options.compliance === true],
    ['--new-since', options.newSince !== undefined],
  ] as const).filter(([, used]) => used).map(([flag]) => flag);
  if (conflicts.length > 0) {
    throw new GuardScanError(
      `--staged scans only the staged changes and cannot be combined with ${conflicts.join(', ')}.`,
      'STAGED_OPTION_CONFLICT'
    );
  }
}

function emptyLocResult(): Awaited<ReturnType<typeof locCounter.count>> {
  return {
    totalLines: 0, codeLines: 0, commentLines: 0, blankLines: 0, fileCount: 0, fileBreakdown: [], skippedFiles: [],
  };
}

function countSeverities(findings: Finding[]): Record<Finding['severity'], number> {
  const counts: Record<Finding['severity'], number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const finding of findings) {
    counts[finding.severity]++;
  }
  return counts;
}

async function generateAIFixes(
  findings: Finding[],
  repoRoot: string,
  config: Config,
  _interactive: boolean,
  offline: boolean
): Promise<Record<string, unknown>> {
  if (!ProviderFactory.isConfigured(config)) {
    console.log(chalk.yellow('\nAI fixes skipped: no usable provider or credential is configured.'));
    return { status: 'skipped', reason: 'provider-not-configured' };
  }

  try {
    // Enforce offline policy before reading source snippets or building context.
    const provider = ProviderFactory.createForCli(config, {
      task: 'code-review',
      offline,
    });
    const repoInfo = repositoryManager.getRepoInfo();
    const cache = new AICache(repoInfo.repoId, config.cache || { maxSizeMB: 100 });
    const indexer = new CodebaseIndexer(repoRoot, repoInfo.repoId);
    const generator = new FixSuggestionsGenerator(provider, indexer, cache, repoRoot);
    const issues: SecurityIssue[] = findings
      .filter(finding => finding.file && finding.line && !finding.file.startsWith('commit:'))
      .map(finding => ({
        severity: finding.severity === 'critical' ? 'high' :
          finding.severity === 'info' ? 'low' : finding.severity,
        category: finding.category,
        file: path.resolve(repoRoot, finding.file),
        line: finding.line!,
        codeSnippet: extractCodeSnippet(path.resolve(repoRoot, finding.file), finding.line!),
        description: finding.description,
      }));
    if (issues.length === 0) {
      return { status: 'skipped', reason: 'no-source-located-findings' };
    }

    console.log(chalk.blue(`\nGenerating AI fixes for ${issues.length} issue(s)...`));
    const fixes = await generator.generateFixes(issues, 5);
    const fixesDir = path.join(repoRoot, '.guardscan', 'fixes');
    fs.mkdirSync(fixesDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outputPath = path.join(fixesDir, `fixes-${timestamp}.json`);
    const data = Array.from(fixes.entries()).map(([key, fix]) => ({
      issue: issues.find(issue => `${issue.file}:${issue.line}` === key),
      fix,
    }));
    fs.writeFileSync(outputPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
    console.log(chalk.green(`Generated ${fixes.size} AI fix suggestion(s): ${outputPath}`));
    return { status: 'succeeded', count: fixes.size, output: path.relative(repoRoot, outputPath) };
  } catch (error) {
    if (error instanceof ProviderConfigurationError) {
      console.log(chalk.yellow(`\nAI fixes skipped: ${error.message}`));
      return { status: 'skipped', reason: error.code };
    }
    console.log(chalk.yellow('\nAI fixes failed; static security results are still available.'));
    return { status: 'failed', reason: 'AI_FIX_GENERATION_FAILED' };
  }
}

function extractCodeSnippet(
  filePath: string,
  line: number,
  context: number = SECURITY_CONSTANTS.CODE_SNIPPET_CONTEXT_LINES
): string {
  try {
    const lines = fs.readFileSync(filePath, 'utf-8').split('\n');
    return lines.slice(Math.max(0, line - context - 1), Math.min(lines.length, line + context)).join('\n');
  } catch {
    return '';
  }
}

function warnDeprecatedNoCloud(cloud?: boolean): void {
  if (cloud === false || process.argv.slice(2).includes('--no-cloud')) {
    console.warn('Warning: --no-cloud is deprecated; use --offline instead.');
  }
}

function resolveOutputFormat(format: SecurityOptions['format'], ci?: boolean): 'markdown' | 'html' | ScanOutputFormat {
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
