import * as fs from 'fs';
import * as path from 'path';
import yaml from 'js-yaml';

describe('required GitHub release gate', () => {
  it('always requires all catalog quality jobs and does not publish artifacts', () => {
    const workflow = yaml.load(fs.readFileSync(
      path.resolve(__dirname, '../../../.github/workflows/ci.yml'),
      'utf8'
    )) as {
      on?: {pull_request?: {branches?: string[]}};
      jobs?: Record<string, {name?: string; if?: string; needs?: string[]; steps?: Array<{run?: string}>}>;
    };
    const gate = workflow.jobs?.['release-gate'];
    const pullRequestBranches = workflow.on?.pull_request?.branches || [];
    const matchesPullRequestBase = (branch: string) => pullRequestBranches.some(pattern => (
      pattern.endsWith('/**')
        ? branch.startsWith(pattern.slice(0, -2))
        : pattern === branch
    ));

    expect(gate).toMatchObject({
      name: 'Release gate',
      if: 'always()',
      needs: [
        'source-contract',
        'lint',
        'test',
        'npm-artifact',
        'installed-package',
        'package-manager',
        'standalone',
        'integration',
      ],
    });
    // Every upstream job is checked by name; a full run needs all eight to succeed.
    expect(gate?.steps?.[0]?.run).toContain('test "$ALWAYS" = "success success success success success"');
    expect(gate?.steps?.[0]?.run).toContain('expected="success success success"');
    expect(gate?.steps?.[0]?.run).toContain('test "$ALWAYS" = "success success success success success" && test "$FULL_ONLY" = "$expected"');
    expect(workflow.jobs?.['publish-npm']).toBeUndefined();
    expect(workflow.jobs?.['create-release']).toBeUndefined();

    for (const base of [
      'main',
      'develop',
      'release/1.1.0',
      'review/1.1.0-core',
      'review/1.1.0-catalog',
      'review/1.1.0-distribution',
    ]) {
      expect(matchesPullRequestBase(base)).toBe(true);
    }
    for (const unrelated of ['feature/user-auth', 'releasecandidate/1.1.0', 'reviewish/1.1.0']) {
      expect(matchesPullRequestBase(unrelated)).toBe(false);
    }
  });

  it('runs the full gate on pushes and the release pull request, and a light set on other pull requests', () => {
    const workflow = yaml.load(fs.readFileSync(
      path.resolve(__dirname, '../../../.github/workflows/ci.yml'),
      'utf8'
    )) as {
      env?: Record<string, string>;
      jobs?: Record<string, {'timeout-minutes'?: number; if?: string; strategy?: {matrix?: {exclude?: Array<{os?: string; node?: string}>}}; steps?: Array<{run?: string}>}>;
    };
    const full = "github.event_name != 'pull_request' || github.head_ref == 'release-please--branches--main' || startsWith(github.head_ref, 'release/')";
    expect(workflow.env?.FULL_CI).toBe(`\${{ ${full} }}`);
    for (const job of ['installed-package', 'package-manager', 'standalone']) {
      expect(workflow.jobs?.[job]?.if).toBe(full);
    }
    for (const job of ['source-contract', 'lint', 'test', 'npm-artifact', 'integration']) {
      expect(workflow.jobs?.[job]?.if).toBeUndefined();
    }
    expect(workflow.jobs?.test?.strategy?.matrix?.exclude).toEqual([
      {node: "${{ (github.event_name == 'pull_request' && github.head_ref != 'release-please--branches--main' && !startsWith(github.head_ref, 'release/')) && '26.5.0' || 'none' }}"},
      {os: "${{ (github.event_name == 'pull_request' && github.head_ref != 'release-please--branches--main' && !startsWith(github.head_ref, 'release/')) && 'windows-2025' || 'none' }}", node: '24.18.0'},
    ]);
    // A missing timeout defaults to 6 hours, so every job must set a bounded one.
    for (const [id, job] of Object.entries(workflow.jobs || {})) {
      const minutes = job['timeout-minutes'];
      expect(typeof minutes === 'number' && minutes > 0 && minutes <= 30).toBe(true);
      if (id === 'release-gate') expect(minutes).toBeLessThanOrEqual(5);
    }
    const step = (workflow.jobs?.['release-gate']?.steps?.[0] || {}) as {run?: string; env?: Record<string, string>};
    // Results by name (needs.*.result order is not guaranteed); only the three full-run groups may be skipped.
    expect(step.env?.ALWAYS?.replace(/\s+/g, ' ').trim()).toBe(
      '${{ needs.source-contract.result }} ${{ needs.lint.result }} ${{ needs.test.result }} ${{ needs.npm-artifact.result }} ${{ needs.integration.result }}'
    );
    expect(step.env?.FULL_ONLY?.trim()).toBe(
      '${{ needs.installed-package.result }} ${{ needs.package-manager.result }} ${{ needs.standalone.result }}'
    );
    expect(step.run).toContain('if [ "$FULL_CI" = true ]; then expected="success success success"; else expected="skipped skipped skipped"; fi');
  });

  it('runs every Node CLI workflow job on the package-supported runtime', () => {
    const workflowText = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/ci.yml'), 'utf8');
    const workflow = yaml.load(workflowText) as {
      env?: {RELEASE_NODE_VERSION?: string};
      jobs?: Record<string, {strategy?: {matrix?: {node?: string[]}}}>;
    };

    expect(workflowText.match(/node-version:\s*["']?(?:18|20)["']?/g)).toBeNull();
    expect(workflow.env?.RELEASE_NODE_VERSION).toMatch(/^22\.\d+\.\d+$/);
    const matrixNodes = workflow.jobs?.['test']?.strategy?.matrix?.node || [];
    expect(matrixNodes).toContain(workflow.env?.RELEASE_NODE_VERSION);
    expect(matrixNodes).toEqual(['22.23.1', '24.18.0', '26.5.0']);
    expect(matrixNodes.every(version => Number.parseInt(version.split('.')[0], 10) >= 22)).toBe(true);
  });

  it('propagates npm audit failures through the required source contract job', () => {
    const workflow = yaml.load(fs.readFileSync(
      path.resolve(__dirname, '../../../.github/workflows/ci.yml'),
      'utf8'
    )) as {jobs?: Record<string, {
      'continue-on-error'?: boolean;
      steps?: Array<{name?: string; run?: string; 'continue-on-error'?: boolean}>;
    }>};
    const sourceContract = workflow.jobs?.['source-contract'];
    const audit = sourceContract?.steps?.find(step => step.name === 'Audit locked dependency graph');

    expect(audit?.run).toBe('npm audit --audit-level=moderate');
    expect(audit?.['continue-on-error']).not.toBe(true);
    expect(sourceContract?.['continue-on-error']).not.toBe(true);
  });
});
