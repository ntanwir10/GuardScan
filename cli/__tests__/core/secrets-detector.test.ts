import { SecretsDetector, secretDigestsFor, MAX_SECRET_FILE_BYTES } from '../../src/core/secrets-detector';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import {execFileSync} from 'child_process';
import {SECURITY_CONSTANTS} from '../../src/constants/security-constants';

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  execFileSync: jest.fn(),
}));

const mockedExecFileSync = execFileSync as jest.MockedFunction<typeof execFileSync>;

describe('SecretsDetector', () => {
  let detector: SecretsDetector;
  let testDir: string;

  beforeEach(() => {
    mockedExecFileSync.mockReset();
    detector = new SecretsDetector();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-test-'));
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('detectInFiles', () => {
    it('should detect AWS access keys', async () => {
      const testFile = path.join(testDir, 'test.env');
      fs.writeFileSync(testFile, 'AWS_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE');

      const findings = await detector.detectInFiles([testFile]);

      expect(findings.length).toBeGreaterThan(0);
      expect(findings.some(f => f.type === 'AWS Access Key')).toBe(true);
      expect(findings[0].severity).toBe('critical');
    });

    it('should detect GitHub tokens', async () => {
      const testFile = path.join(testDir, 'test.env');
      fs.writeFileSync(testFile, 'GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz');

      const findings = await detector.detectInFiles([testFile]);

      expect(findings.length).toBeGreaterThan(0);
      expect(findings.some(f => f.type.includes('GitHub'))).toBe(true);
    });

    describe('AI provider keys', () => {
      const legacy = 'sk-' + 'A1b2'.repeat(12);
      const project = 'sk-' + 'proj-' + 'Ab_9-'.repeat(12);
      const anthropic = 'sk-' + 'ant-' + 'api03-' + 'Ab_9-'.repeat(18) + 'xyz' + 'AA';
      const types = (text: string) => new SecretsDetector().scanContent('x.env', text).map(f => f.type);

      it('detects the OpenAI legacy, OpenAI project and Anthropic formats with masked secrets', () => {
        const found = new SecretsDetector().scanContent('x.env', `A=${legacy}\nB=${project}\nC=${anthropic}\n`);
        for (const type of ['OpenAI API Key', 'OpenAI Project API Key', 'Anthropic API Key']) {
          const hit = found.find(f => f.type === type)!;
          expect(hit.severity).toBe('critical');
          expect(hit.secret).toContain('***');
          expect(hit.secret).not.toBe(legacy);
          expect(secretDigestsFor(hit)).toHaveLength(1);
        }
        expect(found.find(f => f.type === 'OpenAI API Key')!.line).toBe(1);
        expect(found.find(f => f.type === 'Anthropic API Key')!.line).toBe(3);
      });

      it('detects provider keys on added and deleted lines of a history diff', () => {
        const found = new SecretsDetector().scanContent('commit:abc', `-${legacy}\n+${project}\n-${anthropic}\n`, true);
        expect(found.map(f => f.type).filter(type => /OpenAI|Anthropic/.test(type)).sort())
          .toEqual(['Anthropic API Key', 'OpenAI API Key', 'OpenAI Project API Key']);
        expect(new SecretsDetector().scanContent('x.txt', `x-${legacy}\n`).some(f => f.type === 'OpenAI API Key')).toBe(false);
      });

      it('ignores near misses: too short, wrong prefix, embedded in a longer token', () => {
        expect(types(`A=${legacy.slice(0, -1)}`)).not.toContain('OpenAI API Key');
        expect(types(`A=sk_${legacy.slice(3)}`)).not.toContain('OpenAI API Key');
        expect(types(`A=${legacy}Z`)).not.toContain('OpenAI API Key');
        expect(types(`A=sk-proj-${'a'.repeat(20)}`)).not.toContain('OpenAI Project API Key');
        expect(types(`A=sk-ant-api03-${'a'.repeat(50)}AA`)).not.toContain('Anthropic API Key');
        expect(types(`A=sk-ant-api03-${'a'.repeat(93)}BB`)).not.toContain('Anthropic API Key');
        expect(types(`A=sk-ant-api03-${'a'.repeat(93)}AA`)).not.toContain('OpenAI API Key');
      });

      it('stays linear on a hostile long line', () => {
        const hostile = 'sk-' + 'proj-' + 'a'.repeat(200_000) + '!' + ('sk-' + 'a'.repeat(47) + ' ').repeat(5000);
        const start = Date.now();
        new SecretsDetector().scanContent('x.txt', hostile);
        expect(Date.now() - start).toBeLessThan(3000);
      });
    });

    describe('service tokens', () => {
      // Built at run time so no literal token sits in this file.
      const random = (length: number, alphabet = 'k7Qz2WmX9vRb4TnYc8LpGd5HsJf3EaUt') =>
        Array.from({length}, (_, i) => alphabet[(i * 7 + (i >> 3)) % alphabet.length]).join('');
      const hex = (length: number) => random(length, '0123456789abcdef');
      const tokens: [string, string][] = [
        ['GitHub Fine-Grained Token', 'github_' + 'pat_' + random(22) + '_' + random(59)],
        ['GitHub Fine-Grained Token', 'github_' + 'pat_' + random(30) + '_' + random(51)],
        ['GitLab Token', 'gl' + 'pat-' + random(20)],
        ['GitLab Token', 'gl' + 'pat-' + random(40) + '.' + hex(9)],
        ['GitLab Token', 'gl' + 'pat-' + random(40) + '.01.' + hex(9)],
        ['GitLab Token', 'gl' + 'ptt-' + hex(40)],
        ['npm Access Token', 'npm' + '_' + random(36)],
        ['PyPI API Token', 'pypi-' + 'AgEIcHlwaS5vcmc' + random(80)],
        ['DigitalOcean Token', 'dop' + '_v1_' + hex(64)],
        ['Supabase Access Token', 'sbp' + '_' + hex(40)],
        ['Supabase Access Token', 'sbp' + '_' + random(40).toLowerCase()],
        ['Hugging Face Token', 'hf' + '_' + random(34)],
        ['Groq API Key', 'gsk' + '_' + random(52)],
        ['OpenRouter API Key', 'sk-' + 'or-v1-' + hex(64)],
        ['Replicate API Token', 'r8' + '_' + random(37)],
        ['Replicate API Token', 'r8' + '_' + random(18) + '-' + random(9) + '_' + random(8)],
        ['Perplexity API Key', 'pplx' + '-' + random(48)],
        ['xAI API Key', 'xai' + '-' + random(80)],
        ['xAI API Key', 'xai' + '-' + random(40) + '_' + random(39)],
        ['Linear API Key', 'lin' + '_api_' + random(40)],
        ['Slack Webhook URL', 'https://hooks.slack' + '.com/services/T01ABCDEFGH/B01ABCDEFGH/' + random(24)],
        ['Discord Webhook URL', 'https://discord' + '.com/api/webhooks/123456789012345678/' + random(68)],
      ];
      const scan = (text: string) => new SecretsDetector().scanContent('notes.md', text);

      it.each(tokens)('detects a %s in prose, code and history diffs, masked and blocking', (type, token) => {
        for (const text of [`Use ${token} to connect.`, `The key is ${token}.`, `const c = create("${token}");`, `API_VALUE=${token}`, `-${token}`]) {
          const hit = scan(text).find(finding => finding.type === type)!;
          expect(hit).toBeDefined();
          expect(['critical', 'high']).toContain(hit.severity);
          expect(JSON.stringify(hit)).not.toContain(token);
          expect(secretDigestsFor(hit)).toEqual([crypto.createHash('sha256').update(token).digest('hex')]);
        }
      });

      it('ignores placeholders and short values', () => {
        const types = scan([
          'gl' + 'pat-' + 'x'.repeat(20),
          'gl' + 'pat-your_personal_access_token', 'r8' + '_REPLACE_WITH_YOUR_REPLICATE_API_TOKEN_HERE',
          'https://hooks.slack' + '.com/services/T00000000/B00000000/' + 'X'.repeat(24),
          'npm' + '_' + random(20), 'hf' + '_hub_download_with_retry', 'npm_config_registry_and_other_settings',
        ].join('\n')).map(finding => finding.type);
        expect(types.filter(type => tokens.some(([known]) => known === type))).toEqual([]);
      });

      it('stays linear on a hostile long line', () => {
        const hostile = tokens.map(([, token]) => token.slice(0, -1).repeat(3000)).join('!') + 'gl' + 'pat-' + 'a'.repeat(200_000);
        const start = Date.now();
        scan(hostile);
        expect(Date.now() - start).toBeLessThan(3000);
      });
    });

    it('should detect private keys', async () => {
      const testFile = path.join(testDir, 'key.pem');
      fs.writeFileSync(testFile, '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQ...\n-----END RSA PRIVATE KEY-----');

      const findings = await detector.detectInFiles([testFile]);

      expect(findings.length).toBeGreaterThan(0);
      expect(findings.some(f => f.type === 'Private Key')).toBe(true);
      expect(findings[0].severity).toBe('critical');
    });

    it('should detect database connection strings', async () => {
      const testFile = path.join(testDir, 'config.js');
      fs.writeFileSync(testFile, 'const dbUrl = "mongodb://user:pass@localhost:27017/db"');

      const findings = await detector.detectInFiles([testFile]);

      expect(findings.length).toBeGreaterThan(0);
      expect(findings.some(f => f.type === 'Database Connection String')).toBe(true);
    });

    it('should mask detected secrets', async () => {
      const testFile = path.join(testDir, 'test.env');
      fs.writeFileSync(testFile, 'AWS_ACCESS_KEY_ID=AKIA1234567890123456');

      const findings = await detector.detectInFiles([testFile]);

      expect(findings.length).toBeGreaterThan(0);
      expect(findings[0].secret).not.toContain('AKIA1234567890123456');
      expect(findings[0].secret).toContain('***');
    });

    it('should not detect safe patterns', async () => {
      const testFile = path.join(testDir, 'test.js');
      const content = `
        const uuid = '550e8400-e29b-41d4-a716-446655440000';
        const hash = 'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3';
        const example = 'example-api-key-12345';
      `;
      fs.writeFileSync(testFile, content);

      const findings = await detector.detectInFiles([testFile]);

      // Should not flag UUIDs, hashes, or example strings
      expect(findings.length).toBe(0);
    });

    it('should handle files with no secrets', async () => {
      const testFile = path.join(testDir, 'clean.js');
      fs.writeFileSync(testFile, 'const x = 1;\nfunction test() { return true; }');

      const findings = await detector.detectInFiles([testFile]);

      expect(findings).toEqual([]);
    });

    it('skips a large binary without degrading secret coverage', async () => {
      const binary = path.join(testDir, 'large-image.bin');
      fs.writeFileSync(binary, Buffer.alloc(2 * 1024 * 1024 + 1));
      const onSkippedInput = jest.fn();

      await expect(detector.detectInFiles([binary], onSkippedInput)).resolves.toEqual([]);

      expect(onSkippedInput).not.toHaveBeenCalled();
    });

    it('scans oversized single-line text without degrading secret coverage', async () => {
      const largeText = path.join(testDir, 'large-lock.json');
      fs.writeFileSync(
        largeText,
        `${'a'.repeat(2 * 1024 * 1024 + 1)} GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz`
      );
      const onSkippedInput = jest.fn();

      const findings = await detector.detectInFiles([largeText], onSkippedInput);

      expect(findings).toEqual(expect.arrayContaining([
        expect.objectContaining({type: 'GitHub Token', file: largeText, line: 1}),
      ]));
      expect(onSkippedInput).not.toHaveBeenCalled();
    });
  });

  describe('scanGitHistory', () => {
    it('bounds history without degrading working-tree coverage', async () => {
      const commits = Array.from({length: 100}, (_, index) => index.toString(16).padStart(40, '0'));
      mockedExecFileSync.mockImplementation(((_command: string, args: readonly string[]) => {
        if (args[0] === 'rev-parse') {return 'true\n';}
        if (args[0] === 'log') {return `${commits.join('\n')}\n`;}
        if (args[0] === 'show') {return '';}
        throw new Error(`unexpected git invocation: ${args.join(' ')}`);
      }) as typeof execFileSync);
      const onSkippedInput = jest.fn();

      await expect(detector.scanGitHistory(testDir, onSkippedInput)).resolves.toEqual([]);

      expect(mockedExecFileSync).toHaveBeenCalledWith(
        'git',
        ['log', '--all', '--format=%H', '--max-count=100'],
        expect.objectContaining({cwd: testDir})
      );
      expect(mockedExecFileSync.mock.calls.filter(([, args]) => args?.[0] === 'show')).toHaveLength(100);
      expect(mockedExecFileSync).toHaveBeenCalledWith(
        'git',
        ['show', '--src-prefix=a/', '--dst-prefix=b/', '--end-of-options', commits[0]],
        expect.objectContaining({maxBuffer: SECURITY_CONSTANTS.GIT_HISTORY_DIFF_MAX_BYTES})
      );
      expect(onSkippedInput).not.toHaveBeenCalled();
    });

    it('reports a skipped commit when git show fails', async () => {
      const commit = 'a'.repeat(40);
      mockedExecFileSync.mockImplementation(((_command: string, args: readonly string[]) => {
        if (args[0] === 'rev-parse') {return 'true\n';}
        if (args[0] === 'log') {return `${commit}\n`;}
        throw new Error('git object unavailable');
      }) as typeof execFileSync);
      const onSkippedInput = jest.fn();

      await expect(detector.scanGitHistory(testDir, onSkippedInput)).resolves.toEqual([]);

      expect(onSkippedInput).toHaveBeenCalledTimes(1);
    });

    it('reports skipped coverage when git history enumeration fails', async () => {
      mockedExecFileSync.mockImplementation(((_command: string, args: readonly string[]) => {
        if (args[0] === 'rev-parse') {return 'true\n';}
        throw new Error('git log failed');
      }) as typeof execFileSync);
      const onSkippedInput = jest.fn();

      await expect(detector.scanGitHistory(testDir, onSkippedInput)).resolves.toEqual([]);

      expect(onSkippedInput).toHaveBeenCalledTimes(1);
    });

    it('does not report skipped coverage for a path outside a git repository', async () => {
      const error = Object.assign(new Error('not a repository'), {stderr: 'fatal: not a git repository'});
      mockedExecFileSync.mockImplementation(() => {throw error;});
      const onSkippedInput = jest.fn();

      await expect(detector.scanGitHistory(testDir, onSkippedInput)).resolves.toEqual([]);

      expect(onSkippedInput).not.toHaveBeenCalled();
    });

    it.each([
      [Object.assign(new Error('spawn git ENOENT'), {code: 'ENOENT'}), 'missing Git'],
      [Object.assign(new Error('dubious ownership'), {stderr: 'fatal: detected dubious ownership in repository'}), 'safe.directory'],
    ])('does not degrade coverage when history is unavailable due to %s', async (error, _reason) => {
      mockedExecFileSync.mockImplementation(() => {throw error;});
      const onSkippedInput = jest.fn();

      await expect(detector.scanGitHistory(testDir, onSkippedInput)).resolves.toEqual([]);

      expect(onSkippedInput).not.toHaveBeenCalled();
    });

    it('reports incomplete coverage when a history diff exceeds maxBuffer', async () => {
      const commit = 'b'.repeat(40);
      mockedExecFileSync.mockImplementation(((_command: string, args: readonly string[]) => {
        if (args[0] === 'rev-parse') {return 'true\n';}
        if (args[0] === 'log') {return `${commit}\n`;}
        throw Object.assign(new Error('stdout maxBuffer length exceeded'), {code: 'ENOBUFS'});
      }) as typeof execFileSync);
      const onSkippedInput = jest.fn();

      await expect(detector.scanGitHistory(testDir, onSkippedInput)).resolves.toEqual([]);

      expect(onSkippedInput).toHaveBeenCalledTimes(1);
    });
  });

  describe('entropy detection', () => {
    it('should detect high entropy strings', async () => {
      const testFile = path.join(testDir, 'test.js');
      // High entropy random string
      fs.writeFileSync(testFile, 'const key = "aB3xK9mN2pQ7rT5wZ8yC1dF4gH6jL0v"');

      const findings = await detector.detectInFiles([testFile]);

      expect(findings.length).toBeGreaterThan(0);
      expect(findings[0].entropy).toBeGreaterThan(4.0);
    });

    it('should calculate entropy correctly', () => {
      const entropy = (detector as any).calculateEntropy('aaaaaaa');
      expect(entropy).toBeLessThan(1); // Low entropy

      const highEntropy = (detector as any).calculateEntropy('aB3xK9mN2pQ7rT');
      expect(highEntropy).toBeGreaterThan(3); // High entropy
    });

    it('should filter out safe patterns from entropy check', async () => {
      const testFile = path.join(testDir, 'test.js');
      fs.writeFileSync(testFile, 'const hash = "5d41402abc4b2a76b9719d911017c592"'); // MD5 hash

      const findings = await detector.detectInFiles([testFile]);

      expect(findings).toEqual([]);
    });

    it('does not flag lockfile Subresource Integrity digests in files or git history', async () => {
      // Real npm and pnpm lockfile lines: SRI digests are public package checksums, not secrets.
      const npmLine = '      "integrity": "sha512-PYAthTa2m2VKxuvSD3DPC/Gy+U+sOA1LAuT8mkmRuvw+NACSaeXEQ+NHcVF7rONl6qcaxV3Uuemwawk+7+SJLw==",';
      const legacyLine = '      "integrity": "sha1-HMv4Dm2t1LwJ6l2yhlK9kd0JmG8=",';
      const pnpmLine = '    resolution: {integrity: sha512-PYAthTa2m2VKxuvSD3DPC/Gy+U+sOA1LAuT8mkmRuvw+NACSaeXEQ+NHcVF7rONl6qcaxV3Uuemwawk+7+SJLw==}';
      const lockfile = path.join(testDir, 'package-lock.json');
      const pnpmLock = path.join(testDir, 'pnpm-lock.yaml');
      const pathKey = '    "node_modules/jsonwebtoken/node_modules/buffer-equal-constant-time": {';
      fs.writeFileSync(lockfile, `${pathKey}\n${npmLine}\n${legacyLine}\n`);
      fs.writeFileSync(pnpmLock, `${pnpmLine}\n`);

      await expect(detector.detectInFiles([lockfile, pnpmLock])).resolves.toEqual([]);

      mockedExecFileSync.mockImplementation(((_command: string, args: readonly string[]) => {
        if (args[0] === 'rev-parse') {return 'true\n';}
        if (args[0] === 'log') {return `${'a'.repeat(40)}\n`;}
        if (args[0] === 'show') {return `diff --git a/package-lock.json b/package-lock.json\n+${pathKey}\n+${npmLine}\n+${legacyLine}\n`;}
        throw new Error(`unexpected git invocation: ${args.join(' ')}`);
      }) as typeof execFileSync);
      await expect(detector.scanGitHistory(testDir)).resolves.toEqual([]);

      // A random token beside them is still reported.
      fs.writeFileSync(lockfile, `${npmLine}\n  "token": "aB3xK9mN2pQ7rT5wZ8yC1dF4gH6jL0v",\n`);
      expect((await detector.detectInFiles([lockfile])).map(finding => finding.type)).toContain('High Entropy String');
    });
  });

  describe('checkPatterns', () => {
    it('should provide recommendations', async () => {
      const testFile = path.join(testDir, 'test.env');
      fs.writeFileSync(testFile, 'AWS_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE');

      const findings = await detector.detectInFiles([testFile]);

      expect(findings[0].recommendation).toBeDefined();
      expect(findings[0].recommendation).toContain('AWS Secrets Manager');
    });

    it('should include line numbers', async () => {
      const testFile = path.join(testDir, 'test.env');
      const content = `
# Line 1
AWS_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE
# Line 3
      `.trim();
      fs.writeFileSync(testFile, content);

      const findings = await detector.detectInFiles([testFile]);

      expect(findings[0].line).toBe(2);
    });

    it('should detect multiple secrets in same file', async () => {
      const testFile = path.join(testDir, 'test.env');
      const content = `
AWS_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE
GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz
GOOGLE_API_KEY=AIzaSyD1234567890abcdefghijklmnopqrstuvw
      `.trim();
      fs.writeFileSync(testFile, content);

      const findings = await detector.detectInFiles([testFile]);

      expect(findings.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('isSafePattern', () => {
    it('should recognize UUIDs as safe', () => {
      const result = (detector as any).isSafePattern('550e8400-e29b-41d4-a716-446655440000');
      expect(result).toBe(true);
    });

    it('should recognize SHA-256 hashes as safe', () => {
      const result = (detector as any).isSafePattern('a94a8fe5ccb19ba61c4c0873d391e987982fbbd3a1e0c1b0bc1c2e0d1f0e1d0c');
      expect(result).toBe(true);
    });

    it('should recognize example/test strings as safe', () => {
      expect((detector as any).isSafePattern('example-key-12345')).toBe(true);
      expect((detector as any).isSafePattern('test-password-abc')).toBe(true);
      expect((detector as any).isSafePattern('demo-token-xyz')).toBe(true);
    });

    it('should not flag normal strings as safe', () => {
      const result = (detector as any).isSafePattern('sk_live_realkey123');
      expect(result).toBe(false);
    });

    it('treats only well-formed Subresource Integrity digests as safe', () => {
      expect((detector as any).isSafePattern('sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC')).toBe(true);
      expect((detector as any).isSafePattern('sha512_aB3xK9mN2pQ7rT5wZ8yC1dF4gH6jL0v')).toBe(false);
      expect((detector as any).isSafePattern('sha256-short')).toBe(false);
    });
  });

  describe('maskSecret', () => {
    it('should mask long secrets correctly', () => {
      const masked = (detector as any).maskSecret('1234567890abcdefghij');
      expect(masked).toBe('1234***ghij');
    });

    it('should mask short secrets', () => {
      const masked = (detector as any).maskSecret('12345');
      expect(masked).toBe('***');
    });
  });

  describe('private key digests', () => {
    const pem = (): string => crypto.generateKeyPairSync('rsa', {modulusLength: 1024})
      .privateKey.export({type: 'pkcs1', format: 'pem'}).toString();
    const keyFinding = (findings: ReturnType<SecretsDetector['scanContent']>) =>
      findings.find(finding => finding.type === 'Private Key')!;

    it('digests a PEM block embedded in a diff identically to the working-tree file', () => {
      const key = pem();
      const diff = `commit abc\n\n+++ b/key.pem\n@@ -0,0 +1 @@\n${key.trimEnd().split('\n').map(line => `+${line}`).join('\n')}\n`;
      const historic = keyFinding(detector.scanContent('commit:abc', diff, true));
      const working = keyFinding(detector.scanContent('key.pem', key));

      expect(secretDigestsFor(working)).toHaveLength(1);
      expect(secretDigestsFor(historic)).toEqual(secretDigestsFor(working));
    });

    it('does not treat a leading + in a working-tree base64 line as a diff marker', () => {
      const body = '+AAAA\n';
      const finding = keyFinding(detector.scanContent('k.pem', `-----BEGIN PRIVATE KEY-----\n${body}-----END PRIVATE KEY-----\n`));
      expect(secretDigestsFor(finding)).toHaveLength(1);
    });

    it('digests a PEM block in a file over the size limit like the small-file path', async () => {
      const key = pem();
      const file = path.join(testDir, 'big.pem');
      fs.writeFileSync(file, `${'# filler\n'.repeat(Math.ceil(MAX_SECRET_FILE_BYTES / 9) + 1)}${key}`);
      const [large] = (await detector.detectInFiles([file])).filter(finding => finding.type === 'Private Key');
      const small = keyFinding(detector.scanContent('key.pem', key));

      expect(secretDigestsFor(large)).toEqual(secretDigestsFor(small));
      expect(secretDigestsFor(large)).toHaveLength(1);
    });

    it('leaves a marker-only finding in a large file without a digest', async () => {
      const file = path.join(testDir, 'big-marker.txt');
      fs.writeFileSync(file, `${'# filler\n'.repeat(Math.ceil(MAX_SECRET_FILE_BYTES / 9) + 1)}-----BEGIN PRIVATE KEY-----\nnot a key!\n`);
      const [finding] = (await detector.detectInFiles([file])).filter(f => f.type === 'Private Key');
      expect(finding).toBeDefined();
      expect(secretDigestsFor(finding)).toEqual([]);
    });
  });
});
