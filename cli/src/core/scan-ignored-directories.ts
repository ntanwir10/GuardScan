// Decides which directories scanners skip: dependency and build folders, nested Git repositories, and untracked
// directories that .gitignore excludes (matched with git's rules). Also detects GuardScan's own reports.
import * as fs from 'fs';
import * as path from 'path';
import ignore from 'ignore';
import { readLocalGit } from './trusted-git';

// `ignore` is case-insensitive by default; match case only where the filesystem is case-sensitive (a directory's
// .gitignore is found under another case only on a case-insensitive one). Callers add the patterns.
export function gitignoreMatcher(directory: string): ReturnType<typeof ignore> {
  return ignore({ignorecase: fs.existsSync(path.join(directory, '.GITIGNORE'))});
}

export const SCAN_IGNORED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  // GuardScan's own repo-local output (rules/mutation/perf results, --fix output).
  '.guardscan',
  'vendor',
  'dist',
  'build',
  'target',
  'coverage',
  '__pycache__',
]);

// Default names from `writeScanResult` (security/scan JSON and SARIF) and
// `reporter.saveReport` (`<prefix>-<toISOString with : and . as ->.md|html`).
const GUARDSCAN_REPORT_FILE_NAME =
  /^guardscan-(?:(?:security|scan)\.(?:json|sarif)|[a-z-]+-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.(?:md|html))$/;

/**
 * A report GuardScan wrote on an earlier run. Scanning it would report on
 * GuardScan's own output. `reportOutputPath` is this run's canonical `--output`.
 */
export function isGuardScanReport(file: string, reportOutputPath?: string): boolean {
  return file === reportOutputPath || GUARDSCAN_REPORT_FILE_NAME.test(path.basename(file));
}

/** Check only real directories, after the walker's symlink handling. */
export function isPythonVirtualEnvironment(directory: string): boolean {
  try {
    return fs.lstatSync(path.join(directory, 'pyvenv.cfg')).isFile();
  } catch {
    // An absent or unreadable marker is not evidence to exclude source.
    return false;
  }
}

/**
 * A directory that is its own Git repository, worktree or submodule: it holds a `.git` directory or file.
 * Walkers check only directories below the scan root; the root itself is always scanned.
 */
export function isNestedGitRepository(directory: string): boolean {
  try {
    const marker = fs.lstatSync(path.join(directory, '.git'));
    return marker.isDirectory() || marker.isFile();
  } catch {
    // An absent or unreadable marker is not evidence to exclude source.
    return false;
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// A larger .gitignore is not read, so its patterns exclude nothing.
const MAX_GITIGNORE_BYTES = 2 * 1024 * 1024;

/** Matchers for each directory's own `.gitignore`, kept for one walk. */
export type GitignoreCache = Map<string, ReturnType<typeof ignore>>;

function directoryGitignore(cache: GitignoreCache, directory: string): ReturnType<typeof ignore> {
  const cached = cache.get(directory);
  if (cached) {return cached;}
  const matcher = gitignoreMatcher(directory);
  try {
    // No-follow open: a .gitignore link could point anywhere.
    const descriptor = fs.openSync(path.join(directory, '.gitignore'),
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const metadata = fs.fstatSync(descriptor);
      if (metadata.isFile() && metadata.size <= MAX_GITIGNORE_BYTES) {matcher.add(fs.readFileSync(descriptor, 'utf8'));}
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    // No readable .gitignore: nothing extra is excluded.
  }
  cache.set(directory, matcher);
  return matcher;
}

/**
 * Git's rule for a path below `root`, from the `.gitignore` files between them; deeper files take precedence and
 * files above `root` are not read. Callers prune ignored parent directories, as Git does.
 */
export function isGitignored(root: string, cache: GitignoreCache, file: string, directory: boolean): boolean {
  for (let base = path.dirname(file); isWithin(root, base); base = path.dirname(base)) {
    const relative = path.relative(base, file).split(path.sep).join('/');
    const result = directoryGitignore(cache, base).test(directory ? `${relative}/` : relative);
    if (result.ignored) {return true;}
    if (result.unignored || base === root) {return false;}
  }
  return false;
}

/**
 * Directories below `root` that hold a file in Git's index, or none outside a repository. Undefined when Git
 * cannot say, so that no ignored directory is skipped.
 */
function trackedDirectories(root: string): Set<string> | undefined {
  const inRepository = (() => {
    for (let directory = root; ; directory = path.dirname(directory)) {
      if (fs.existsSync(path.join(directory, '.git'))) {return true;}
      if (path.dirname(directory) === directory) {return false;}
    }
  })();
  if (!inRepository) {return new Set();}
  try {
    // Index only, with fsmonitor off so the repository's config cannot run a helper. Paths are relative to root.
    const output = readLocalGit(root, ['-c', 'core.fsmonitor=false', 'ls-files', '-z'], undefined, 256 * 1024 * 1024);
    const directories = new Set<string>();
    for (const file of output.toString('utf8').split('\0')) {
      if (!file) {continue;}
      for (let directory = path.dirname(path.join(root, file));
        directory !== root && isWithin(root, directory) && !directories.has(directory);
        directory = path.dirname(directory)) {
        directories.add(directory);
      }
    }
    return directories;
  } catch {
    return undefined;
  }
}

/** What a security walker leaves out below its root, beyond fixed directory names. */
export interface WalkScope {
  /** A nested Git repository or a directory `.gitignore` excludes, unless it holds a tracked file. Never the root. */
  skipsDirectory(directory: string): boolean;
  /** For glob results: whether a directory between the root and `file` is skipped. */
  skipsFile(file: string): boolean;
}

/**
 * One walk's scope. Individually ignored files are still read, since a local `.env` is where secrets leak; an
 * ignored directory is generated output or tool state, unless Git tracks something in it.
 */
export function walkScope(rootPath: string): WalkScope {
  // One spelling of the root, so paths built from it compare equal (globs can return `/` on Windows).
  const root = path.resolve(rootPath);
  const ignores: GitignoreCache = new Map();
  let tracked: Set<string> | undefined | null = null;
  const skipsDirectory = (candidate: string): boolean => {
    const directory = path.resolve(candidate);
    const nested = isNestedGitRepository(directory);
    if (!nested && !isGitignored(root, ignores, directory, true)) {return false;}
    if (tracked === null) {tracked = trackedDirectories(root);}
    // Files this repository's index tracks stay in scope either way; without an index, only nested repos go.
    return tracked === undefined ? nested : !tracked.has(directory);
  };
  const verdicts = new Map<string, boolean>();
  return {
    skipsDirectory,
    skipsFile(file: string): boolean {
      // Check from the root down, as a walker would, so a skipped parent hides everything below it. `relative`
      // normalizes separators and Windows drive case, so the root itself is never checked.
      const relative = path.relative(root, path.dirname(file));
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {return false;}
      const segments = relative.split(path.sep);
      const directories = segments.map((_, index) => path.join(root, ...segments.slice(0, index + 1)));
      return directories.some(directory => {
        let skipped = verdicts.get(directory);
        if (skipped === undefined) {
          skipped = skipsDirectory(directory);
          verdicts.set(directory, skipped);
        }
        return skipped;
      });
    },
  };
}
