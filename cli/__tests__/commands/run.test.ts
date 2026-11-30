import { Config } from '../../src/core/config';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runStaticAnalysis, vulnerabilityScanRequestedForRun, vulnerabilitySettingsForRun } from '../../src/commands/run';

describe('guardscan run vulnerability settings', () => {
  const originalNoCache = process.env.GUARDSCAN_NO_CACHE;

  beforeEach(() => {
    delete process.env.GUARDSCAN_NO_CACHE;
  });

  afterAll(() => {
    if (originalNoCache === undefined) {
      delete process.env.GUARDSCAN_NO_CACHE;
    } else {
      process.env.GUARDSCAN_NO_CACHE = originalNoCache;
    }
  });

  it('maps configured source, freshness, scope, KEV, and cache policy', () => {
    const config: Config = {
      provider: 'none',
      telemetryEnabled: false,
      offlineMode: true,
      createdAt: new Date().toISOString(),
      lastUsed: new Date().toISOString(),
      cache: {
        enabled: true,
        semanticThreshold: 0.8,
        maxSizeMB: 100,
        ttlSeconds: 3600,
      },
      vulnerabilities: {
        enabled: true,
        source: 'osv',
        endpoint: 'https://osv.example.test',
        scope: 'runtime',
        snapshotMaxAgeDays: 3,
        enrichKnownExploited: false,
      },
    };

    expect(vulnerabilitySettingsForRun(config)).toEqual({
      cache: true,
      vulnerabilityScope: 'runtime',
      vulnerabilityEndpoint: 'https://osv.example.test',
      vulnerabilitySnapshotMaxAgeDays: 3,
      vulnerabilityEnrichKnownExploited: false,
    });
  });

  it('honors the command-scoped cache opt-out', () => {
    process.env.GUARDSCAN_NO_CACHE = 'true';

    expect(vulnerabilitySettingsForRun({
      cache: {
        enabled: true,
        semanticThreshold: 0.8,
        maxSizeMB: 100,
        ttlSeconds: 3600,
      },
    }).cache).toBe(false);
  });

  it('does not enable vulnerability scanning from --cve when config disables it', () => {
    expect(vulnerabilityScanRequestedForRun({ vulnerabilities: { enabled: false } }, true)).toBe(false);
    expect(vulnerabilityScanRequestedForRun({ vulnerabilities: { enabled: true } }, true)).toBe(true);
    expect(vulnerabilityScanRequestedForRun({ vulnerabilities: { enabled: false } }, false)).toBe(false);
  });
});

describe('guardscan run --allow-partial', () => {
  const policy = (allowPartial: boolean) => ({
    offline: true, runProjectCode: false, isolateProjectNetwork: false, includeCve: false, allowPartial,
  });
  const loc = { totalLines: 0, codeLines: 0, commentLines: 0, blankLines: 0, fileCount: 0, fileBreakdown: [], skippedFiles: [] };

  it('accepts a lockfile-less npm repo only with --allow-partial', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'run-partial-'));
    try {
      fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({name: 'x', version: '1.0.0', license: 'MIT', dependencies: {dep: '1.0.0'}}));
      const info = { path: repo, name: 'x', repoId: 'x', isGit: false };
      const strict = await runStaticAnalysis(info, loc, undefined, policy(false));
      const allowed = await runStaticAnalysis(info, loc, undefined, policy(true));
      expect(strict.metadata.operationalFailure).toBe(true);
      expect(allowed.metadata.operationalFailure).toBe(false);
      expect(allowed.metadata.scannerCoverage?.status).toBe('partial');
    } finally {
      fs.rmSync(repo, {recursive: true, force: true});
    }
  }, 60_000);
});
