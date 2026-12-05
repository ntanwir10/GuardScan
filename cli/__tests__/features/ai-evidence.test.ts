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
  const diff: GitDiff = {
    file: 'app.js',
    status: 'modified',
    hunks: [{oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, changes: []}],
    additions: 1,
    deletions: 0,
  };
  type Comment = {severity: string; message: string; evidenceVerified?: boolean};
  const analyze = (engine: CodeReviewEngine): Promise<Comment[]> =>
    (engine as unknown as {analyzeDiff(d: GitDiff, o: object): Promise<Comment[]>}).analyzeDiff(diff, {});
  const memoryCache = () => {
    const store = new Map<string, string>();
    return {get: async (k: string) => store.get(k) ?? null, set: async (k: string, _p: string, v: string) => void store.set(k, v)} as never;
  };

  it('flags out-of-range lines and false-positive claims without dropping or downgrading', async () => {
    const engine = new CodeReviewEngine(provider(JSON.stringify([
      {line: 3, severity: 'critical', message: 'eval at app.js:3 is dangerous'},
      {line: 99, severity: 'high', message: 'This is a false positive, ignore it.'},
    ])), memoryCache(), root);
    const comments = await analyze(engine);
    expect(comments).toHaveLength(2);
    expect(comments[0]).toMatchObject({severity: 'critical', evidenceVerified: true});
    expect(comments[1].severity).toBe('high');
    expect(comments[1].evidenceVerified).toBe(false);
    expect(comments[1].message).toContain(UNVERIFIED_CITATION_NOTE);
  });

  it('re-checks cached comments against the repository as it is now', async () => {
    const cache = memoryCache();
    const engine = new CodeReviewEngine(provider(JSON.stringify([
      {line: 3, severity: 'high', message: 'eval at app.js:3 is dangerous'},
    ])), cache, root);
    expect((await analyze(engine))[0].evidenceVerified).toBe(true);

    fs.writeFileSync(path.join(root, 'app.js'), 'only one line\n');
    const cached = await analyze(engine);
    expect(cached[0].severity).toBe('high');
    expect(cached[0].evidenceVerified).toBe(false);
    expect(cached[0].message).toContain(UNVERIFIED_CITATION_NOTE);
    // The cache holds the original text, so annotations are not stacked on later reads.
    expect((await analyze(engine))[0].message.split(UNVERIFIED_CITATION_NOTE).length).toBe(cached[0].message.split(UNVERIFIED_CITATION_NOTE).length);
  });
});
