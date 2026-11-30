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
// Bounded quantifiers keep matching linear-time on hostile model output.
// A path needs a directory separator or an extension, so `port:8080` is not a citation.
const CITATION = /((?:[A-Za-z0-9_@./-]{1,200}\/[A-Za-z0-9_@.-]{1,100}|[A-Za-z0-9_@.-]{1,100}\.[A-Za-z0-9]{1,10})):(\d{1,7})(?:-(\d{1,7}))?(?!\d)/g;

/**
 * True when `file` (relative to the repository root) exists inside the root and
 * `start..end` (1-based, inclusive) lies within its lines.
 */
export function citationExists(repoRoot: string, file: string, start: number, end: number = start): boolean {
  if (!file || file.includes('\0') || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {return false;}
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {return false;}
  try {
    const root = fs.realpathSync(repoRoot);
    const real = fs.realpathSync(path.resolve(root, file));
    if (real !== root && !real.startsWith(root + path.sep)) {return false;}
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {return false;}
    const content = fs.readFileSync(real, 'utf8');
    let lines = 1;
    for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) {lines++;}
    if (content.endsWith('\n')) {lines--;}
    return end <= lines;
  } catch {
    return false;
  }
}

/**
 * Check every `path:line` / `path:line-line` citation in AI-written text against
 * the repository. Unverified citations are annotated in place; text with no
 * citation at all gets a note. Findings themselves are never touched here.
 */
export function checkCitations(text: string, repoRoot: string, noteIfNone: boolean = true): CitationCheckResult {
  const input = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
  let verified = 0;
  let unverified = 0;
  const marked = input.replace(CITATION, (match, file: string, from: string, to?: string) => {
    const start = Number(from);
    const end = to === undefined ? start : Number(to);
    if (citationExists(repoRoot, file, start, end)) {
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
