import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  checkCitations,
  citationExists,
  NO_EVIDENCE_NOTE,
  UNVERIFIED_CITATION_NOTE,
} from '../../src/core/citation-check';

let root: string;
let outside: string;

beforeEach(() => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'citation-')));
  root = path.join(base, 'repo');
  outside = path.join(base, 'outside.txt');
  fs.mkdirSync(path.join(root, 'src'), {recursive: true});
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'one\ntwo\nthree\n');
  fs.writeFileSync(outside, 'secret\nsecret\n');
  fs.symlinkSync(outside, path.join(root, 'src', 'link.ts'));
});

afterEach(() => fs.rmSync(path.dirname(root), {recursive: true, force: true}));

describe('citationExists', () => {
  it('accepts a real file and an in-range line or range', () => {
    expect(citationExists(root, 'src/a.ts', 1)).toBe(true);
    expect(citationExists(root, 'src/a.ts', 2, 3)).toBe(true);
  });

  it('rejects missing files, out-of-range lines and reversed ranges', () => {
    expect(citationExists(root, 'src/missing.ts', 1)).toBe(false);
    expect(citationExists(root, 'src/a.ts', 4)).toBe(false);
    expect(citationExists(root, 'src/a.ts', 1, 9)).toBe(false);
    expect(citationExists(root, 'src/a.ts', 0)).toBe(false);
    expect(citationExists(root, 'src/a.ts', 3, 2)).toBe(false);
  });

  it('rejects absolute paths, parent escapes and symlinks leaving the repository', () => {
    expect(citationExists(root, outside, 1)).toBe(false);
    expect(citationExists(root, '../outside.txt', 1)).toBe(false);
    expect(citationExists(root, 'src/../../outside.txt', 1)).toBe(false);
    expect(citationExists(root, 'src/link.ts', 1)).toBe(false);
  });
});

describe('checkCitations', () => {
  it('keeps a valid citation untouched', () => {
    const result = checkCitations('See src/a.ts:2-3 for the call.', root);
    expect(result).toEqual({text: 'See src/a.ts:2-3 for the call.', verified: 1, unverified: 0});
  });

  it('marks missing, out-of-range and escaping citations without removing text', () => {
    const text = 'Look at src/gone.ts:1, src/a.ts:99, ../outside.txt:1 and /etc/passwd:1.';
    const result = checkCitations(text, root);
    expect(result.unverified).toBe(4);
    expect(result.text.split(UNVERIFIED_CITATION_NOTE)).toHaveLength(5);
    expect(result.text).toContain('src/a.ts:99 ' + UNVERIFIED_CITATION_NOTE);
  });

  it('says so when the text cites nothing verifiable', () => {
    expect(checkCitations('This looks fine.', root).text).toBe(`This looks fine. ${NO_EVIDENCE_NOTE}`);
    expect(checkCitations('This looks fine.', root, false).text).toBe('This looks fine.');
  });

  it('stays fast on hostile input', () => {
    const started = Date.now();
    checkCitations('a.'.repeat(100_000) + ':' + '1'.repeat(50_000), root);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('checkCitations token boundaries', () => {
  it('does not verify a suffix of a Windows-style path', () => {
    fs.writeFileSync(path.join(root, 'app.js'), 'x\n');
    const result = checkCitations('See C:\\outside\\app.js:1 now.', root);
    expect(result.verified).toBe(0);
    expect(result.text).toContain(`C:\\outside\\app.js:1 ${UNVERIFIED_CITATION_NOTE}`);
  });

  it('does not drop an oversized range to verify the first line', () => {
    fs.writeFileSync(path.join(root, 'app.js'), 'x\n');
    for (const range of ['app.js:1-99999999', 'app.js:1-99999999999999999999999']) {
      const result = checkCitations(`See ${range} now.`, root);
      expect(result.verified).toBe(0);
    }
    expect(checkCitations('See app.js:1-99999999 now.', root).text).toContain(UNVERIFIED_CITATION_NOTE);
    expect(checkCitations('See app.js:1, and (app.js:1).', root).verified).toBe(2);
  });

  it('ignores URLs and bare numbers', () => {
    const result = checkCitations('Open https://example.com:8080 at 12:30 on port:80.', root, false);
    expect(result).toMatchObject({verified: 0, unverified: 0});
  });
});

describe('checkCitations performance', () => {
  it('reads and scans a large file once per call however often it is cited', () => {
    fs.writeFileSync(path.join(root, 'big.txt'), 'line of text\n'.repeat(380_000)); // ~4.9 MB
    const text = Array.from({length: 500}, (_, i) => `see big.txt:${i + 1}`).join(' ');
    const started = Date.now();
    const result = checkCitations(text, root);
    expect(result).toMatchObject({verified: 500, unverified: 0});
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
