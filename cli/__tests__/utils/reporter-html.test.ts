import { Reporter, ReviewResult } from '../../src/utils/reporter';

jest.mock('../../src/utils/chart-generator', () => ({
  chartGenerator: {
    generateSeverityChart: jest.fn(async () => Buffer.from([0x89, 0x50])),
    generateCategoryChart: jest.fn(async () => Buffer.from([0x89, 0x51])),
  },
}));

// Built at runtime so the fixture is not a literal credential.
const fakeKey = ['AK', 'IA', 'ZQ7M', '4X86', 'KTP2', 'VJ9N'].join('');

function result(overrides: Partial<ReviewResult['findings'][number]>): ReviewResult {
  return {
    summary: 'Summary <b>bold</b>',
    findings: [{severity: 'high', category: 'Security', file: 'a.js', line: 1, description: 'd', ...overrides}],
    recommendations: ['<script>alert(3)</script>'],
    metadata: {
      timestamp: new Date().toISOString(),
      repoInfo: {repoId: 'r', name: '<img src=x onerror=alert(2)>', path: '/x', branch: 'main'},
      locStats: {totalLines: 1, codeLines: 1, commentLines: 0, blankLines: 0, fileCount: 1, languages: {}},
      provider: 'static-analysis',
      model: 'none',
      durationMs: 1,
    } as never,
  };
}

describe('Reporter.generateHTML', () => {
  const reporter = new Reporter();

  it('escapes hostile repository text everywhere', async () => {
    const html = await reporter.generateHTML(result({
      file: `dir/"><img src=x onerror=alert(1)>/it's.js`,
      description: '<script>alert(1)</script> "><img onerror=alert(1)> [x](javascript:alert(1)) ![i](http://evil.example/a.png)',
      suggestion: '<iframe src="http://evil.example"></iframe>',
    }));
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/href\s*=/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('is offline: restrictive CSP and no remote resource references', async () => {
    const html = await reporter.generateHTML(result({description: 'plain'}));
    expect(html).toContain(`http-equiv="Content-Security-Policy"`);
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/(src|href)\s*=\s*["']?(https?:)?\/\//i);
    expect(html).not.toMatch(/@import|url\(\s*["']?https?:/i);
    const images = [...html.matchAll(/<img[^>]*src="([^"]*)"/g)].map(m => m[1]);
    expect(images.length).toBeGreaterThan(0);
    for (const src of images) {expect(src.startsWith('data:image/png;base64,')).toBe(true);}
  });

  it('keeps already-redacted finding text redacted', async () => {
    const html = await reporter.generateHTML(result({description: 'Potential secret detected [REDACTED]'}));
    expect(html).not.toContain(fakeKey);
    expect(html).toContain('[REDACTED]');
  });
});

describe('Reporter.generateHTML raw-block probe', () => {
  it('does not let a backtick in a file name switch marked into raw HTML mode', async () => {
    const probe = 'a` <code><div/style=display:none>/x.js';
    const html = await new Reporter().generateHTML(result({
      file: probe,
      description: '<div style=display:none>hidden</div> <img src=x onerror=alert(1)> <code>',
    }));
    // The template's own <div class=...> and chart <img> are fine; repository data must not add tags.
    expect(html).not.toMatch(/<div[^>]*style/i);
    expect(html).not.toMatch(/<img[^>]*(onerror|src=x)/i);
    expect(html).not.toMatch(/<code[^>]*>[^<]*<(code|div)/i);
    expect(html).not.toMatch(/<[a-z][^>]*display:\s*none/i);
    expect(html).toContain('&lt;div');
  });
});
