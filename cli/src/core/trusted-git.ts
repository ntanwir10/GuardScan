import { execFileSync } from 'child_process';

export const GIT_OBJECT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export function readLocalGit(root: string, args: string[], input?: string, maxBuffer = 32 * 1024 * 1024): Buffer {
  return execFileSync('git', args, {
    cwd: root, input, maxBuffer, timeout: 30_000,
    env: {...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: ''},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function resolveGitCommit(root: string, ref: string, git = readLocalGit): string {
  const commit = git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString('ascii').trim();
  if (!GIT_OBJECT_ID.test(commit)) {throw new Error('Git did not return a full commit ID.');}
  return commit;
}
