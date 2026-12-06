// Checks that file and line citations in AI output exist in the repository, and marks the ones that do not.
// Used by the explain, review and fix-suggestion features.
import * as fs from 'fs';
import * as path from 'path';

export const UNVERIFIED_CITATION_NOTE = '(citation not found in the repository)';
export const NO_EVIDENCE_NOTE = '(no verifiable code evidence cited)';

export interface CitationCheckResult {
  /** The input text with unverified citations marked; nothing is ever removed. */
  text: string;
  verified: number;
  unverified: number;
}

const MAX_TEXT_CHARS = 200_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// Whole tokens only: no path character, drive colon or backslash may touch either end, so a
// suffix such as `app.js:1` of `C:\outside\app.js:1` is never verified on its own. Bounded
// quantifiers and the lookbehind (a match can only start at a token start) keep this linear.
const CITATION = /(?<![\w@./\\:-])([\w@./\\:-]{1,260}):(\d{1,20})(?:-(\d{1,20}))?(?!\d|[\w@/\\:-]|\.\w)/g;
const URL_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i;
const PATH_SHAPE = /[/\\]|\.\w{1,10}$/;

interface FileLines {lines: number}
/** Per-call memo: each file is validated and line-counted at most once. */
export type CitationCache = Map<string, FileLines | null>;

function loadFile(repoRoot: string, file: string): FileLines | null {
  try {
    const root = fs.realpathSync(repoRoot);
    const real = fs.realpathSync(path.resolve(root, file));
    if (real !== root && !real.startsWith(root + path.sep)) {return null;}
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {return null;}
    const content = fs.readFileSync(real, 'utf8');
    let lines = 1;
    for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) {lines++;}
    if (content.endsWith('\n')) {lines--;}
    return {lines};
  } catch {
    return null;
  }
}

/**
 * True when `file` (relative to the repository root) exists inside the root and
 * `start..end` (1-based, inclusive) lies within its lines.
 */
export function citationExists(
  repoRoot: string,
  file: string,
  start: number,
  end: number = start,
  cache: CitationCache = new Map()
): boolean {
  if (!file || file.includes('\0') || /^[A-Za-z]:|\\/.test(file) || path.isAbsolute(file) || file.split('/').includes('..')) {return false;}
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {return false;}
  if (!cache.has(file)) {cache.set(file, loadFile(repoRoot, file));}
  const info = cache.get(file);
  return info !== null && info !== undefined && end <= info.lines;
}

/**
 * Check every `path:line` / `path:line-line` citation in AI-written text against
 * the repository. Unverified citations are annotated in place; text with no
 * citation at all gets a note. Findings themselves are never touched here.
 */
export function checkCitations(text: string, repoRoot: string, noteIfNone: boolean = true): CitationCheckResult {
  const input = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
  const cache: CitationCache = new Map();
  let verified = 0;
  let unverified = 0;
  const marked = input.replace(CITATION, (match, file: string, from: string, to?: string) => {
    if (URL_PREFIX.test(file) || !PATH_SHAPE.test(file)) {return match;}
    const start = Number(from);
    const end = to === undefined ? start : Number(to);
    if (citationExists(repoRoot, file, start, end, cache)) {
      verified++;
      return match;
    }
    unverified++;
    return `${match} ${UNVERIFIED_CITATION_NOTE}`;
  });
  const body = text.length > input.length ? marked + text.slice(input.length) : marked;
  return {
    text: noteIfNone && verified + unverified === 0 && body.trim() ? `${body} ${NO_EVIDENCE_NOTE}` : body,
    verified,
    unverified,
  };
}
