// Lists the directories every scanner skips, such as dependency and build folders and nested Git repositories,
// detects GuardScan's own reports, and builds .gitignore matchers with git's case rules.
import * as fs from 'fs';
import * as path from 'path';
import ignore from 'ignore';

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

/** For glob results: whether `file` lies inside a nested repository strictly below `root`. `cache` is per walk. */
export function isInNestedGitRepository(root: string, file: string, cache: Map<string, boolean>): boolean {
  for (let directory = path.dirname(file); directory !== root; directory = path.dirname(directory)) {
    const relative = path.relative(root, directory);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return false;
    }
    let nested = cache.get(directory);
    if (nested === undefined) {
      nested = isNestedGitRepository(directory);
      cache.set(directory, nested);
    }
    if (nested) {return true;}
  }
  return false;
}
