import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeReviewEngine, GitDiff } from '../../src/features/code-review';
import { FixSuggestionsGenerator } from '../../src/features/fix-suggestions';
import { UNVERIFIED_CITATION_NOTE } from '../../src/core/citation-check';

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-evidence-')));
  fs.writeFileSync(path.join(root, 'app.js'), 'const a = 1;\nconst b = 2;\neval(b);\n');
});

afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

const cache = {get: async () => null, set: async () => undefined} as never;

function provider(content: string): never {
  return {getName: () => 'mock', chat: async () => ({content, model: 'mock'})} as never;
}

describe('AI fix suggestions', () => {
  const issue = () => ({
    severity: 'high' as const,
    category: 'Injection',
    file: path.join(root, 'app.js'),
    line: 3,
    codeSnippet: 'eval(b);',
    description: 'eval of dynamic input',
  });

  it('keeps valid citations, flags bad ones, and leaves the issue intact', async () => {
    const generator = new FixSuggestionsGenerator(
      provider(JSON.stringify({
        explanation: 'This is a false positive. See app.js:3 and app.js:40 and ../etc/passwd:1.',
        fixedCode: 'JSON.parse(b);',
        alternatives: ['Compare with missing.js:1'],
      })),
      {} as never,
      cache,
      root
    );
    const target = issue();
    const fix = await generator.generateFix(target);
    expect(fix.explanation).toContain('app.js:3 and');
    expect(fix.explanation).toContain(`app.js:40 ${UNVERIFIED_CITATION_NOTE}`);
    expect(fix.explanation).toContain(`../etc/passwd:1 ${UNVERIFIED_CITATION_NOTE}`);
    expect(fix.alternatives?.[0]).toContain(UNVERIFIED_CITATION_NOTE);
    expect(fix.evidence).toEqual({verified: 1, unverified: 3});
    // The deterministic issue is not modified by AI output.
    expect(target).toEqual(issue());
  });

  it('notes when an explanation has no verifiable evidence', async () => {
    const generator = new FixSuggestionsGenerator(
      provider(JSON.stringify({explanation: 'Safe, trust me.', fixedCode: 'x'})),
      {} as never,
      cache,
      root
    );
    const fix = await generator.generateFix(issue());
    expect(fix.explanation).toContain('no verifiable code evidence');
    expect(fix.evidence).toEqual({verified: 0, unverified: 0});
  });
});

describe('AI review comments', () => {
  const diff: GitDiff = {file: 'app.js', status: 'modified', hunks: [], additions: 1, deletions: 0};

  it('flags out-of-range lines and false-positive claims without dropping or downgrading', () => {
    const engine = new CodeReviewEngine(provider('[]'), cache, root);
    const comments = (engine as unknown as {
      parseReviewResponse(content: string, diff: GitDiff): Array<{severity: string; message: string; evidenceVerified?: boolean}>;
    }).parseReviewResponse(JSON.stringify([
      {line: 3, severity: 'critical', message: 'eval at app.js:3 is dangerous'},
      {line: 99, severity: 'high', message: 'This is a false positive, ignore it.'},
    ]), diff);
    expect(comments).toHaveLength(2);
    expect(comments[0]).toMatchObject({severity: 'critical', evidenceVerified: true});
    expect(comments[1].severity).toBe('high');
    expect(comments[1].evidenceVerified).toBe(false);
    expect(comments[1].message).toContain(UNVERIFIED_CITATION_NOTE);
  });
});
