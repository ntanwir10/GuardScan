import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveGitCommit } from '../../src/core/trusted-git';

describe('resolveGitCommit', () => {
  it('never lets a ref that starts with a dash act as a git option', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-trusted-git-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, {cwd: root, stdio: 'pipe'});
      git('init', '-q');
      git('-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
      const marker = path.join(root, 'injected');
      expect(() => resolveGitCommit(root, `--output=${marker}`)).toThrow();
      expect(() => resolveGitCommit(root, '--help')).toThrow();
      expect(fs.existsSync(marker)).toBe(false);
      expect(resolveGitCommit(root, 'HEAD')).toMatch(/^[a-f0-9]{40}/);
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  });
});
