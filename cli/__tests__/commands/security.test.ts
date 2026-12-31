import {blockingFindingLines, securityReview} from '../../src/commands/security';
import {securityCommand} from '../../src/commands/security';
import {configManager} from '../../src/core/config';
import {locCounter} from '../../src/core/loc-counter';
import {scanEngine} from '../../src/core/scan-engine';
import {repositoryManager} from '../../src/core/repository';
import type {ScanEngineResult, ScanPolicyResult} from '../../src/core/scan-engine';
import {Reporter} from '../../src/utils/reporter';

describe('security Markdown coverage', () => {
  it('records retained scanner failures even when partial-mode policy passes', () => {
    const scanResult: ScanEngineResult = {
      runId: 'fixture',
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:01.000Z',
      status: 'partial',
      findings: [],
      scannerResults: [{
        scanner: 'secrets', required: true, status: 'failed', findings: [], rawCount: 0,
        findingCount: 0, deduplicatedCount: 0, durationMs: 1,
        error: {code: 'SECRET_SCAN_PARTIAL', message: 'one input was unreadable', retryable: true},
      }],
      errors: [{
        scanner: 'secrets', code: 'SECRET_SCAN_PARTIAL', message: 'one input was unreadable', retryable: true,
      }],
      durationMs: 1_000,
      offline: true,
      repository: '/fixture',
    };
    const policy: ScanPolicyResult = {
      failed: false,
      operationalFailure: false,
      outcome: 'passed',
      exitCode: 0,
      reasons: [],
    };
    const review = securityReview(
      scanResult,
      policy,
      {repoId: 'fixture', name: 'fixture', path: '/fixture', isGit: false},
      {
        totalLines: 0, codeLines: 0, commentLines: 0, blankLines: 0,
        fileCount: 0, fileBreakdown: [], skippedFiles: [],
      },
      1_000
    );

    const markdown = new Reporter().generateMarkdown(review);

    expect(markdown).toContain('**Scanner coverage:** partial');
    expect(markdown).toContain('**secrets:** failed (required) - one input was unreadable');
    expect(markdown).toContain('**secrets error (SECRET_SCAN_PARTIAL):** one input was unreadable');
    expect(markdown).toContain('Policy: passed');
  });
});

describe('security command file selection', () => {
  afterEach(() => jest.restoreAllMocks());

  it('marks user-provided files as an explicit secret-scan scope', async () => {
    const config = jest.spyOn(configManager, 'loadOrInit').mockReturnValue({
      provider: 'none', telemetryEnabled: false, offlineMode: true,
      createdAt: '2026-01-01T00:00:00.000Z', lastUsed: '2026-01-01T00:00:00.000Z',
    } as any);
    jest.spyOn(repositoryManager, 'getRepoInfo').mockReturnValue({
      repoId: 'fixture', name: 'fixture', path: '/fixture', isGit: false,
    } as any);
    jest.spyOn(locCounter, 'count').mockResolvedValue({
      totalLines: 1, codeLines: 1, commentLines: 0, blankLines: 0,
      fileCount: 1, fileBreakdown: [{path: '/fixture/src/selected.ts'}], skippedFiles: [],
    } as any);
    jest.spyOn(scanEngine, 'runSecurityScan').mockResolvedValue({
      runId: 'fixture', startedAt: '', completedAt: '', status: 'complete', findings: [],
      scannerResults: [], errors: [], durationMs: 0, offline: true, repository: '/fixture',
    });
    const saveReport = jest.spyOn(Reporter.prototype, 'saveReport').mockResolvedValue('/tmp/security.md');
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});

    await securityCommand({files: ['src/selected.ts']});

    expect(scanEngine.runSecurityScan).toHaveBeenCalledWith(expect.objectContaining({
      files: [{path: '/fixture/src/selected.ts'}],
      fileSelection: 'explicit',
    }));
    expect(saveReport).toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
    expect(config).toHaveBeenCalled();
  });
});

describe('blocking finding locations', () => {
  const finding = (overrides: object) => ({
    severity: 'high', category: 'Code Pattern: Eval', file: 'src/app.js', line: 3, description: 'quotes source text', ...overrides,
  }) as any;

  it('lists only findings that break the policy, most severe first, one line per location', () => {
    expect(blockingFindingLines([
      finding({}),
      finding({category: 'Secret Detection: npm Access Token', severity: 'critical', file: 'z.env', line: 9}),
      finding({category: 'Code Pattern: SQL'}),
      finding({severity: 'medium', file: 'medium.js'}),
      finding({file: 'suppressed.js', suppression: {entries: [0]}}),
      finding({file: 'Dockerfile', line: undefined}),
    ], 'high')).toEqual([
      'critical  z.env:9  Secret Detection: npm Access Token',
      'high      src/app.js:3  Code Pattern: Eval, Code Pattern: SQL',
      'high      Dockerfile  Code Pattern: Eval',
    ]);
  });

  it('prints nothing without a threshold and caps a long list', () => {
    const many = Array.from({length: 14}, (_, i) => finding({line: i + 1}));
    expect(blockingFindingLines(many, undefined)).toEqual([]);
    const lines = blockingFindingLines(many, 'high');
    expect(lines).toHaveLength(11);
    expect(lines[10]).toBe('...and 4 more location(s) in the report');
  });

  it('keeps files apart when one name spells out the escape of another', () => {
    const lines = blockingFindingLines([finding({file: 'a\nb.js'}), finding({file: 'a\\u{a}b.js'})], 'high');
    expect(new Set(lines).size).toBe(2);
  });

  it('does not merge a file named like a location with that location', () => {
    expect(blockingFindingLines([
      finding({file: 'Dockerfile.prod', line: 3}), finding({file: 'Dockerfile.prod:3', line: undefined}),
    ], 'high')).toHaveLength(2);
  });

  it('escapes control and bidi characters and never prints the description', () => {
    const [line] = blockingFindingLines([finding({file: 'a\u001b[2J\n\u009b\u202eb.js', description: 'SECRET'})], 'high');
    expect(line).toContain('a\\u{1b}[2J\\u{a}\\u{9b}\\u{202e}b.js:3');
    expect(line).not.toContain('SECRET');
  });
});
