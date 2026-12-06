// Scans source for OWASP Top 10 style vulnerabilities such as injection and unsafe command execution.
import * as fs from 'fs';
import * as path from 'path';
import { Finding } from '../utils/reporter';
import { isPythonVirtualEnvironment, SCAN_IGNORED_DIRECTORY_NAMES, walkScope } from './scan-ignored-directories';
import { executableView } from './source-analysis';

const LINE_BREAK = /[\r\n\u2028\u2029]/;

/**
 * Linear-time equivalent of the regex `p1.*p2.*...pn`: the pieces must occur in order and each gap
 * must hold no `stop` character (default: the line terminators `.` does not cross, so a gap of
 * `[^)]*` is `stop = /\)/`). Pieces must have a fixed shape (no `.*`/nested quantifiers) so the
 * earliest match of each is the best one. Nested backtracking made the plain regexes quadratic or
 * worse on long single-line (minified) files.
 */
export function chain(pieces: RegExp[], stop: RegExp = LINE_BREAK): { test(line: string): boolean } {
  const globals = [...pieces, stop].map((p) => new RegExp(p.source, p.flags.replace(/[gy]/g, '') + 'g'));
  const stopIndex = pieces.length;
  return {
    test(line: string): boolean {
      // The leftmost match from `from` is also the leftmost match from any later point up to its start.
      const memo: Array<{ from: number; m: RegExpExecArray | null } | undefined> = [];
      const find = (k: number, from: number): RegExpExecArray | null => {
        const hit = memo[k];
        if (hit && hit.from <= from && (!hit.m || from <= hit.m.index)) {return hit.m;}
        globals[k].lastIndex = from;
        const m = globals[k].exec(line);
        memo[k] = { from, m };
        return m;
      };
      const rest = (k: number, from: number): boolean => {
        if (k === pieces.length) {return true;}
        const end = find(stopIndex, from);
        const m = find(k, from);
        return !!m && m.index <= (end ? end.index : line.length) && rest(k + 1, m.index + m[0].length);
      };
      for (let from = 0; ; ) {
        const first = find(0, from);
        if (!first) {return false;}
        if (rest(1, first.index + first[0].length)) {return true;}
        from = first.index + 1;
      }
    },
  };
}

export const SQL_CONCAT = chain([/SELECT|INSERT|UPDATE|DELETE|DROP|CREATE/, /\+/]);
export const SQL_TEMPLATE = chain([/\$\{/, /\}/, /FROM/]);
export const NOSQL_OPERATOR = chain([/(find|findOne|update|remove)\s*\(/, /\$/]);
// A shell call is exec/spawn/system/popen and `(`. In JS/TS a call on another receiver is not one (`regex.exec(…)`,
// `db.exec(…)`), so there only bare calls and child_process or shelljs receivers count. Java `rt.exec(…)`,
// PHP `shell_exec(…)` and Python `os.system(…)` still match the general form. An optional call (`exec?.(…)`) counts.
// `Bun.spawn(…)` needs no import.
const JS_SHELL_RECEIVER = String.raw`(?:(?<![\w$.])|\b(?:child_process|childProcess|cp|shell|Bun)\.)`;
const shellCall = (verbs: string, js: boolean): RegExp =>
  new RegExp(`${js ? JS_SHELL_RECEIVER : ''}(?:${verbs})\\s*(?:\\?\\.\\s*)?\\(`);
const SHELL_VERBS = 'exec|execSync|spawn|spawnSync|system|popen';
export const COMMAND_CONCAT = chain([shellCall(SHELL_VERBS, false), /\+/]);
// A template literal counts only as an argument after a shell call, not anywhere on the line.
export const COMMAND_TEMPLATE = chain([shellCall(SHELL_VERBS, false), /`/, /\$\{/]);
export const JS_COMMAND_CONCAT = chain([shellCall(SHELL_VERBS, true), /\+/]);
export const JS_COMMAND_TEMPLATE = chain([shellCall(SHELL_VERBS, true), /`/, /\$\{/]);
// A shell call's opening parenthesis, to read on when the call is not closed on its line.
const SHELL_CALL_OPEN = new RegExp(`\\b(?:${SHELL_VERBS})\\s*(?:\\?\\.\\s*)?\\(`);
const parenBalance = (text: string): number => (text.match(/\(/g)?.length ?? 0) - (text.match(/\)/g)?.length ?? 0);
const SHELL_CALLS = [new RegExp(shellCall(SHELL_VERBS, false).source, 'g'), new RegExp(shellCall(SHELL_VERBS, true).source, 'g')];
const SPAWN_OR_EXEC = [shellCall('spawn|exec', false), shellCall('spawn|exec', true)];
const EXEC_CALL = [shellCall('exec', false), shellCall('exec', true)];
// Module specifiers: `from '…'`, `require('…')`, `import('…')`, `import '…'`, in the code view (bodies blanked) or a raw
// fallback (bodies kept). Only a complete specifier, the whole argument or statement: `require('../plugins/' + name)`,
// `require('../plugins/'.concat(name))` and a template with `${…}` build a runtime path and stay findings.
const MODULE_SPECIFIER =
  /(?:\bfrom|\brequire\s*\(|\bimport(?:\s*\()?)\s*((['"])[^'"\n]{0,500}\2|`[^`$\n]{0,500}`)(?=\s*(?:[),;]|\/[/*]|with\b|assert\b|$))/g;
// A fixed path under the module's own directory, in the code view: every argument after the anchor is a string literal.
// `path.join(__dirname, '../uploads', req.query.path)` has a dynamic part and stays a finding.
const MODULE_ANCHORED_PATH = /\bpath\.(?:join|resolve)\(\s*(?:__dirname|__filename|import\.meta\.dirname)(?:\s*,\s*(['"`])\s*\1)*\s*\)/g;
export const ARRAY_WITH_IDENTIFIER = chain([/\[/, /[a-zA-Z_$]/, /\]/]);
export const LDAP_FILTER_CONCAT = chain([/ldap/, /filter/, /\+/]);
const FILE_OP = /(readFile|writeFile|readFileSync|writeFileSync|open|createReadStream|createWriteStream)\s*\(/;
export const FILE_OP_CONCAT = chain([FILE_OP, /\+/], /\)/);
export const FILE_OP_FILENAME = chain([new RegExp(FILE_OP.source, 'i'), /filename|path/i], /\)/);
export const WEAK_KEY_LITERAL = chain([/encrypt|cipher|aes/i, /key/i, /=/, /['"][^'"]{16,}['"]/]);
export const SHORT_PASSWORD_LENGTH = chain([/password/i, /length/i, /</, /6/]);
export const SHORT_PASSWORD_QUANTIFIER = chain([/password/i, /\{1,5\}/]);
export const CORS_HEADER_WILDCARD = chain([/Access-Control-Allow-Origin/, /\*/]);
export const CORS_ORIGIN_WILDCARD = chain([/origin/, /['"]\*['"]/]);
export const CORS_CALL_WILDCARD = chain([/cors\(/, /origin/, /\*/]);
export const INSECURE_COOKIE = chain([/session/i, /cookie/i, /secure/i, /false/i]);
export const HTTPONLY_FALSE = chain([/httpOnly/i, /false/i]);
export const WEAK_SESSION_ID = chain([/sessionId/, /=/, /Math\.random/]);
export const WEAK_TOKEN = chain([/token/, /=/, /Date\.now/]);
export const JSON_DECODE_ASSOC = chain([/json_decode/i, /assoc/i]);
export const JSON_PARSE_USER_INPUT = chain([/JSON\.parse\s*\(/, /req\.|input|params/]);
export const EXTERNAL_SCRIPT = chain([/<script/, /src=["']https?:\/\//]);
export const CREDIT_CARD = chain([/credit/i, /card/i]);
export const SSRF_FETCH = chain([/(fetch|axios|request|http\.get)\s*\(/i, /req\./i]);
export const SSRF_GET_PARAMS = chain([/\.get\(/i, /params\./i]);
export const SSRF_NEW_URL = chain([/new URL\(/i, /req\./i]);
export const SSRF_URL_PARSE = chain([/URL\.parse\(/i, /params/i]);

/**
 * OWASP Top 10 2021 Scanner
 * Covers all 10 categories with pattern-based detection
 */
export class OwaspScanner {
  /**
   * Scan repository for OWASP Top 10 vulnerabilities
   */
  async scan(repoPath: string = process.cwd(), onSkippedInput: () => void = () => {}): Promise<Finding[]> {
    const findings: Finding[] = [];
    const files = this.findCodeFiles(repoPath, onSkippedInput);

    for (const file of files) {
      try {
        const content = fs.readFileSync(file, 'utf-8');
        const language = this.detectLanguage(file);
        findings.push(...this.scanFile(file, content, language));
      } catch {
        onSkippedInput();
      }
    }

    return findings;
  }

  /**
   * Find code files to scan
   */
  private findCodeFiles(dir: string, onSkippedInput: () => void): string[] {
    const files: string[] = [];

    const scope = walkScope(dir);
    const search = (currentDir: string, depth: number) => {
      try {
        const items = fs.readdirSync(currentDir);
        for (const item of items) {
          if (SCAN_IGNORED_DIRECTORY_NAMES.has(item)) {continue;}

          const fullPath = path.join(currentDir, item);
          const stat = fs.lstatSync(fullPath);

          if (stat.isSymbolicLink()) {
            if (this.isCodeFile(item) || isDirectorySymlink(fullPath)) {onSkippedInput();}
            continue;
          }

          if (stat.isDirectory()) {
            if (isPythonVirtualEnvironment(fullPath) || scope.skipsDirectory(fullPath)) {continue;}
            search(fullPath, depth + 1);
          } else if (this.isCodeFile(item)) {
            files.push(fullPath);
          }
        }
      } catch {
        onSkippedInput();
      }
    };

    search(dir, 0);
    return files;
  }

  /**
   * Check if file is a code file
   */
  private isCodeFile(filename: string): boolean {
    const extensions = ['.js', '.ts', '.py', '.go', '.java', '.rb', '.php'];
    return extensions.some(ext => filename.endsWith(ext));
  }

  /**
   * Detect programming language
   */
  private detectLanguage(file: string): string {
    const ext = path.extname(file);
    const langMap: Record<string, string> = {
      '.js': 'javascript',
      '.ts': 'typescript',
      '.py': 'python',
      '.go': 'go',
      '.java': 'java',
      '.rb': 'ruby',
      '.php': 'php',
    };
    return langMap[ext] || 'unknown';
  }

  /**
   * Scan file content for OWASP Top 10 vulnerabilities
   */
  scanFile(filePath: string, content: string, language: string): Finding[] {
    const findings: Finding[] = [];
    const lines = content.split('\n');
    // Comments and string/regex bodies blanked, for rules that must match code (same line count as `lines`).
    const codeLines = executableView(content, filePath).split('\n');
    // In JS/TS, `x.exec(…)` is RegExp.prototype.exec unless the file loads a process API; then any receiver counts
    // (`proc.exec(…)`, `require('child_process').exec(…)`).
    const receiverRule = (language === 'javascript' || language === 'typescript') &&
      !/\b(?:child_process|shelljs)\b/.test(content) ? 1 : 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const code = codeLines[i] ?? line;
      const lineNum = i + 1;

      // A01: Broken Access Control
      findings.push(...this.checkAccessControl(line, code, filePath, lineNum, language, lines, i));

      // A02: Cryptographic Failures
      findings.push(...this.checkCryptography(line, filePath, lineNum, language, lines, i));

      // A03: Injection
      // A shell call not closed on its line (`exec(` or `exec(prefix` then more argument lines) is checked with its
      // argument lines, up to the line that closes it (at most 8; blank and comment lines included).
      let callCode = code;
      const call = SHELL_CALL_OPEN.exec(code);
      let depth = call ? parenBalance(code.slice(call.index)) : 0;
      if (depth > 0) {
        const joined = [code];
        for (let k = i + 1; k < codeLines.length && k <= i + 8 && depth > 0; k++) {
          joined.push(codeLines[k]);
          depth += parenBalance(codeLines[k]);
        }
        callCode = joined.join(' ');
      }
      findings.push(...this.checkInjection(line, callCode, filePath, lineNum, receiverRule, language === 'php'));

      // A04: Insecure Design
      findings.push(...this.checkInsecureDesign(line, filePath, lineNum, language));

      // A05: Security Misconfiguration
      findings.push(...this.checkMisconfiguration(line, filePath, lineNum, language));

      // A06: Vulnerable and Outdated Components (handled by dependency scanner)

      // A07: Identification and Authentication Failures
      findings.push(...this.checkAuthentication(line, filePath, lineNum, language));

      // A08: Software and Data Integrity Failures
      findings.push(...this.checkIntegrity(line, code, filePath, lineNum, language));

      // A09: Security Logging and Monitoring Failures
      findings.push(...this.checkLogging(line, filePath, lineNum, language));

      // A10: Server-Side Request Forgery (SSRF)
      findings.push(...this.checkSSRF(line, filePath, lineNum, language));
    }

    return findings;
  }

  /**
   * A01: Broken Access Control
   */
  private checkAccessControl(line: string, code: string, file: string, lineNum: number, language: string, lines?: string[], lineIndex?: number): Finding[] {
    const findings: Finding[] = [];

    // Path concatenation with user input (filename, path variables)
    // Match file operations with string concatenation, but exclude sanitized paths
    // Check if path is sanitized using path.basename, path.join, path.resolve, path.normalize
    // Look at current line and previous lines for sanitization
    const contextLines: string[] = [];
    if (lines && lineIndex !== undefined) {
      // Check current line and up to 3 previous lines
      for (let j = Math.max(0, lineIndex - 3); j <= lineIndex; j++) {
        contextLines.push(lines[j]);
      }
    } else {
      contextLines.push(line);
    }
    const context = contextLines.join('\n');
    
    const isSanitized = /path\.(basename|join|resolve|normalize)/.test(context) ||
                        /path\.basename\(/.test(context) ||
                        /path\.join\(/.test(context) ||
                        /path\.resolve\(/.test(context) ||
                        /path\.normalize\(/.test(context);
    
    // One path-traversal finding per line: the first matcher that applies, most specific first.
    if (!isSanitized && FILE_OP_CONCAT.test(line)) {
      findings.push({
        severity: 'high',
        category: 'path-traversal',
        file,
        line: lineNum,
        description: 'File operation with user-controlled path - potential path traversal',
        suggestion: 'Validate and sanitize file paths, use path.join() and restrict to allowed directories',
      });
    } else if (!isSanitized && FILE_OP_FILENAME.test(line) && /\+/.test(line)) {
      // "path" counts only inside the file operation's arguments, not anywhere on the line.
      findings.push({
        severity: 'high',
        category: 'path-traversal',
        file,
        line: lineNum,
        description: 'File operation with filename/path variable - potential path traversal',
        suggestion: 'Validate and sanitize file paths, use path.join() and restrict to allowed directories',
      });
    } else if (/\.\.\/|\.\.\\/.test(line)) {
      // A `../` that names a source module (`import … from '../x'`, `require('../x')`), or sits in a fixed path built
      // from the module's own directory, is not a runtime path. Only those spans are removed, not the whole line.
      const runtimeText = withoutSpans(withoutModuleSpecifiers(line, code), code, MODULE_ANCHORED_PATH);
      if (/\.\.\/|\.\.\\/.test(runtimeText) && /file|path|dir|read|write/i.test(runtimeText)) {
        findings.push({
          severity: 'high',
          category: 'path-traversal',
          file,
          line: lineNum,
          description: 'Potential path traversal vulnerability',
          suggestion: 'Validate and sanitize file paths, use allowlist',
        });
      }
    }

    // Insecure direct object references
    if (/\?id=|\&id=|\/id\/|\[id\]/.test(line) && !/parseInt|Number|validate/.test(line)) {
      findings.push({
        severity: 'medium',
        category: 'OWASP A01 - Broken Access Control',
        file,
        line: lineNum,
        description: 'Potential insecure direct object reference',
        suggestion: 'Implement proper authorization checks',
      });
    }

    // Missing authorization checks
    if (language.match(/JavaScript|TypeScript/) && /req\.params|req\.query/.test(line)) {
      if (!/auth|permission|role|can/.test(line.toLowerCase())) {
        findings.push({
          severity: 'medium',
          category: 'OWASP A01 - Broken Access Control',
          file,
          line: lineNum,
          description: 'Request parameter access without authorization check',
          suggestion: 'Add authorization middleware or checks',
        });
      }
    }

    return findings;
  }

  /**
   * A02: Cryptographic Failures
   */
  private checkCryptography(line: string, file: string, lineNum: number, language: string, lines?: string[], lineIndex?: number): Finding[] {
    const findings: Finding[] = [];

    // Weak hashing algorithms
    if (/\bmd5\b/i.test(line)) {
      findings.push({
        severity: 'high',
        category: 'weak-cryptography',
        file,
        line: lineNum,
        description: 'MD5 is cryptographically broken',
        suggestion: 'Use SHA-256 or stronger hashing algorithm',
      });
    }
    if (/\bsha1\b/i.test(line)) {
      findings.push({
        severity: 'high',
        category: 'weak-cryptography',
        file,
        line: lineNum,
        description: 'Weak cryptographic algorithm (MD5/SHA1)',
        suggestion: 'Use SHA-256, SHA-3, or bcrypt for hashing',
      });
    }

    // Hardcoded encryption keys
    if (WEAK_KEY_LITERAL.test(line)) {
      findings.push({
        severity: 'critical',
        category: 'OWASP A02 - Cryptographic Failures',
        file,
        line: lineNum,
        description: 'Hardcoded encryption key detected',
        suggestion: 'Use secure key management system',
      });
    }

    // Insecure random for security
    // Check current line and next few lines for context
    if (/Math\.random\(\)/.test(line)) {
      const contextLines = [line];
      if (lines && lineIndex !== undefined) {
        if (lines[lineIndex + 1]) {contextLines.push(lines[lineIndex + 1]);}
        if (lines[lineIndex + 2]) {contextLines.push(lines[lineIndex + 2]);}
        // Also check previous lines for function name
        if (lineIndex > 0 && lines[lineIndex - 1]) {contextLines.push(lines[lineIndex - 1]);}
        if (lineIndex > 1 && lines[lineIndex - 2]) {contextLines.push(lines[lineIndex - 2]);}
      }
      const context = contextLines.join(' ');
      
      if (/(token|session|password|key|id|secret|generateToken|generateId|generateSecret)/i.test(context) ||
          /function\s+\w*(token|id|secret|session|key)/i.test(context)) {
        findings.push({
          severity: 'high',
          category: 'insecure-random',
          file,
          line: lineNum,
          description: 'Insecure random used for security-sensitive operation',
          suggestion: 'Use crypto.randomBytes() or equivalent',
        });
      }
    }

    return findings;
  }

  /**
   * A03: Injection
   */
  private checkInjection(
    line: string, code: string, file: string, lineNum: number, receiverRule: 0 | 1, php = false
  ): Finding[] {
    const findings: Finding[] = [];

    // SQL Injection
    if (SQL_CONCAT.test(line) || SQL_TEMPLATE.test(line)) {
      findings.push({
        severity: 'high',
        category: 'sql-injection',
        file,
        line: lineNum,
        description: 'Potential SQL injection via string concatenation',
        suggestion: 'Use parameterized queries or ORM',
      });
    }

    // NoSQL Injection
    if (NOSQL_OPERATOR.test(line)) {
      findings.push({
        severity: 'high',
        category: 'OWASP A03 - Injection',
        file,
        line: lineNum,
        description: 'Potential NoSQL injection',
        suggestion: 'Validate and sanitize input, use ORM methods',
      });
    }

    // Command Injection: matched on the code view, so a shell call quoted in a string, regex or comment does not count.
    const js = receiverRule;
    const shellCallConcat = js ? JS_COMMAND_CONCAT : COMMAND_CONCAT;
    const shellCallTemplate = js ? JS_COMMAND_TEMPLATE : COMMAND_TEMPLATE;
    if ((php && phpBacktickInterpolates(code)) ||
        ((shellCallConcat.test(code) || shellCallTemplate.test(code)) && shellArgumentsBuildCommand(code, js))) {
      const severity = EXEC_CALL[js].test(code) ? 'critical' : 'medium';
      findings.push({
        severity,
        category: 'command-injection',
        file,
        line: lineNum,
        description: 'Potential command injection',
        suggestion: 'Avoid shell execution, use safe APIs',
      });
    }
    // Also flag spawn/exec with user input variables (even if using array syntax)
    // Match spawn/exec with variables in arguments
    if (SPAWN_OR_EXEC[js].test(code)) {
      // Check if line contains a variable (identifier) that's not a string literal
      // Simple heuristic: if it has brackets with a variable inside, or comma-separated args with variables
      const hasVariableArg = ARRAY_WITH_IDENTIFIER.test(code) || // Array with variable
                            /,\s*[a-zA-Z_$][a-zA-Z0-9_$]*/.test(code); // Comma followed by variable

      // Don't flag if it's just hardcoded strings: spawn('cmd', ['arg'])
      const isHardcodedOnly = /(spawn|exec)\s*\(['"][^'"]*['"],\s*\[['"][^'"]*['"]\]/.test(code);

      if (hasVariableArg && !isHardcodedOnly) {
        const severity = EXEC_CALL[js].test(code) ? 'critical' : 'medium';
        findings.push({
          severity,
          category: 'command-injection',
          file,
          line: lineNum,
          description: 'Command execution with variable input - review for injection risk',
          suggestion: 'Validate and sanitize input, prefer whitelisting',
        });
      }
    }

    // LDAP Injection
    if (LDAP_FILTER_CONCAT.test(line.toLowerCase())) {
      findings.push({
        severity: 'high',
        category: 'OWASP A03 - Injection',
        file,
        line: lineNum,
        description: 'Potential LDAP injection',
        suggestion: 'Use parameterized LDAP queries',
      });
    }

    // XPath Injection
    if (/xpath|xquery/i.test(line) && /\+|\$\{/.test(line)) {
      findings.push({
        severity: 'high',
        category: 'OWASP A03 - Injection',
        file,
        line: lineNum,
        description: 'Potential XPath injection',
        suggestion: 'Use parameterized XPath queries',
      });
    }

    // XML External Entity (XXE)
    if (/XMLHttpRequest|DOMParser|parseXML/i.test(line) && !/disableExternalEntities|noent/i.test(line)) {
      findings.push({
        severity: 'high',
        category: 'OWASP A03 - Injection',
        file,
        line: lineNum,
        description: 'XML parsing without XXE protection',
        suggestion: 'Disable external entity processing',
      });
    }

    // XSS (Cross-Site Scripting), in code only: the words in a description string or regex are not a sink, but a
    // quoted key or subscript that names one is (`{"dangerouslySetInnerHTML": …}`, `el['innerHTML'] = …`).
    if (/\.innerHTML\s*=/.test(code) || /dangerouslySetInnerHTML/.test(code) || quotedSinkKey(line, code)) {
      findings.push({
        severity: 'high',
        category: 'xss',
        file,
        line: lineNum,
        description: 'Potential XSS vulnerability via innerHTML or dangerouslySetInnerHTML',
        suggestion: 'Use textContent or sanitize HTML input',
      });
    }

    return findings;
  }

  /**
   * A04: Insecure Design
   */
  private checkInsecureDesign(line: string, file: string, lineNum: number, language: string): Finding[] {
    const findings: Finding[] = [];

    // No rate limiting
    if (/app\.(post|get|put|delete)\(/i.test(line) && !/rateLimit|throttle/i.test(line)) {
      findings.push({
        severity: 'medium',
        category: 'OWASP A04 - Insecure Design',
        file,
        line: lineNum,
        description: 'API endpoint without rate limiting',
        suggestion: 'Implement rate limiting to prevent abuse',
      });
    }

    // Insufficient password requirements
    if (SHORT_PASSWORD_LENGTH.test(line) || SHORT_PASSWORD_QUANTIFIER.test(line)) {
      findings.push({
        severity: 'medium',
        category: 'OWASP A04 - Insecure Design',
        file,
        line: lineNum,
        description: 'Weak password requirements',
        suggestion: 'Require minimum 8 characters with complexity',
      });
    }

    return findings;
  }

  /**
   * A05: Security Misconfiguration
   */
  private checkMisconfiguration(line: string, file: string, lineNum: number, language: string): Finding[] {
    const findings: Finding[] = [];

    // Debug mode enabled
    if (/DEBUG\s*=\s*[Tt]rue|app\.debug\s*=\s*true/i.test(line)) {
      findings.push({
        severity: 'high',
        category: 'OWASP A05 - Security Misconfiguration',
        file,
        line: lineNum,
        description: 'Debug mode enabled',
        suggestion: 'Disable debug mode in production',
      });
    }

    // CORS misconfiguration
    if (CORS_HEADER_WILDCARD.test(line) || CORS_ORIGIN_WILDCARD.test(line) || CORS_CALL_WILDCARD.test(line)) {
      findings.push({
        severity: 'medium',
        category: 'cors-misconfiguration',
        file,
        line: lineNum,
        description: 'CORS allows all origins (*)',
        suggestion: 'Restrict CORS to specific trusted origins',
      });
    }

    // Missing security headers
    if (/express\(\)|app\s*=/.test(line) && !/helmet|securityHeaders/.test(line)) {
      findings.push({
        severity: 'medium',
        category: 'OWASP A05 - Security Misconfiguration',
        file,
        line: lineNum,
        description: 'Missing security headers middleware',
        suggestion: 'Use helmet.js or equivalent for security headers',
      });
    }

    return findings;
  }

  /**
   * A07: Identification and Authentication Failures
   */
  private checkAuthentication(line: string, file: string, lineNum: number, language: string): Finding[] {
    const findings: Finding[] = [];

    // Missing authentication middleware on routes
    if (/app\.(get|post|put|delete|patch)\s*\(['"]\/admin|['"]\/api\/admin/i.test(line)) {
      // Check if next line or same line has auth middleware
      if (!/auth|authenticate|authorize|middleware|requireAuth/i.test(line)) {
        findings.push({
          severity: 'high',
          category: 'missing-authentication',
          file,
          line: lineNum,
          description: 'Admin route without authentication middleware',
          suggestion: 'Add authentication middleware before handling requests',
        });
      }
    }

    // Weak session management
    if (INSECURE_COOKIE.test(line) || HTTPONLY_FALSE.test(line)) {
      findings.push({
        severity: 'high',
        category: 'OWASP A07 - Authentication Failures',
        file,
        line: lineNum,
        description: 'Insecure session cookie configuration',
        suggestion: 'Enable secure and httpOnly flags for cookies',
      });
    }

    // No password hashing
    if (/password\s*===?\s*req\.|password\s*===?\s*input/.test(line)) {
      findings.push({
        severity: 'critical',
        category: 'OWASP A07 - Authentication Failures',
        file,
        line: lineNum,
        description: 'Plain text password comparison',
        suggestion: 'Use bcrypt or similar for password hashing',
      });
    }

    // Predictable session IDs
    if (WEAK_SESSION_ID.test(line) || WEAK_TOKEN.test(line)) {
      findings.push({
        severity: 'high',
        category: 'OWASP A07 - Authentication Failures',
        file,
        line: lineNum,
        description: 'Predictable session ID generation',
        suggestion: 'Use cryptographically secure random generation',
      });
    }

    return findings;
  }

  /**
   * A08: Software and Data Integrity Failures
   */
  private checkIntegrity(line: string, code: string, file: string, lineNum: number, language: string): Finding[] {
    const findings: Finding[] = [];

    // Insecure deserialization
    if (/pickle\.loads|yaml\.load|unserialize/i.test(line) || JSON_DECODE_ASSOC.test(line)) {
      findings.push({
        severity: 'high',
        category: 'OWASP A08 - Integrity Failures',
        file,
        line: lineNum,
        description: 'Insecure deserialization',
        suggestion: 'Validate data before deserialization, use safe loaders',
      });
    }

    // Unsafe JSON.parse with user input
    if (JSON_PARSE_USER_INPUT.test(line)) {
      findings.push({
        severity: 'high',
        category: 'dangerous-function',
        file,
        line: lineNum,
        description: 'Unsafe JSON.parse with user input',
        suggestion: 'Validate JSON structure before parsing',
      });
    }

    // eval() usage, in code only: "eval()" in a comment, string or regex is not a call.
    if (/\beval\s*\(/.test(code)) {
      findings.push({
        severity: 'critical',
        category: 'dangerous-function',
        file,
        line: lineNum,
        description: 'Use of eval() is dangerous',
        suggestion: 'Avoid eval(), use safer alternatives',
      });
    }

    // Missing integrity checks
    if (EXTERNAL_SCRIPT.test(line) && !/integrity=/.test(line)) {
      findings.push({
        severity: 'medium',
        category: 'OWASP A08 - Integrity Failures',
        file,
        line: lineNum,
        description: 'External script without SRI integrity check',
        suggestion: 'Add integrity attribute with hash',
      });
    }

    return findings;
  }

  /**
   * A09: Security Logging and Monitoring Failures
   */
  private checkLogging(line: string, file: string, lineNum: number, language: string): Finding[] {
    const findings: Finding[] = [];

    // Sensitive data in logs
    if (/console\.log|logger|log\.info/.test(line) && (/(password|token|secret|ssn)/i.test(line) || CREDIT_CARD.test(line))) {
      findings.push({
        severity: 'high',
        category: 'OWASP A09 - Logging Failures',
        file,
        line: lineNum,
        description: 'Sensitive data may be logged',
        suggestion: 'Sanitize logs, never log passwords or secrets',
      });
    }

    // Missing error logging
    if (/catch\s*\(/.test(line) && !/log|logger/.test(line)) {
      findings.push({
        severity: 'low',
        category: 'OWASP A09 - Logging Failures',
        file,
        line: lineNum,
        description: 'Error caught but not logged',
        suggestion: 'Log errors for monitoring and debugging',
      });
    }

    return findings;
  }

  /**
   * A10: Server-Side Request Forgery (SSRF)
   */
  private checkSSRF(line: string, file: string, lineNum: number, language: string): Finding[] {
    const findings: Finding[] = [];

    // User-controlled URLs
    if (SSRF_FETCH.test(line) || SSRF_GET_PARAMS.test(line)) {
      findings.push({
        severity: 'high',
        category: 'OWASP A10 - SSRF',
        file,
        line: lineNum,
        description: 'Potential SSRF with user-controlled URL',
        suggestion: 'Validate and whitelist allowed domains',
      });
    }

    // URL parsing without validation
    if (SSRF_NEW_URL.test(line) || SSRF_URL_PARSE.test(line)) {
      findings.push({
        severity: 'medium',
        category: 'OWASP A10 - SSRF',
        file,
        line: lineNum,
        description: 'URL parsing with user input',
        suggestion: 'Validate URLs against whitelist',
      });
    }

    return findings;
  }
}

/**
 * Some shell call's command arguments build the command: a `+` or a `${…}` template in them, so
 * `exec('status'); log(`${x}`)` and `execSync('git status', {maxBuffer: 1024 + 1024})` do not count. The command is the
 * first argument (`spawn` also takes its argument list). Quote-aware, so a `)` inside a string (raw view) does not end
 * the call; an unclosed call runs to the end of `code`. Linear: a call nested in one already read is skipped.
 */
function shellArgumentsBuildCommand(code: string, js: 0 | 1): boolean {
  let end = 0;
  for (const call of code.matchAll(SHELL_CALLS[js])) {
    let i = call.index + call[0].length;
    if (i <= end) {continue;}
    const commandArguments = /spawn/.test(call[0]) ? 2 : 1;
    let argument = 1;
    let depth = 1;
    let nest = 0; // `[`/`{` depth, so a comma inside `['-c', cmd]` does not end an argument
    let quote = '';
    for (; i < code.length && depth > 0; i++) {
      const ch = code[i];
      if (quote) {
        if (ch === '\\') {
          i++;
        } else if (ch === quote) {
          quote = '';
        } else if (quote === '`' && ch === '$' && code[i + 1] === '{') {
          return true;
        }
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '+') {
        return true;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
      } else if (ch === '[' || ch === '{') {
        nest++;
      } else if (ch === ']' || ch === '}') {
        nest--;
      } else if (ch === ',' && depth === 1 && nest === 0 && ++argument > commandArguments) {
        break; // options and callbacks after the command
      }
    }
    end = i;
  }
  return false;
}

/**
 * PHP's backtick operator runs its text through a shell and interpolates variables: a `$` inside a backtick span that is
 * not in a string or comment. A MySQL identifier quoted with backticks inside an SQL string is string text, not the
 * operator. One pass.
 */
function phpBacktickInterpolates(line: string): boolean {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = '';
      } else if (quote === '`' && ch === '$') {
        return true;
      }
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '/' && line[i + 1] === '*') {
      // A block comment that closes on the line is skipped; one that runs on hides the rest.
      const close = line.indexOf('*/', i + 2);
      if (close < 0) {return false;}
      i = close + 1;
    } else if (ch === '#' || (ch === '/' && line[i + 1] === '/')) {
      return false;
    }
  }
  return false;
}

const QUOTED_SINK_KEY = /(['"])dangerouslySetInnerHTML\1\s*:|\[\s*(['"])innerHTML\2\s*\]\s*=(?!=)/g;

/** A quoted HTML-sink key or subscript in `line` whose quote is a string delimiter in the aligned code view. */
function quotedSinkKey(line: string, code: string): boolean {
  for (const match of line.matchAll(QUOTED_SINK_KEY)) {
    const quote = match.index + match[0].search(/['"]/);
    if (code[quote] === line[quote]) {return true;}
  }
  return false;
}

/** `line` with each module specifier string (found in the aligned code view) blanked. */
function withoutModuleSpecifiers(line: string, code: string): string {
  const parts: string[] = [];
  let kept = 0;
  for (const match of code.matchAll(MODULE_SPECIFIER)) {
    const start = match.index + match[0].indexOf(match[1]);
    const end = match.index + match[0].length;
    parts.push(line.slice(kept, start), ' '.repeat(end - start));
    kept = end;
  }
  parts.push(line.slice(kept));
  return parts.join('');
}

/** `line` with every match of the global `pattern` in the aligned code view blanked. */
function withoutSpans(line: string, code: string, pattern: RegExp): string {
  const parts: string[] = [];
  let kept = 0;
  for (const match of code.matchAll(pattern)) {
    parts.push(line.slice(kept, match.index), ' '.repeat(match[0].length));
    kept = match.index + match[0].length;
  }
  parts.push(line.slice(kept));
  return parts.join('');
}

function isDirectorySymlink(file: string): boolean {
  try {return fs.statSync(file).isDirectory();} catch {return false;}
}

export const owaspScanner = new OwaspScanner();
