// Runs read-only git commands against a local checkout and resolves refs to commit IDs.
import { execFileSync } from 'child_process';
import * as fs from 'fs';

export const GIT_OBJECT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export function readLocalGit(root: string, args: string[], input?: string, maxBuffer = 32 * 1024 * 1024): Buffer {
  return execFileSync('git', args, {
    cwd: root, input, maxBuffer, timeout: 30_000,
    env: {...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: ''},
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
