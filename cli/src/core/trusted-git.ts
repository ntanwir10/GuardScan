// Runs read-only git commands against a local checkout and resolves refs to commit IDs.
import { execFileSync } from 'child_process';
import * as fs from 'fs';

export const GIT_OBJECT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

/** Variables that make Git use another repository or index than the one at its working directory. */
export const GIT_LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_IMPLICIT_WORK_TREE', 'GIT_PREFIX'] as const;

const isolatedRoots = new Set<string>();

/**
 * Keep an inherited repository location out of Git commands run in `root`, a temporary repository. A hook sets one, and
 * a write here could then reach the user's own index. Returns a function that ends the isolation.
 */
export function isolateGitLocation(root: string): () => void {
  isolatedRoots.add(root);
  return () => {isolatedRoots.delete(root);};
}

export function readLocalGit(root: string, args: string[], input?: string, maxBuffer = 32 * 1024 * 1024): Buffer {
  const inherited = {...process.env};
  if (isolatedRoots.has(root)) {
    for (const name of GIT_LOCATION_ENV) {delete inherited[name];}
  }
  return execFileSync('git', args, {
    cwd: root, input, maxBuffer, timeout: 30_000,
    env: {...inherited, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: ''},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function isGitCheckoutRoot(directory: string, git = readLocalGit): boolean {
  const top = git(directory, ['rev-parse', '--show-toplevel']).toString('utf8').replace(/\r?\n$/, '');
  // Git and Node can report different spellings of the same Windows directory (including short names).
  const actual = fs.statSync(directory, {bigint: true});
  const reported = fs.statSync(top, {bigint: true});
  return (actual.ino !== 0n && actual.ino === reported.ino && actual.dev === reported.dev) ||
    fs.realpathSync.native(directory) === fs.realpathSync.native(top);
}

export function resolveGitCommit(root: string, ref: string, git = readLocalGit): string {
  const commit = git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString('ascii').trim();
  if (!GIT_OBJECT_ID.test(commit)) {throw new Error('Git did not return a full commit ID.');}
  return commit;
}
