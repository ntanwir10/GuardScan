// Checks which files count as tests or examples, and which findings in them are lowered.
import {ScanEngine} from '../../src/core/scan-engine';
import {isTestOrExamplePath} from '../../src/core/test-paths';
import type {Finding} from '../../src/utils/reporter';

it.each([
  'cli/__tests__/core/a.test.ts', 'src/a.spec.js', 'test/a.rb', 'tests/fixtures/app.py', 'examples/demo.js', 'pkg/samples/x.go',
  'pkg/server_test.go', 'app/test_views.py', 'conftest.py', 'spec/model_spec.rb', 'e2e/login.ts',
])('treats %s as a test or example file', file => expect(isTestOrExamplePath(file)).toBe(true));

it.each([
  'src/index.ts', 'src/contest.py', 'src/latest/index.js', 'src/testing.ts', 'docs/inspector.js', 'src/attestation/a.ts', 'commit:0123abcd',
  'test.js', 'src/example.ts',
])('treats %s as ordinary source', file => expect(isTestOrExamplePath(file)).toBe(false));

describe('severity in test files', () => {
  const scan = async (scanner: string, finding: Partial<Finding> & {ruleId?: string}, fullTestSeverity?: boolean) => (await new ScanEngine().runSecurityScan({
    files: [], fullTestSeverity, scannerTasks: [{scanner, run: async () => [{
      severity: 'critical', category: 'Example', file: 'tests/a.ts', line: 1, description: 'x', ...finding,
    }]}],
  })).findings[0];

  it('lowers a heuristic finding and keeps its original severity', async () => {
    await expect(scan('owasp', {})).resolves.toMatchObject({
      severity: 'low', metadata: {originalSeverity: 'critical', severityReason: 'test-or-example-file'},
    });
  });

  it('keeps severity in ordinary source, for info, and when asked to', async () => {
    await expect(scan('owasp', {file: 'src/a.ts'})).resolves.toMatchObject({severity: 'critical'});
    await expect(scan('owasp', {severity: 'info'})).resolves.toMatchObject({severity: 'info'});
    await expect(scan('owasp', {}, true)).resolves.toMatchObject({severity: 'critical'});
  });

  it('keeps recognised credentials, malware and custom rules at full severity', async () => {
    await expect(scan('secrets', {ruleId: 'guardscan.secret.aws-access-key'})).resolves.toMatchObject({severity: 'critical'});
    await expect(scan('secrets', {ruleId: 'guardscan.secret.high-entropy-string'})).resolves.toMatchObject({severity: 'low'});
    await expect(scan('hygiene', {})).resolves.toMatchObject({severity: 'critical'});
    await expect(scan('custom-rules', {})).resolves.toMatchObject({severity: 'critical'});
  });
});
