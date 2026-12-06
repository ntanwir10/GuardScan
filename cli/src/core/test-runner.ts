// Detects and runs the project's test framework and collects pass, fail and coverage results.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isNetworkIsolationError, runProcess } from '../utils/process-runner';
import { EffectiveExecutionPolicy } from '../utils/execution-policy';

export interface TestResult {
  framework: string;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  duration: number;
  coverage?: CoverageResult;
  failures: TestFailure[];
  /** Operational failure that prevented assertion results from being produced. */
  executionError?: string;
}

export interface TestFailure {
  testName: string;
  error: string;
  file?: string;
  line?: number;
}

export interface CoverageResult {
  lines: number;
  branches: number;
  functions: number;
  statements: number;
}

interface JestAssertionReport {
  status: string;
  fullName?: string;
  title: string;
  failureMessages?: string[] | null;
}

interface JestSuiteReport {
  name: string;
  status: string;
  message?: string;
  assertionResults?: JestAssertionReport[];
}

interface JestJsonReport {
  success: boolean;
  startTime?: number;
  endTime?: number;
  testResults: JestSuiteReport[];
}

/** Validate the fields consumed from repository-produced Jest evidence. */
function parseJestJsonReport(contents: string): JestJsonReport {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  let report: unknown;
  try {report = JSON.parse(contents) as unknown;} catch {
    throw new Error('Invalid Jest JSON report: malformed JSON');
  }
  const suiteStatuses = new Set(['passed', 'failed', 'skipped', 'focused']);
  const assertionStatuses = new Set(['passed', 'failed', 'skipped', 'pending', 'todo', 'disabled', 'focused']);
  if (!isRecord(report) || typeof report.success !== 'boolean' || !Array.isArray(report.testResults)
      || !report.testResults.every(suite => isRecord(suite)
        && typeof suite.name === 'string'
        && typeof suite.status === 'string' && suiteStatuses.has(suite.status)
        && (suite.message === undefined || typeof suite.message === 'string')
        && Array.isArray(suite.assertionResults)
        && suite.assertionResults.every(assertion => isRecord(assertion)
          && typeof assertion.title === 'string'
          && (assertion.fullName === undefined || typeof assertion.fullName === 'string')
          && typeof assertion.status === 'string' && assertionStatuses.has(assertion.status)
          && (assertion.failureMessages === undefined || assertion.failureMessages === null || (Array.isArray(assertion.failureMessages)
            && assertion.failureMessages.every(message => typeof message === 'string')))))) {
    throw new Error('Invalid Jest JSON report: missing or malformed result evidence');
  }
  return report as unknown as JestJsonReport;
}

interface PytestJsonReport {
  duration?: number;
  summary?: {
    total?: number;
    passed?: number;
    failed?: number;
    skipped?: number;
  };
  collectors?: Array<{outcome?: string; longrepr?: string}>;
  tests?: Array<{
    outcome?: string;
    nodeid: string;
    call?: {longrepr?: string};
  }>;
}

interface GoTestEvent {
  Action?: string;
  Package?: string;
  Test?: string;
  Output?: string;
}

export function hasConfiguredJestRunner(repoPath: string): boolean {
  const packageJsonPath = path.join(repoPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {return false;}

  let packageJson: {
    scripts?: {test?: unknown};
    devDependencies?: Record<string, unknown>;
    dependencies?: Record<string, unknown>;
  };
  try {
    packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')) as typeof packageJson;
  } catch {
    return false;
  }

  const rawTestScript = packageJson.scripts?.test;
  const testScript = typeof rawTestScript === 'string' ? rawTestScript.trim() : '';
  if (!testScript || /no test specified/i.test(testScript)) {return false;}
  if (/\b(?:vitest|mocha)\b/i.test(testScript) && !/\bjest\b/i.test(testScript)) {return false;}
  if (/\bjest\b/i.test(testScript)) {return true;}

  const dependencies = {...packageJson.dependencies, ...packageJson.devDependencies};
  if (dependencies.jest) {return true;}
  if (/\breact-scripts\s+test\b/i.test(testScript) && dependencies['react-scripts']) {return true;}
  if (['jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.ts']
    .some(file => fs.existsSync(path.join(repoPath, file)))) {return true;}
  return false;
}

export class TestRunner {
  /**
   * Auto-detect and run tests for the project
   */
  async runTests(
    repoPath: string = process.cwd(),
    withCoverage: boolean = false,
    policy?: EffectiveExecutionPolicy
  ): Promise<TestResult[]> {
    if (policy && !policy.runProjectCode) {
      return [];
    }
    const results: TestResult[] = [];

    // Detect and run Jest (JavaScript/TypeScript)
    if (this.hasJest(repoPath)) {
      await this.appendResult(results, policy, 'Jest', () => this.runJest(repoPath, withCoverage, policy));
    }

    // Detect and run pytest (Python)
    if (this.hasPytest(repoPath)) {
      await this.appendResult(results, policy, 'pytest', () => this.runPytest(repoPath, withCoverage, policy));
    }

    // Detect and run go test (Go)
    if (this.hasGoTest(repoPath)) {
      await this.appendResult(results, policy, 'go test', () => this.runGoTest(repoPath, withCoverage, policy));
    }

    // Detect and run cargo test (Rust)
    if (this.hasCargoTest(repoPath)) {
      await this.appendResult(results, policy, 'cargo test', () => this.runCargoTest(repoPath, policy));
    }

    return results;
  }

  private async appendResult(
    results: TestResult[],
    policy: EffectiveExecutionPolicy | undefined,
    framework: string,
    run: () => Promise<TestResult | null>
  ): Promise<void> {
    try {
      const result = await run();
      if (result) {results.push(result);}
    } catch (error) {
      if (isNetworkIsolationError(error)) {throw error;}
      if (policy?.allowPartial) {
        results.push({
          framework,
          totalTests: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          duration: 0,
          failures: [],
          executionError: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      throw error;
    }
  }

  /**
   * Check if Jest is configured
   */
  private hasJest(repoPath: string): boolean {
    return hasConfiguredJestRunner(repoPath);
  }

  /**
   * Run Jest tests
   */
  private async runJest(
    repoPath: string,
    withCoverage: boolean,
    policy?: EffectiveExecutionPolicy
  ): Promise<TestResult | null> {
    const reportDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-jest-report-'));
    const reportPath = path.join(reportDirectory, 'results.json');
    try {
      const args = ['test', '--', '--json', '--outputFile', reportPath];
      if (withCoverage) {args.push('--coverage');}
      const processResult = runProcess('npm', args, {
        cwd: repoPath,
        maxBuffer: 10 * 1024 * 1024,
        timeoutMs: 10 * 60 * 1000,
        networkIsolation: policy?.isolateProjectNetwork === true,
      });
      if (processResult.timedOut) {throw new Error('Jest timed out');}
      if (!fs.existsSync(reportPath)) {
        throw new Error(`Jest exited ${processResult.status} without producing a JSON report`);
      }
      const result = parseJestJsonReport(fs.readFileSync(reportPath, 'utf8'));

      const failures: TestFailure[] = [];
      let totalTests = 0;
      let passed = 0;
      let failed = 0;
      let skipped = 0;

      for (const testFile of result.testResults || []) {
        const assertionResults = testFile.assertionResults || [];
        for (const testCase of assertionResults) {
          totalTests++;
          if (testCase.status === 'passed') {passed++;}
          else if (testCase.status === 'failed') {
            failed++;
            failures.push({
              testName: testCase.fullName || testCase.title,
              error: testCase.failureMessages?.join('\n') || 'Unknown error',
              file: testFile.name,
            });
          } else {skipped++;}
        }
        if (testFile.status === 'failed' && assertionResults.length === 0) {
          totalTests++;
          failed++;
          failures.push({
            testName: testFile.name || 'Jest test suite',
            error: testFile.message || 'Test suite failed to run',
            file: testFile.name,
          });
        }
      }

      if ((processResult.status !== 0 || result.success === false) && failed === 0) {
        const detail = `${processResult.stderr}\n${processResult.stdout}`.trim().replace(/\s+/g, ' ').slice(0, 300);
        throw new Error(
          `Jest exited ${processResult.status} despite reporting no failed assertions${detail ? `: ${detail}` : ''}`
        );
      }

      return {
        framework: 'Jest',
        totalTests,
        passed,
        failed,
        skipped,
        duration: result.startTime && result.endTime ? result.endTime - result.startTime : 0,
        coverage: this.parseJestCoverage(repoPath),
        failures,
      };
    } catch (error) {
      if (isNetworkIsolationError(error)) {throw error;}
      throw new Error(`Jest execution failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      fs.rmSync(reportDirectory, { recursive: true, force: true });
    }
  }

  /**
   * Parse Jest coverage from coverage-summary.json
   */
  private parseJestCoverage(repoPath: string): CoverageResult | undefined {
    const coveragePath = path.join(repoPath, 'coverage', 'coverage-summary.json');
    if (!fs.existsSync(coveragePath)) {return undefined;}

    try {
      const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf-8'));
      const total = coverage.total;

      return {
        lines: total.lines?.pct || 0,
        branches: total.branches?.pct || 0,
        functions: total.functions?.pct || 0,
        statements: total.statements?.pct || 0,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Check if pytest is available
   */
  private hasPytest(repoPath: string): boolean {
    if (fs.existsSync(path.join(repoPath, 'pytest.ini'))) {return true;}
    const setupConfig = path.join(repoPath, 'setup.cfg');
    if (fs.existsSync(setupConfig) && /^\s*\[tool:pytest\]\s*(?:#.*)?$/m.test(fs.readFileSync(setupConfig, 'utf8'))) {
      return true;
    }
    const pyproject = path.join(repoPath, 'pyproject.toml');
    if (fs.existsSync(pyproject) && this.pyprojectUsesPytest(fs.readFileSync(pyproject, 'utf8'))) {
      return true;
    }

    // Check for Python test file patterns
    const pythonTestPatterns = [
      /test_.*\.py$/,
      /.*_test\.py$/,
    ];

    return pythonTestPatterns.some(pattern =>
      this.findFiles(repoPath, pattern).length > 0
    );
  }

  private pyprojectUsesPytest(content: string): boolean {
    let section = '';
    let dependencyArray = false;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/\s+#.*$/, '').trim();
      if (!line || line.startsWith('#')) {continue;}
      const table = line.match(/^\[([^\]]+)\]$/);
      if (table) {
        section = table[1].replace(/['"\s]/g, '');
        dependencyArray = false;
        if (section === 'tool.pytest.ini_options') {return true;}
        continue;
      }
      if (/^tool\s*\.\s*pytest\s*\.\s*ini_options\s*\./.test(line)) {return true;}
      if (/^tool\.poetry(?:\.group\.[^.]+)?\.dependencies$/.test(section) && /^['"]?pytest['"]?\s*=/.test(line)) {
        return true;
      }
      const dependencySection = section === 'project.optional-dependencies' || section === 'dependency-groups';
      if ((section === 'project' && /^dependencies\s*=\s*\[/.test(line)) ||
          (dependencySection && /^[^=]+\s*=\s*\[/.test(line))) {
        dependencyArray = true;
      }
      if (dependencyArray && /['"]pytest(?:['"\s[<>=!~;])/.test(line)) {return true;}
      const unquotedLine = line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '');
      if (dependencyArray && unquotedLine.includes(']')) {dependencyArray = false;}
    }
    return false;
  }

  /**
   * Run pytest tests
   */
  private async runPytest(
    repoPath: string,
    withCoverage: boolean,
    policy?: EffectiveExecutionPolicy
  ): Promise<TestResult | null> {
    const reportDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-pytest-report-'));
    const reportPath = path.join(reportDirectory, 'results.json');
    try {
      const args = ['--json-report', `--json-report-file=${reportPath}`];
      if (withCoverage) {args.push('--cov', '--cov-report=json');}
      let processResult = runProcess('pytest', args, {
        cwd: repoPath,
        maxBuffer: 10 * 1024 * 1024,
        timeoutMs: 10 * 60 * 1000,
        networkIsolation: policy?.isolateProjectNetwork === true,
      });
      // pytest-json-report is optional. If pytest rejects only its report
      // options, retry the same suite with the standard human-readable output.
      if (
        processResult.status !== 0 &&
        /unrecognized arguments:[\s\S]*--json-report/i.test(
          `${processResult.stdout}\n${processResult.stderr}`
        )
      ) {
        processResult = runProcess('pytest', withCoverage ? ['--cov', '--cov-report=json'] : [], {
          cwd: repoPath,
          maxBuffer: 10 * 1024 * 1024,
          timeoutMs: 10 * 60 * 1000,
          networkIsolation: policy?.isolateProjectNetwork === true,
        });
      }
      if (processResult.timedOut) {throw new Error('pytest timed out');}
      if (processResult.status === 5) {return null;}
      const output = `${processResult.stdout}\n${processResult.stderr}`;

      // Parse pytest JSON report
      if (!fs.existsSync(reportPath)) {
        // Fallback: parse text output
        const parsed = this.parsePytestTextOutput(output);
        if (!parsed) {
          throw new Error(`pytest exited ${processResult.status} without a parseable report`);
        }
        if (processResult.status !== 0 && parsed.failed === 0) {
          throw new Error(
            `pytest exited ${processResult.status} before completing tests: ${output.trim()}`
          );
        }
        return parsed;
      }

      const report = JSON.parse(fs.readFileSync(reportPath, 'utf-8')) as PytestJsonReport;
      const reportedFailures = report.summary?.failed || 0;
      if (processResult.status !== 0 && reportedFailures === 0) {
        const collectionFailure = (report.collectors || []).find(
          (collector: {outcome?: string}) => collector.outcome === 'failed'
        );
        const detail = collectionFailure?.longrepr || output.trim() ||
          'no failed test assertions were reported';
        throw new Error(
          `pytest exited ${processResult.status} before completing tests: ${detail}`
        );
      }

      const failures: TestFailure[] = [];
      for (const test of report.tests || []) {
        if (test.outcome === 'failed') {
          failures.push({
            testName: test.nodeid,
            error: test.call?.longrepr || 'Unknown error',
          });
        }
      }

      return {
        framework: 'pytest',
        totalTests: report.summary?.total || 0,
        passed: report.summary?.passed || 0,
        failed: report.summary?.failed || 0,
        skipped: report.summary?.skipped || 0,
        duration: report.duration || 0,
        coverage: this.parsePytestCoverage(repoPath),
        failures,
      };
    } catch (error) {
      if (isNetworkIsolationError(error)) {throw error;}
      throw new Error(`pytest execution failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      fs.rmSync(reportDirectory, { recursive: true, force: true });
    }
  }

  /**
   * Parse pytest text output (fallback)
   */
  private parsePytestTextOutput(output: string): TestResult | null {
    const passedMatch = output.match(/(\d+) passed/);
    const failedMatch = output.match(/(\d+) failed/);
    const skippedMatch = output.match(/(\d+) skipped/);

    if (!passedMatch && !failedMatch) {return null;}

    const passed = passedMatch ? parseInt(passedMatch[1]) : 0;
    const failed = failedMatch ? parseInt(failedMatch[1]) : 0;
    const skipped = skippedMatch ? parseInt(skippedMatch[1]) : 0;

    return {
      framework: 'pytest',
      totalTests: passed + failed + skipped,
      passed,
      failed,
      skipped,
      duration: 0,
      failures: [],
    };
  }

  /**
   * Parse pytest coverage from coverage.json
   */
  private parsePytestCoverage(repoPath: string): CoverageResult | undefined {
    const coveragePath = path.join(repoPath, 'coverage.json');
    if (!fs.existsSync(coveragePath)) {return undefined;}

    try {
      const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf-8'));
      const totals = coverage.totals;

      return {
        lines: totals.percent_covered || 0,
        branches: 0, // pytest-cov doesn't separate branches
        functions: 0,
        statements: totals.percent_covered || 0,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Check if go test is available
   */
  private hasGoTest(repoPath: string): boolean {
    return fs.existsSync(path.join(repoPath, 'go.mod'));
  }

  /**
   * Run go test
   */
  private async runGoTest(
    repoPath: string,
    withCoverage: boolean,
    policy?: EffectiveExecutionPolicy
  ): Promise<TestResult | null> {
    try {
      const args = ['test', '-json'];
      if (withCoverage) {args.push('-coverprofile=coverage.out');}
      args.push('./...');
      const processResult = runProcess('go', args, {
        cwd: repoPath,
        maxBuffer: 10 * 1024 * 1024,
        timeoutMs: 10 * 60 * 1000,
        networkIsolation: policy?.isolateProjectNetwork === true,
      });
      if (processResult.timedOut) {throw new Error('go test timed out');}
      const output = `${processResult.stdout}\n${processResult.stderr}`;

      let totalTests = 0;
      let passed = 0;
      let failed = 0;
      let skipped = 0;
      const failures: TestFailure[] = [];
      const packageOutput = new Map<string, string[]>();
      const packagesWithFailedTests = new Set<string>();

      // Parse line-delimited JSON
      const lines = output.split('\n').filter(l => l.trim());
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as GoTestEvent;
          if (event.Package && event.Output) {
            const messages = packageOutput.get(event.Package) || [];
            messages.push(event.Output);
            packageOutput.set(event.Package, messages);
          }
          if (event.Test && event.Action) {
            if (event.Action === 'pass') {
              totalTests++;
              passed++;
            } else if (event.Action === 'fail') {
              totalTests++;
              failed++;
              if (event.Package) {packagesWithFailedTests.add(event.Package);}
              failures.push({
                testName: event.Test,
                error: event.Output || 'Test failed',
              });
            } else if (event.Action === 'skip') {
              totalTests++;
              skipped++;
            }
          } else if (event.Action === 'fail' && event.Package &&
                     !packagesWithFailedTests.has(event.Package)) {
            totalTests++;
            failed++;
            failures.push({
              testName: event.Package,
              error: packageOutput.get(event.Package)?.join('').trim() || 'Go package failed',
            });
          }
        } catch {
          // Skip invalid JSON lines
        }
      }

      if (processResult.status !== 0 && failed === 0) {
        const diagnostic = [...packageOutput.values()].flat().join('').trim() ||
          processResult.stderr.trim() || processResult.stdout.trim() || 'no diagnostics were reported';
        throw new Error(
          `go test exited ${processResult.status} without reporting a test or package failure: ${diagnostic}`
        );
      }

      return {
        framework: 'go test',
        totalTests,
        passed,
        failed,
        skipped,
        duration: 0,
        coverage: this.parseGoCoverage(repoPath, policy),
        failures,
      };
    } catch (error) {
      if (isNetworkIsolationError(error)) {throw error;}
      throw new Error(`go test execution failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Parse go test coverage
   */
  private parseGoCoverage(
    repoPath: string,
    policy?: EffectiveExecutionPolicy
  ): CoverageResult | undefined {
    const coveragePath = path.join(repoPath, 'coverage.out');
    if (!fs.existsSync(coveragePath)) {return undefined;}

    try {
      const processResult = runProcess('go', ['tool', 'cover', '-func=coverage.out'], {
        cwd: repoPath,
        networkIsolation: policy?.isolateProjectNetwork === true,
      });
      if (processResult.status !== 0) {return undefined;}
      const output = processResult.stdout;

      const totalMatch = output.match(/total:.*\s(\d+\.\d+)%/);
      const coverage = totalMatch ? parseFloat(totalMatch[1]) : 0;

      return {
        lines: coverage,
        branches: 0,
        functions: 0,
        statements: coverage,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Check if cargo test is available
   */
  private hasCargoTest(repoPath: string): boolean {
    return fs.existsSync(path.join(repoPath, 'Cargo.toml'));
  }

  /**
   * Run cargo test
   */
  private async runCargoTest(
    repoPath: string,
    policy?: EffectiveExecutionPolicy
  ): Promise<TestResult | null> {
    try {
      const processResult = runProcess('cargo', ['test'], {
        cwd: repoPath,
        maxBuffer: 10 * 1024 * 1024,
        timeoutMs: 10 * 60 * 1000,
        networkIsolation: policy?.isolateProjectNetwork === true,
      });
      if (processResult.timedOut) {throw new Error('cargo test timed out');}
      const output = `${processResult.stdout}\n${processResult.stderr}`;

      const summaries = [...output.matchAll(
        /test result:\s+[^.]+\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored;/g
      )];
      if (summaries.length === 0) {
        throw new Error(`cargo test exited ${processResult.status} without a parseable report`);
      }
      const passed = summaries.reduce((total, match) => total + Number.parseInt(match[1], 10), 0);
      const failed = summaries.reduce((total, match) => total + Number.parseInt(match[2], 10), 0);
      const skipped = summaries.reduce((total, match) => total + Number.parseInt(match[3], 10), 0);
      if (processResult.status !== 0 && failed === 0) {
        throw new Error(`cargo test exited ${processResult.status} without reporting a test failure`);
      }

      return {
        framework: 'cargo test',
        totalTests: passed + failed + skipped,
        passed,
        failed,
        skipped,
        duration: 0,
        failures: [],
      };
    } catch (error) {
      if (isNetworkIsolationError(error)) {throw error;}
      throw new Error(`cargo test execution failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Find files matching pattern
   */
  private findFiles(dir: string, pattern: RegExp, maxDepth: number = 5): string[] {
    const files: string[] = [];

    const search = (currentDir: string, depth: number) => {
      if (depth > maxDepth) {return;}

      try {
        const items = fs.readdirSync(currentDir);
        for (const item of items) {
          // Skip common directories that don't contain tests
          if (item === 'node_modules' || item === '.git' || item === 'dist' ||
              item === 'build' || item === '.next' || item === 'coverage') {
            continue;
          }

          const fullPath = path.join(currentDir, item);
          const stat = fs.statSync(fullPath);

          if (stat.isDirectory()) {
            search(fullPath, depth + 1);
          } else if (pattern.test(item)) {
            files.push(fullPath);
          }
        }
      } catch {
        // Skip directories we can't read
      }
    };

    search(dir, 0);
    return files;
  }
}

export const testRunner = new TestRunner();
