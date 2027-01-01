// Finds hard-coded secrets such as API keys and tokens in repository files.
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { SECURITY_CONSTANTS } from '../constants/security-constants';
import { isGuardScanReport, isPythonVirtualEnvironment, walkScope } from './scan-ignored-directories';

export const MAX_SECRET_FILE_BYTES = 2 * 1024 * 1024;
export const AWS_ACCESS_KEY_PATTERN = /AKIA[0-9A-Z]{16}/g;
const MAX_SECRET_LINE_FRAGMENT_CHARS = 256 * 1024;
const SECRET_LINE_OVERLAP_CHARS = 1024;
const PRIVATE_KEY_BLOCK = /^-----BEGIN ((?:RSA |OPENSSH |DSA |EC )?PRIVATE KEY)-----[ \t]*\r?\n((?:[A-Za-z0-9+/=]{1,80}[ \t]*\r?\n){1,1024})-----END \1-----[ \t]*\r?$/gm;
// `git show` prefixes every hunk line with a one-character diff marker.
const DIFF_PRIVATE_KEY_BLOCK = /^[-+ ]-----BEGIN ((?:RSA |OPENSSH |DSA |EC )?PRIVATE KEY)-----[ \t]*\r?\n((?:[-+ ][A-Za-z0-9+/=]{1,80}[ \t]*\r?\n){1,1024})[-+ ]-----END \1-----[ \t]*\r?$/gm;
const PRIVATE_KEY_BEGIN_LINE = /^-----BEGIN ((?:RSA |OPENSSH |DSA |EC )?PRIVATE KEY)-----[ \t]*$/;
const PRIVATE_KEY_BODY_LINE = /^[A-Za-z0-9+/=]{1,80}[ \t]*$/;
const MAX_PRIVATE_KEY_BODY_LINES = 1024;
export const SECRET_IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git', '.guardscan', 'node_modules', 'vendor', 'dist', 'build', 'coverage', 'target',
]);

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export interface SecretFinding {
  type: string;
  file: string;
  line: number;
  secret: string;
  entropy: number;
  severity: 'critical' | 'high' | 'medium';
  recommendation: string;
  /** For Git history: the file in the commit, and whether the commit adds the line (not context or a removal). */
  history?: {path?: string; added: boolean};
}

/** The file and kind of each line of `git show` output. */
function historyLines(diff: string): {path?: string; added: boolean}[] {
  let path: string | undefined;
  let hunk = false;
  let combined = false;
  return diff.split('\n').map(line => {
    // Every line inside a hunk has a marker in front, so file content cannot pass for one of these headers.
    if (line.startsWith('diff ')) {
      hunk = false;
      combined = !line.startsWith('diff --git ');
      path = undefined;
    } else if (!hunk && /^(?:---|\+\+\+) /.test(line)) {
      // Git ends a name that contains a space with a tab. Any other whitespace belongs to the name.
      const name = line.slice(4).replace(/\t$/, '').replace(/^"(.*)"$/, '$1');
      if (name !== '/dev/null') {path = name.replace(/^[ab]\//, '');}
    } else if (line.startsWith('@@')) {
      hunk = true;
    }
    // A merge diff has one marker per parent; treat all its lines as added instead of guessing.
    return {path, added: !hunk || combined || line.startsWith('+')};
  });
}

/** A rotated key can keep its BEGIN line, so look for an added line in the rest of the block within the hunk. */
function privateKeyBodyAdded(text: string[], lines: {added: boolean}[], begin: number): boolean {
  for (let index = begin; index < text.length && /^[-+ \\]/.test(text[index]); index++) {
    if (lines[index].added && /^\+[ \t]*[A-Za-z0-9+/=]+[ \t]*\r?$/.test(text[index])) {return true;}
    if (!text[index].startsWith('-') && text[index].includes('-----END ')) {return false;}
  }
  return false;
}

// Tokens with a distinctive prefix. Group 1 is the random part. Lengths are minimums, so a longer future format still matches.
const SERVICE_TOKEN_PATTERNS: readonly {
  pattern: RegExp; type: string; severity: SecretFinding['severity']; recommendation: string;
}[] = [
  {pattern: /\bgithub_pat_(\w{82,})/g, type: 'GitHub Fine-Grained Token', severity: 'critical', recommendation: 'Revoke the GitHub token and create a new one'},
  // Newer GitLab tokens end in `.<checksum>` or `.01.<checksum>`; the whole token is its identity.
  {pattern: /\bgl(?:pat|dt|rt|ptt)-([\w-]{20,})(?:\.(?:[0-9a-z]{2}\.)?[0-9a-z]{9}\b)?/g, type: 'GitLab Token', severity: 'critical', recommendation: 'Revoke the GitLab token and create a new one'},
  {pattern: /\bnpm_([A-Za-z0-9]{36,})/g, type: 'npm Access Token', severity: 'critical', recommendation: 'Revoke the npm token and create a new one'},
  {pattern: /\bpypi-Ag(?:EIcHlwaS5vcmc|ENdGVzdC5weXBpLm9yZw)([\w-]{50,})/g, type: 'PyPI API Token', severity: 'critical', recommendation: 'Revoke the PyPI token and create a new one'},
  {pattern: /\bdo[opr]_v1_([a-f0-9]{64,})/g, type: 'DigitalOcean Token', severity: 'critical', recommendation: 'Revoke the DigitalOcean token and create a new one'},
  {pattern: /\bsbp_([a-z0-9]{40,})/g, type: 'Supabase Access Token', severity: 'critical', recommendation: 'Revoke the Supabase token and create a new one'},
  {pattern: /\bhf_([A-Za-z0-9]{34,})/g, type: 'Hugging Face Token', severity: 'critical', recommendation: 'Revoke the Hugging Face token and create a new one'},
  {pattern: /\bgsk_([A-Za-z0-9]{52,})/g, type: 'Groq API Key', severity: 'critical', recommendation: 'Revoke the Groq API key and create a new one'},
  {pattern: /\bsk-or-v1-([a-f0-9]{64,})/g, type: 'OpenRouter API Key', severity: 'critical', recommendation: 'Revoke the OpenRouter API key and create a new one'},
  {pattern: /\br8_([\w-]{37,})/g, type: 'Replicate API Token', severity: 'critical', recommendation: 'Revoke the Replicate token and create a new one'},
  {pattern: /\bpplx-([A-Za-z0-9]{48,})/g, type: 'Perplexity API Key', severity: 'critical', recommendation: 'Revoke the Perplexity API key and create a new one'},
  {pattern: /\bxai-(\w{80,})/g, type: 'xAI API Key', severity: 'critical', recommendation: 'Revoke the xAI API key and create a new one'},
  {pattern: /\blin_api_([A-Za-z0-9]{40,})/g, type: 'Linear API Key', severity: 'high', recommendation: 'Revoke the Linear API key and create a new one'},
  {
    pattern: /\bhttps:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/([A-Za-z0-9]{20,})/g,
    type: 'Slack Webhook URL', severity: 'high', recommendation: 'Remove the Slack webhook and create a new one',
  },
  {
    pattern: /\bhttps:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/\d{17,20}\/([\w-]{60,})/g,
    type: 'Discord Webhook URL', severity: 'high', recommendation: 'Delete the Discord webhook and create a new one',
  },
];
// Documentation placeholders such as `glpat-xxxxxxxxxxxxxxxxxxxx` repeat characters; random tokens stay above 3.
const MIN_SERVICE_TOKEN_ENTROPY = 3;
// Readable placeholders such as `glpat-your_personal_access_token`: one letter case, no digits.
const PLACEHOLDER_WORDS = /^(?:[a-z_-]+|[A-Z_-]+)$/;

// Keep credential digests out of the public SecretFinding shape and all serializers.
const secretDigests = new WeakMap<SecretFinding, Set<string>>();

export function secretDigestsFor(finding: SecretFinding): readonly string[] {
  return [...(secretDigests.get(finding) ?? [])];
}

export class SecretsDetector {
  /** Discover bounded working-tree inputs independently from language/LOC discovery. */
  async discoverFiles(
    repoPath: string = process.cwd(),
    onSkippedInput: () => void = () => {},
    reportOutputPath?: string,
    onExcludedDirectory: () => void = () => {}
  ): Promise<string[]> {
    let root: string;
    try {
      root = fs.realpathSync(repoPath);
      if (!fs.statSync(root).isDirectory()) {throw new Error('repository path is not a directory');}
    } catch {
      onSkippedInput();
      return [];
    }

    const files: string[] = [];
    const pending = [root];
    const scope = walkScope(root);
    while (pending.length > 0) {
      const directory = pending.pop()!;
      try {
        for (const entry of await fs.promises.readdir(directory, {withFileTypes: true})) {
          if (SECRET_IGNORED_DIRECTORIES.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) {
            onExcludedDirectory();
            continue;
          }
          try {
            const candidate = path.join(directory, entry.name);
            const stat = fs.lstatSync(candidate);
            if (stat.isSymbolicLink()) {onSkippedInput(); continue;}
            const real = fs.realpathSync(candidate);
            if (!isWithinRoot(root, real)) {onSkippedInput(); continue;}
            if (stat.isDirectory()) {
              if (isPythonVirtualEnvironment(real) || scope.skipsDirectory(real)) {onExcludedDirectory();}
              else {pending.push(real);}
            } else if (stat.isFile() && !isGuardScanReport(real, reportOutputPath)) {files.push(real);}
          } catch {onSkippedInput();}
        }
      } catch {onSkippedInput();}
    }
    return files.sort();
  }

  /**
   * Detect secrets in files
   */
  async detectInFiles(files: string[], onSkippedInput: () => void = () => {}): Promise<SecretFinding[]> {
    const findings: SecretFinding[] = [];

    for (const file of files) {
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) {continue;}
        if (stat.size > MAX_SECRET_FILE_BYTES) {
          findings.push(...await this.scanLargeFile(file));
          continue;
        }
        const raw = fs.readFileSync(file);
        if (raw.includes(0)) {continue;}
        const content = raw.toString('utf-8');
        const fileFindings = this.scanContent(file, content);
        findings.push(...fileFindings);
      } catch {
        onSkippedInput();
      }
    }

    return findings;
  }

  /**
   * Scan git history for secrets
   */
  async scanGitHistory(
    repoPath: string = process.cwd(),
    onSkippedInput: () => void = () => {}
  ): Promise<SecretFinding[]> {
    const findings: SecretFinding[] = [];

    try {
      const insideWorkTree = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: repoPath,
        encoding: 'utf-8',
      }).trim();
      if (insideWorkTree !== 'true') {return findings;}
    } catch (error: unknown) {
      const rawStderr = error && typeof error === 'object' && 'stderr' in error
        ? (error as {stderr?: unknown}).stderr
        : undefined;
      const stderr = typeof rawStderr === 'string'
        ? rawStderr
        : Buffer.isBuffer(rawStderr) ? rawStderr.toString('utf8') : '';
      if (!isOptionalHistoryUnavailable(error, stderr) && !/not a git repository/i.test(stderr)) {
        onSkippedInput();
      }
      return findings;
    }

    try {
      // Git history is an optional bounded tier; scanning the configured window
      // is complete coverage for this tier and must not degrade the working-tree scan.
      const commits = execFileSync('git', [
        'log',
        '--all',
        '--format=%H',
        `--max-count=${SECURITY_CONSTANTS.GIT_HISTORY_COMMIT_LIMIT}`,
      ], {
        cwd: repoPath,
        encoding: 'utf-8',
      }).split('\n').filter(Boolean);

      for (const commit of commits) {
        try {
          // Get diff for commit
          const diff = execFileSync('git', ['show', '--src-prefix=a/', '--dst-prefix=b/', '--end-of-options', commit], {
            cwd: repoPath,
            encoding: 'utf-8',
            maxBuffer: SECURITY_CONSTANTS.GIT_HISTORY_DIFF_MAX_BYTES,
          });

          const commitFindings = this.scanContent(`commit:${commit.substring(0, 8)}`, diff, true);
          const lines = commitFindings.length > 0 ? historyLines(diff) : [];
          for (const finding of commitFindings) {
            const history = lines[finding.line - 1];
            finding.history = finding.type === 'Private Key' && history && !history.added
              ? {...history, added: privateKeyBodyAdded(diff.split('\n'), lines, finding.line)} : history;
            findings.push(finding);
          }
        } catch {
          onSkippedInput();
        }
      }
    } catch {
      onSkippedInput();
    }

    return findings;
  }

  /** Scan text for secrets; `file` is reported as given, so pass a repository-relative path for index content. */
  scanContent(file: string, content: string, diffMarkers = false): SecretFinding[] {
    const findings: SecretFinding[] = [];
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      findings.push(...this.scanLine(file, lines[i], i + 1));
    }

    this.attachMarkerDigests(content, lines, findings, diffMarkers);
    return findings;
  }

  private attachMarkerDigests(content: string, lines: string[], findings: SecretFinding[], diffMarkers: boolean): void {
    const keys = findings.filter(finding => finding.type === 'Private Key');
    if (keys.length) {
      let line = 1;
      let offset = 0;
      let keyIndex = 0;
      for (const match of content.matchAll(diffMarkers ? DIFF_PRIVATE_KEY_BLOCK : PRIVATE_KEY_BLOCK)) {
        while (offset < match.index) {
          offset += lines[line - 1].length + 1;
          line++;
        }
        while (keys[keyIndex]?.line < line) {keyIndex++;}
        const key = keys[keyIndex];
        if (key?.line === line) {
          secretDigests.set(key, new Set([crypto.createHash('sha256').update((diffMarkers ? match[2].replace(/^[-+ ]/gm, '') : match[2]).replace(/\s/g, '')).digest('hex')]));
        }
      }
    }

    const accounts = findings.filter(finding => finding.type === 'GCP Service Account JSON');
    if (accounts.length !== 1) {return;}
    try {
      const account = JSON.parse(content) as {type?: unknown; private_key?: unknown} | null;
      if (account?.type === 'service_account' && typeof account.private_key === 'string' && account.private_key.trim()) {
        secretDigests.set(accounts[0], new Set([crypto.createHash('sha256').update(account.private_key).digest('hex')]));
      }
    } catch {/* Marker matches in non-JSON text cannot establish an account identity. */}
  }

  private scanLine(file: string, line: string, lineNum: number): SecretFinding[] {
    return [
      ...this.checkPatterns(file, line, lineNum),
      ...this.checkServiceTokens(file, line, lineNum),
      ...this.checkEntropy(file, line, lineNum),
    ];
  }

  /** Stream readable oversized text while bounding memory for minified single-line inputs. */
  private async scanLargeFile(file: string): Promise<SecretFinding[]> {
    const findings: SecretFinding[] = [];
    const seen = new Map<string, SecretFinding>();
    const decoder = new StringDecoder('utf8');
    const stream = fs.createReadStream(file, {highWaterMark: 64 * 1024});
    let pending = '';
    let lineNumber = 1;
    // Bounded multiline capture of a PEM block so its digest equals the small-file digest.
    let block: {type: string; line: number; body: string[]} | undefined;
    const trackBlock = (text: string, whole: boolean): void => {
      const begin = whole ? PRIVATE_KEY_BEGIN_LINE.exec(text) : null;
      if (block && whole && text.replace(/[ \t]+$/, '') === `-----END ${block.type}-----`) {
        const finding = findings.find(f => f.type === 'Private Key' && f.line === block!.line);
        if (finding && block.body.length) {
          secretDigests.set(finding, new Set([crypto.createHash('sha256').update(block.body.join('').replace(/\s/g, '')).digest('hex')]));
        }
        block = undefined;
      } else if (block && whole && PRIVATE_KEY_BODY_LINE.test(text) && block.body.length < MAX_PRIVATE_KEY_BODY_LINES) {
        block.body.push(text);
      } else {
        block = begin ? {type: begin[1], line: lineNumber, body: []} : undefined;
      }
    };
    const record = (fragment: string, whole = true): void => {
      const text = fragment.replace(/\r$/, '');
      trackBlock(text, whole);
      for (const finding of this.scanLine(file, text, lineNumber)) {
        const key = [finding.type, finding.line, finding.secret, finding.severity].join('\0');
        const existing = seen.get(key);
        if (existing) {
          const digests = secretDigests.get(existing);
          for (const digest of secretDigestsFor(finding)) {digests?.add(digest);}
          continue;
        }
        seen.set(key, finding);
        findings.push(finding);
      }
    };
    const drain = (): void => {
      for (;;) {
        const newline = pending.indexOf('\n');
        if (newline >= 0 && newline <= MAX_SECRET_LINE_FRAGMENT_CHARS) {
          record(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          lineNumber += 1;
          continue;
        }
        if (pending.length > MAX_SECRET_LINE_FRAGMENT_CHARS) {
          record(pending.slice(0, MAX_SECRET_LINE_FRAGMENT_CHARS), false);
          pending = pending.slice(MAX_SECRET_LINE_FRAGMENT_CHARS - SECRET_LINE_OVERLAP_CHARS);
          continue;
        }
        break;
      }
    };

    try {
      for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (chunk.includes(0)) {return [];}
        pending += decoder.write(chunk);
        drain();
      }
      pending += decoder.end();
      drain();
      if (pending) {record(pending);}
      return findings;
    } finally {
      stream.destroy();
    }
  }

  /**
   * Check for specific secret patterns
   */
  private checkPatterns(file: string, line: string, lineNum: number): SecretFinding[] {
    const findings: SecretFinding[] = [];

    const patterns = [
      // AWS Access Key
      {
        pattern: AWS_ACCESS_KEY_PATTERN,
        type: 'AWS Access Key',
        severity: 'critical' as const,
        recommendation: 'Rotate AWS credentials immediately and use AWS Secrets Manager',
      },
      // AWS Secret Key
      {
        pattern: /aws[_-]?secret[_-]?access[_-]?key['":\s]*[=:]\s*['"]([A-Za-z0-9/+=]{40})['"]/gi,
        type: 'AWS Secret Access Key',
        severity: 'critical' as const,
        recommendation: 'Rotate AWS credentials immediately and use AWS Secrets Manager',
      },
      // GitHub Token
      {
        pattern: /gh[pousr]_[A-Za-z0-9_]{36,}/g,
        type: 'GitHub Token',
        severity: 'critical' as const,
        recommendation: 'Revoke GitHub token and regenerate with minimal permissions',
      },
      // GitHub Classic Token
      {
        pattern: /ghp_[A-Za-z0-9]{36}/g,
        type: 'GitHub Personal Access Token',
        severity: 'critical' as const,
        recommendation: 'Revoke GitHub PAT immediately',
      },
      // Google API Key
      {
        pattern: /AIza[0-9A-Za-z\\-_]{35}/g,
        type: 'Google API Key',
        severity: 'high' as const,
        recommendation: 'Rotate Google API key and restrict API key usage',
      },
      // Google Cloud Service Account
      {
        pattern: /"type":\s*"service_account"/g,
        type: 'GCP Service Account JSON',
        severity: 'critical' as const,
        recommendation: 'Remove service account JSON and use workload identity',
      },
      // Azure Connection String
      {
        pattern: /DefaultEndpointsProtocol=https;AccountName=[^;]+;AccountKey=[A-Za-z0-9+/=]{88}/g,
        type: 'Azure Storage Connection String',
        severity: 'critical' as const,
        recommendation: 'Rotate Azure storage key immediately',
      },
      // Slack Token
      {
        pattern: /xox[baprs]-[0-9]{10,13}-[0-9]{10,13}-[a-zA-Z0-9]{24,32}/g,
        type: 'Slack Token',
        severity: 'high' as const,
        recommendation: 'Revoke Slack token and regenerate',
      },
      // Stripe API Key
      {
        pattern: /sk_live_[0-9a-zA-Z]{24,}/g,
        type: 'Stripe Live API Key',
        severity: 'critical' as const,
        recommendation: 'Rotate Stripe API key immediately',
      },
      // OpenAI API Key (legacy and project/service-account/admin formats). `(?<=^-)` accepts a
      // deleted line in a history diff, where `git show` prefixes the key with `-`.
      {
        pattern: /(?:(?<![A-Za-z0-9_-])|(?<=^-))sk-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])/g,
        type: 'OpenAI API Key',
        severity: 'critical' as const,
        recommendation: 'Revoke the OpenAI API key and create a new one',
      },
      {
        pattern: /(?:(?<![A-Za-z0-9_-])|(?<=^-))sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{48,}(?![A-Za-z0-9_-])/g,
        type: 'OpenAI Project API Key',
        severity: 'critical' as const,
        recommendation: 'Revoke the OpenAI API key and create a new one',
      },
      // Anthropic API Key
      {
        pattern: /(?:(?<![A-Za-z0-9_-])|(?<=^-))sk-ant-(?:api03|admin01)-[A-Za-z0-9_-]{93}AA(?![A-Za-z0-9_-])/g,
        type: 'Anthropic API Key',
        severity: 'critical' as const,
        recommendation: 'Revoke the Anthropic API key and create a new one',
      },
      // Private Key (RSA, SSH)
      {
        pattern: /-----BEGIN (RSA |OPENSSH |DSA |EC )?PRIVATE KEY-----/g,
        type: 'Private Key',
        severity: 'critical' as const,
        recommendation: 'Remove private key and regenerate keypair',
      },
      // JWT Token
      {
        pattern: /eyJ[A-Za-z0-9-_=]+\.eyJ[A-Za-z0-9-_=]+\.?[A-Za-z0-9-_.+/=]*/g,
        type: 'JWT Token',
        severity: 'medium' as const,
        recommendation: 'Review if this is a valid token, invalidate if leaked',
      },
      // Generic API Key patterns
      {
        pattern: /(api[_-]?key|apikey|api[_-]?secret|secret[_-]?key)['":\s]*[=:]\s*['"]([A-Za-z0-9\-_]{20,})['"]/gi,
        type: 'Generic API Key',
        severity: 'high' as const,
        recommendation: 'Move to environment variables or secret management',
      },
      // Database Connection String
      {
        pattern: /(mongodb|postgres|mysql|redis):\/\/[^:]+:[^@]+@[^/]+/gi,
        type: 'Database Connection String',
        severity: 'critical' as const,
        recommendation: 'Use environment variables for connection strings',
      },
      // Twilio API Key
      {
        pattern: /SK[a-z0-9]{32}/g,
        type: 'Twilio API Key',
        severity: 'high' as const,
        recommendation: 'Rotate Twilio credentials',
      },
      // SendGrid API Key
      {
        pattern: /SG\.[A-Za-z0-9\-_]{22}\.[A-Za-z0-9\-_]{43}/g,
        type: 'SendGrid API Key',
        severity: 'high' as const,
        recommendation: 'Rotate SendGrid API key',
      },
      // MailChimp API Key
      {
        pattern: /[a-f0-9]{32}-us[0-9]{1,2}/g,
        type: 'MailChimp API Key',
        severity: 'high' as const,
        recommendation: 'Rotate MailChimp API key',
      },
    ];

    for (const pattern of patterns) {
      const matches = line.matchAll(pattern.pattern);
      for (const match of matches) {
        findings.push(this.secretFinding({
          type: pattern.type,
          file,
          line: lineNum,
          entropy: this.calculateEntropy(match[0]),
          severity: pattern.severity,
          recommendation: pattern.recommendation,
        }, match[0], pattern.type === 'Generic API Key' ? match[2] : match[0]));
      }
    }

    return findings;
  }

  private checkServiceTokens(file: string, line: string, lineNum: number): SecretFinding[] {
    return SERVICE_TOKEN_PATTERNS.flatMap(({pattern, type, severity, recommendation}) =>
      [...line.matchAll(pattern)]
        .filter(match => this.calculateEntropy(match[1]) >= MIN_SERVICE_TOKEN_ENTROPY && !PLACEHOLDER_WORDS.test(match[1]))
        .map(match => this.secretFinding({
          type, file, line: lineNum, entropy: this.calculateEntropy(match[0]), severity, recommendation,
        }, match[0])));
  }

  /**
   * Check for high-entropy strings that might be secrets
   */
  private checkEntropy(file: string, line: string, lineNum: number): SecretFinding[] {
    const findings: SecretFinding[] = [];

    // Look for quoted strings or strings after = or :
    const stringPatterns = [
      /['"]([A-Za-z0-9+/=_-]{20,})['"]/g,
      /[=:]\s*([A-Za-z0-9+/=_-]{20,})/g,
    ];

    for (const pattern of stringPatterns) {
      const matches = line.matchAll(pattern);
      for (const match of matches) {
        const string = match[1];
        const entropy = this.calculateEntropy(string);

        if (entropy > SECURITY_CONSTANTS.HIGH_ENTROPY_THRESHOLD) {
          // Skip if it looks like a hash or known safe pattern
          if (this.isSafePattern(string)) {continue;}

          findings.push(this.secretFinding({
            type: 'High Entropy String',
            file,
            line: lineNum,
            entropy,
            severity: 'high',
            recommendation: 'Review if this is a secret - high entropy detected',
          }, string));
        } else if (entropy > SECURITY_CONSTANTS.MEDIUM_ENTROPY_THRESHOLD && string.length > 32) {
          if (this.isSafePattern(string)) {continue;}

          findings.push(this.secretFinding({
            type: 'Medium Entropy String',
            file,
            line: lineNum,
            entropy,
            severity: 'medium',
            recommendation: 'Review if this is sensitive data',
          }, string));
        }
      }
    }

    return findings;
  }

  /**
   * Calculate Shannon entropy of a string
   */
  private calculateEntropy(str: string): number {
    const len = str.length;
    const frequencies: Record<string, number> = {};

    // Count character frequencies
    for (const char of str) {
      frequencies[char] = (frequencies[char] || 0) + 1;
    }

    // Calculate entropy
    let entropy = 0;
    for (const freq of Object.values(frequencies)) {
      const p = freq / len;
      entropy -= p * Math.log2(p);
    }

    return entropy;
  }

  /**
   * Check if string matches safe patterns (hashes, UUIDs, etc.)
   */
  private isSafePattern(str: string): boolean {
    // UUID
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(str)) {return true;}

    // SHA-256 hash
    if (/^[a-f0-9]{64}$/i.test(str)) {return true;}

    // SHA-1 hash
    if (/^[a-f0-9]{40}$/i.test(str)) {return true;}

    // MD5 hash
    if (/^[a-f0-9]{32}$/i.test(str)) {return true;}

    // Subresource Integrity digest, as npm and pnpm lockfiles record package checksums
    if (/^sha(?:1|256|384|512)-[A-Za-z0-9+/]{20,}={0,2}$/.test(str)) {return true;}

    // npm lockfile package locations such as node_modules/jsonwebtoken/node_modules/ms
    if (/^node_modules\/[A-Za-z0-9@_/-]+$/.test(str)) {return true;}

    // Common safe strings
    const safeKeywords = ['localhost', 'example', 'test', 'demo', 'sample', 'placeholder'];
    if (safeKeywords.some(keyword => str.toLowerCase().includes(keyword))) {return true;}

    return false;
  }

  /**
   * Mask secret for display
   */
  private maskSecret(secret: string): string {
    if (secret.length <= 8) {return '***';}
    return secret.substring(0, SECURITY_CONSTANTS.SECRET_MASK_PREFIX_LENGTH) + '***' + secret.substring(secret.length - SECURITY_CONSTANTS.SECRET_MASK_SUFFIX_LENGTH);
  }

  private secretFinding(details: Omit<SecretFinding, 'secret'>, raw: string, value = raw): SecretFinding {
    // Retain the existing enumerable property order for direct SecretFinding readers.
    const {type, file, line, entropy, severity, recommendation} = details;
    const finding = {type, file, line, secret: this.maskSecret(raw), entropy, severity, recommendation};
    if (type !== 'Private Key' && type !== 'GCP Service Account JSON') {
      secretDigests.set(finding, new Set([crypto.createHash('sha256').update(value).digest('hex')]));
    }
    return finding;
  }
}

function isOptionalHistoryUnavailable(error: unknown, stderr: string): boolean {
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as {code?: unknown}).code)
    : '';
  return code === 'ENOENT' || /dubious ownership|safe\.directory/i.test(stderr);
}

export const secretsDetector = new SecretsDetector();
