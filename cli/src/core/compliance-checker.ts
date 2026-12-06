// Scans source for compliance problems such as personal data handling and card numbers (GDPR, HIPAA, PCI-DSS).
import * as fs from 'fs';
import * as path from 'path';
import ignore from 'ignore';
import { readInventoryText } from './package-inventory';
import { isGuardScanReport, isPythonVirtualEnvironment, SCAN_IGNORED_DIRECTORY_NAMES } from './scan-ignored-directories';
import { chain } from './owasp-scanner';
import { codeView, withFieldNames } from './source-analysis';

export interface ComplianceViolation {
  standard: 'GDPR' | 'HIPAA' | 'PCI-DSS' | 'SOC2' | 'General';
  type: string;
  file: string;
  line: number;
  severity: 'critical' | 'high' | 'medium' | 'low';
  description: string;
  recommendation: string;
  regulation?: string; // Specific regulation reference
}

export interface ComplianceReport {
  standard: string;
  violations: ComplianceViolation[];
  totalViolations: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
}

const LINE_TERMINATOR = /[\r\u2028\u2029]/;
const WHITESPACE = /\s/;
// shortcut: lines longer than this are minified or generated data; the per-line `.*` heuristics cost
// O(keyword hits x line length) on them and report nothing useful. Upgrade to linear matchers if real code needs it.
const MAX_CHECKED_LINE_LENGTH = 4096;

/**
 * Same matches as /(email|e-mail).*[:=]\s*[^\s]+@[^\s]+/i, in linear time (the regex backtracks
 * quadratically on long whitespace-free lines such as minified JSON). A ':' or '=' after the keyword,
 * in the same line segment, must be followed after optional whitespace by a non-space run that has an
 * '@' with at least one character on each side.
 */
export function hasEmailAssignment(line: string): boolean {
  const keyword = /e-?mail/gi;
  let match: RegExpExecArray | null = null;
  let runStart = -1;
  let runEnd = -1;
  let lastUsableAt = -1;
  for (let segmentStart = 0; segmentStart <= line.length;) {
    let segmentEnd = segmentStart;
    while (segmentEnd < line.length && !LINE_TERMINATOR.test(line[segmentEnd])) {segmentEnd++;}
    if (!match || match.index < segmentStart) {
      keyword.lastIndex = segmentStart;
      match = keyword.exec(line);
      if (!match) {return false;}
    }
    const keywordEnd = match.index + match[0].length;
    if (keywordEnd <= segmentEnd) {
      for (let c = keywordEnd; c < segmentEnd; c++) {
        if (line[c] !== ':' && line[c] !== '=') {continue;}
        let t = c + 1;
        while (t < line.length && WHITESPACE.test(line[t])) {t++;}
        if (t < runStart || t >= runEnd) {
          // Scan the non-space run once, remembering the last '@' that has a character after it.
          runStart = t;
          runEnd = t;
          let last = -1;
          let previous = -1;
          while (runEnd < line.length && !WHITESPACE.test(line[runEnd])) {
            if (line[runEnd] === '@') {previous = last; last = runEnd;}
            runEnd++;
          }
          lastUsableAt = last >= 0 && last <= runEnd - 2 ? last : previous;
        }
        if (lastUsableAt >= t + 1) {return true;}
      }
    }
    segmentStart = segmentEnd + 1;
  }
  return false;
}

// Machine-written dependency metadata: integrity hashes and package names, never application data.
const LOCKFILE_NAMES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml']);
const WORD = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;

/**
 * Identifier words of `text`, lowercased and space-joined, so keywords match whole words across camelCase and
 * snake_case: `cardCvv` and `card_cvv` give "card cvv", `patientId` gives "patient id", and `checkHealthcheck`
 * gives "check healthcheck" (no "health").
 */
export function wordLine(text: string): string {
  return (text.match(WORD) ?? []).join(' ').toLowerCase();
}

const CARD_DIGITS = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;

/** A 16-digit group that passes the Luhn checksum every card number carries (random numbers fail 9 times in 10). */
export function hasCardDigits(line: string): boolean {
  for (const match of line.matchAll(CARD_DIGITS)) {
    const digits = match[0].replace(/\D/g, '');
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let digit = Number(digits[digits.length - 1 - i]);
      if (i % 2 === 1) {digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;}
      sum += digit;
    }
    if (sum % 10 === 0) {return true;}
  }
  return false;
}

// A credential-named identifier or subscript (`dbPassword`, `SECRET_KEY_BASE`, `config["password"]`), optionally typed
// (`apiKey: string | undefined`, an optional field `password?: string`, Go `password string`), assigned a non-empty quoted string with `=`, `:=`, `||=` or `??=`.
// Comparisons (`key === 'PATH'`, `typeKeyword !== 'struct'`) do not count. A Python triple-quoted value counts.
const CREDENTIAL_ASSIGNMENT = /(?:password|secret|key)[\w$]{0,30}(?:['"]\s*\])?(?:\??\s*:\s*[\w.<>[\]]+(?:\s*[|&]\s*[\w.<>[\]]+)*|\s+[\w.*[\]]+)?\s*(?::=|\|\|=|\?\?=|(?<![!=<>])=(?!=))\s*(?:'''(?!')|"""(?!")|(['"])(?!\1))/i;

// Word-line patterns (see wordLine). Two-piece ones use chain() so they stay linear on long lines.
const PCI_CARD_NUMBER = chain([/\b(?:card|credit|debit)\b/, /\bnumbers?\b/]);
// One-word lowercase spellings that wordLine cannot split (`cardnumber`, `creditcardnumber`, `ccnum`).
const PCI_CARD_NUMBER_WORD = /\b(?:(?:credit|debit)?card(?:number|num|no)s?|cc(?:number|num))\b/;
const PCI_CVV = /\b(?:cvv|cvc|security code|securitycode)\b/;
const PCI_EXPIRY = /\b(?:exp|expiry|expiration) ?date\b|\bexpiry\b/;
// Go's `slog` and `logrus` loggers are one word to wordLine.
const PCI_CARD_IN_LOG = chain([/\b(?:log|logger|logging|slog|logrus|console|print|println|printf)\b/, /\b(?:cards?|credits?)\b/]);
const PCI_PAYMENT_DATA = /\b(?:payments?|cards?|transactions?)\b/;
const PHI_HEALTH = /\b(?:medical|health|healthcare|diagnosis|diagnoses|treatments?|prescriptions?|patients?)\b/;
const PHI_RECORD = /\b(?:mrn|medical ?record|patient ?id)s?\b/;
const PHI_INSURANCE = chain([/\b(?:insurance|policy|claim)\b/, /\bnumbers?\b/]);
const PHI_DATA = chain([/\b(?:patients?|medical|health)\b/, /\bdata\b/]);
const GDPR_ADDRESS = /\b(?:address|addresses|street|zip code|zipcode|postal|postcode)\b/;
const GDPR_BIRTH_DATE = /\b(?:dob|birthday|birthdate|birth date|date of birth)\b/;
// A string value that names a weak algorithm: `"DES/ECB/PKCS5Padding"`, `'md5'`, `"SHA-1"` (not `'description'`).
const WEAK_ALGORITHM_STRING = /['"`](?:md5|sha-?1|des)\b/i;
const SOC2_DATA_STORE = /\b(?:database|databases|db|datastore|storage)\b/;
// Every `"key": scalar` on a JSON line, so compact objects (`{"name":"A","address":"1 Main St"}`) show all their fields.
const JSON_SCALAR_KEY = /"((?:[^"\\\n]|\\.){1,128})"\s*:(?!\s*[{[])/g;
// Every key, for JSON data: an address may hold an object or an array (`{"address": {"city": …}}`).
const JSON_ANY_KEY = /"((?:[^"\\\n]|\\.){1,128})"\s*:/g;
// A key inside a YAML flow mapping (`user: {address: "…", dob: "…"}`).
const YAML_FLOW_KEY = /[{,]\s{0,8}['"]?([\w$-]{1,64})['"]?\s{0,8}:/g;
// A JSON Schema describes fields (`"absoluteAddress": {`) rather than holding data.
// The same evidence in YAML (an OpenAPI or JSON Schema document); `[ \t]*`, not `\s*`, keeps the line anchors linear.
const YAML_SCHEMA_FILE = {test: (content: string): boolean => /^[ \t]*['"]?\$schema['"]?[ \t]*:/m.test(content) ||
  (/^[ \t]*type[ \t]*:[ \t]*['"]?object\b/m.test(content) && /^[ \t]*properties[ \t]*:/m.test(content))};
const JSON_SCHEMA_FILE = {test: (content: string): boolean => /"\$schema"\s*:/.test(content) ||
  (/"type"\s*:\s*"object"/.test(content) && /"properties"\s*:\s*\{/.test(content))};

/** Emits each file-level rule (one decided by what the whole file lacks) at most once per file, at its first line. */
function oncePerFile(): (key: string) => boolean {
  const seen = new Set<string>();
  return key => !seen.has(key) && !!seen.add(key);
}

export class ComplianceChecker {
  /**
   * Run compliance checks
   */
  async check(
    repoPath: string = process.cwd(),
    onSkippedInput: () => void = () => {},
    reportOutputPath?: string
  ): Promise<ComplianceReport[]> {
    const reports: ComplianceReport[] = [];

    const files = this.findCodeFiles(repoPath, onSkippedInput, reportOutputPath);
    const violations: ComplianceViolation[] = [];

    for (const file of files) {
      try {
        const content = fs.readFileSync(file, 'utf-8');
        const language = this.detectLanguage(file);
        // Keyword rules read code with field-name strings kept (`form["card_number"]`) and comments, prose strings and
        // regex bodies blanked; JSON, YAML and SQL stay as written.
        const code = withFieldNames(content, codeView(content, file));

        violations.push(...this.checkGDPR(file, content, code, language));
        violations.push(...this.checkHIPAA(file, content, code, language));
        violations.push(...this.checkPCIDSS(file, content, code, language));
        violations.push(...this.checkSOC2(file, content, code, language));
      } catch {
        onSkippedInput();
      }
    }

    // Group by standard
    const byStandard = new Map<string, ComplianceViolation[]>();
    for (const violation of violations) {
      const key = violation.standard;
      if (!byStandard.has(key)) {
        byStandard.set(key, []);
      }
      byStandard.get(key)!.push(violation);
    }

    // Create reports
    for (const [standard, stdViolations] of byStandard) {
      reports.push({
        standard,
        violations: stdViolations,
        totalViolations: stdViolations.length,
        critical: stdViolations.filter(v => v.severity === 'critical').length,
        high: stdViolations.filter(v => v.severity === 'high').length,
        medium: stdViolations.filter(v => v.severity === 'medium').length,
        low: stdViolations.filter(v => v.severity === 'low').length,
      });
    }

    return reports;
  }

  /**
   * Find code files
   */
  private findCodeFiles(dir: string, onSkippedInput: () => void, reportOutputPath?: string): string[] {
    const files: string[] = [];
    // shortcut: only the repository-root .gitignore is honored (as loc-counter does); nested ones are not read.
    // `ignore` is case-insensitive by default; match case only where the filesystem is case-sensitive (the .gitignore
    // itself is found under another case only on a case-insensitive one).
    const ignored = ignore({ignorecase: fs.existsSync(path.join(dir, '.GITIGNORE'))});
    try {
      ignored.add(readInventoryText(path.join(dir, '.gitignore'), {maxBytes: 1024 * 1024, noFollow: true}));
    } catch {
      // No readable .gitignore: nothing extra is excluded.
    }

    const search = (currentDir: string, depth: number) => {
      try {
        const items = fs.readdirSync(currentDir);
        for (const item of items) {
          if (SCAN_IGNORED_DIRECTORY_NAMES.has(item)) {continue;}

          const fullPath = path.join(currentDir, item);
          const stat = fs.lstatSync(fullPath);
          const relative = path.relative(dir, fullPath).split(path.sep).join('/');
          if (ignored.ignores(stat.isDirectory() ? `${relative}/` : relative)) {continue;}

          if (stat.isSymbolicLink()) {
            if (this.isCodeFile(item) || isDirectorySymlink(fullPath)) {onSkippedInput();}
            continue;
          }

          if (stat.isDirectory()) {
            if (isPythonVirtualEnvironment(fullPath)) {continue;}
            search(fullPath, depth + 1);
          } else if (this.isCodeFile(item) && !LOCKFILE_NAMES.has(item) && !isGuardScanReport(fullPath, reportOutputPath)) {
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
    const extensions = ['.js', '.ts', '.py', '.go', '.java', '.rb', '.php', '.sql', '.yaml', '.json'];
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
      '.sql': 'sql',
      '.yaml': 'yaml',
      '.json': 'json',
    };
    return langMap[ext] || 'unknown';
  }

  /**
   * Check GDPR compliance
   * General Data Protection Regulation (EU)
   */
  private checkGDPR(file: string, content: string, codeContent: string, language: string): ComplianceViolation[] {
    const violations: ComplianceViolation[] = [];
    const lines = content.split('\n');
    const codeLines = codeContent.split('\n');
    const once = oncePerFile();
    const structured = language === 'json' || language === 'yaml';
    const jsonSchema = language === 'json' && JSON_SCHEMA_FILE.test(content);
    const yamlSchema = language === 'yaml' && YAML_SCHEMA_FILE.test(content);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > MAX_CHECKED_LINE_LENGTH) {continue;}
      const code = codeLines[i] ?? line;
      const lineNum = i + 1;
      // Field-name rules read the name being assigned: code before the last `:`/`=`, or in JSON/YAML the key (every key
      // in data; in a JSON or YAML schema only one holding a scalar, since `"addresses": {` is a schema node there).
      // Prose in a "description" value is never a field.
      const colon = line.indexOf(':');
      const fieldName = language === 'json'
        ? [...line.matchAll(jsonSchema ? JSON_SCALAR_KEY : JSON_ANY_KEY)].map(match => wordLine(match[1])).join(' ')
        : structured
          ? (colon >= 0 && (!yamlSchema || /^\s*[^\s{[]/.test(line.slice(colon + 1)))
            ? [line.slice(0, colon), ...(yamlSchema ? [] : [...line.slice(colon + 1).matchAll(YAML_FLOW_KEY)].map(m => m[1]))]
              .map(wordLine).join(' ')
            : '')
          : wordLine(code.slice(0, Math.max(code.lastIndexOf(':'), code.lastIndexOf('='), 0)));

      // PII detection (Personal Identifiable Information). Values live in strings, so value rules read the raw
      // line, but their field name must be code: a comment or regex that describes an email field is not one.
      const piiPatterns = [
        { matched: hasEmailAssignment(line) && /e-?mail/i.test(code), type: 'Email Address' },
        { matched: /(ssn|social.?security).*[:=]\s*\d{3}-\d{2}-\d{4}/i.test(line) && /ssn|social.?security/i.test(code), type: 'Social Security Number' },
        { matched: /(phone|tel|mobile).*[:=]\s*\d{10,}/i.test(line) && /phone|tel|mobile/i.test(code), type: 'Phone Number' },
        // Whole words: `zip` alone is an archive (`buildZip`), `zip code` and `street` are addresses.
        { matched: GDPR_ADDRESS.test(fieldName), type: 'Physical Address' },
        { matched: GDPR_BIRTH_DATE.test(fieldName), type: 'Date of Birth' },
        // A bare "license" key is software licensing (SPDX) in every package manifest, not personal data.
        { matched: /(passport|driv(?:er|ing)'?s?[\s_.-]*licen[cs]e|licen[cs]e[\s_.-]*(?:no|num(?:ber)?)\b|id.?number).*[:=]/i.test(code), type: 'Identification Number' },
      ];

      for (const { matched, type } of piiPatterns) {
        if (matched) {
          violations.push({
            standard: 'GDPR',
            type: 'Unprotected PII',
            file,
            line: lineNum,
            severity: 'high',
            description: `Potential ${type} storage without encryption/anonymization`,
            recommendation: 'Implement data encryption, anonymization, or pseudonymization for PII',
            regulation: 'GDPR Art. 32 (Security of processing)',
          });
        }
      }

      // Missing consent mechanism
      if (/(collect|store|process).*user.*data/i.test(line) && !/consent/i.test(content) && once('consent')) {
        violations.push({
          standard: 'GDPR',
          type: 'Missing Consent Mechanism',
          file,
          line: lineNum,
          severity: 'high',
          description: 'User data collection without explicit consent mechanism',
          recommendation: 'Implement user consent collection and storage for data processing',
          regulation: 'GDPR Art. 6 (Lawfulness of processing)',
        });
      }

      // Data retention without expiry
      if (/(create|insert|save).*user/i.test(line) && !/retention|expire|delete|ttl/i.test(content) && once('retention')) {
        violations.push({
          standard: 'GDPR',
          type: 'Missing Data Retention Policy',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'User data storage without retention/expiry policy',
          recommendation: 'Implement data retention policy and automatic data deletion',
          regulation: 'GDPR Art. 5 (Storage limitation)',
        });
      }

      // Missing right to erasure (right to be forgotten)
      if (/(user|profile|account).*delete/i.test(line) && !/cascade|purge|permanent/i.test(content) && once('erasure')) {
        violations.push({
          standard: 'GDPR',
          type: 'Incomplete Data Deletion',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'User deletion may not cascade to all related data',
          recommendation: 'Ensure complete data deletion across all systems (right to erasure)',
          regulation: 'GDPR Art. 17 (Right to erasure)',
        });
      }

      // Missing data portability
      if (/(export|download).*user.*data/i.test(line) && !/structured|json|csv|xml/i.test(content) && once('portability')) {
        violations.push({
          standard: 'GDPR',
          type: 'Missing Data Portability',
          file,
          line: lineNum,
          severity: 'low',
          description: 'User data export may not be in structured, machine-readable format',
          recommendation: 'Provide data export in structured format (JSON, CSV, etc.)',
          regulation: 'GDPR Art. 20 (Right to data portability)',
        });
      }

      // Cross-border data transfer
      if (/(transfer|send|export).*data.*to/i.test(code) && /(country|region|international)/i.test(code)) {
        violations.push({
          standard: 'GDPR',
          type: 'Unverified Cross-Border Transfer',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'Cross-border data transfer without adequacy decision or safeguards',
          recommendation: 'Ensure data transfers comply with GDPR (Standard Contractual Clauses, etc.)',
          regulation: 'GDPR Art. 44-50 (Transfers of personal data)',
        });
      }

      // Missing audit logging
      if (/(update|modify|delete|access).*user/i.test(line) && !/log|audit|track/i.test(content) && once('audit')) {
        violations.push({
          standard: 'GDPR',
          type: 'Missing Audit Trail',
          file,
          line: lineNum,
          severity: 'high',
          description: 'User data operations without audit logging',
          recommendation: 'Implement comprehensive audit logging for all data access and modifications',
          regulation: 'GDPR Art. 30 (Records of processing activities)',
        });
      }
    }

    return violations;
  }

  /**
   * Check HIPAA compliance
   * Health Insurance Portability and Accountability Act (US Healthcare)
   */
  private checkHIPAA(file: string, content: string, codeContent: string, language: string): ComplianceViolation[] {
    const violations: ComplianceViolation[] = [];
    const lines = content.split('\n');
    const codeLines = codeContent.split('\n');
    const once = oncePerFile();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > MAX_CHECKED_LINE_LENGTH) {continue;}
      const code = codeLines[i] ?? line;
      const words = wordLine(code);
      const lineNum = i + 1;

      // PHI (Protected Health Information) detection, on whole code words: `HEALTHCHECK` and `unhealthy` are not PHI.
      const phiPatterns = [
        { pattern: PHI_HEALTH, type: 'Health Information' },
        { pattern: PHI_RECORD, type: 'Medical Record Number' },
        { pattern: PHI_INSURANCE, type: 'Insurance Information' },
      ];

      for (const { pattern, type } of phiPatterns) {
        if (pattern.test(words)) {
          // Check for encryption
          if (!/encrypt|aes|rsa|cipher/i.test(content) && once('phi')) {
            violations.push({
              standard: 'HIPAA',
              type: 'Unencrypted PHI',
              file,
              line: lineNum,
              severity: 'critical',
              description: `${type} without encryption (PHI must be encrypted at rest and in transit)`,
              recommendation: 'Implement encryption for all PHI data (AES-256 or equivalent)',
              regulation: 'HIPAA Security Rule §164.312(a)(2)(iv)',
            });
          }
        }
      }

      // Missing access controls
      if (PHI_DATA.test(words) && !/authenticate|authorize|rbac|acl/i.test(content) && once('access')) {
        violations.push({
          standard: 'HIPAA',
          type: 'Missing Access Controls',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'PHI access without role-based access control',
          recommendation: 'Implement role-based access control (RBAC) for all PHI',
          regulation: 'HIPAA Security Rule §164.308(a)(4)',
        });
      }

      // Missing audit controls
      if (/(access|view|update|delete).*patient/i.test(line) && !/audit|log/i.test(content) && once('audit')) {
        violations.push({
          standard: 'HIPAA',
          type: 'Missing Audit Controls',
          file,
          line: lineNum,
          severity: 'high',
          description: 'PHI access without audit logging',
          recommendation: 'Implement comprehensive audit logging for all PHI access',
          regulation: 'HIPAA Security Rule §164.312(b)',
        });
      }

      // Transmission security
      if (/(send|transmit|transfer).*patient/i.test(line) && !/https|tls|ssl|encrypt/i.test(line)) {
        violations.push({
          standard: 'HIPAA',
          type: 'Insecure PHI Transmission',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'PHI transmission without encryption',
          recommendation: 'Use TLS/SSL for all PHI transmissions',
          regulation: 'HIPAA Security Rule §164.312(e)(1)',
        });
      }

      // Minimum necessary standard
      if (/select \* from.*patient|findAll.*patient/i.test(line)) {
        violations.push({
          standard: 'HIPAA',
          type: 'Excessive PHI Access',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'Query retrieves all patient data (violates minimum necessary rule)',
          recommendation: 'Only retrieve necessary PHI fields for the specific purpose',
          regulation: 'HIPAA Privacy Rule §164.502(b)',
        });
      }

      // Missing integrity controls
      if (/(update|modify).*patient/i.test(line) && !/hash|checksum|verify/i.test(content) && once('integrity')) {
        violations.push({
          standard: 'HIPAA',
          type: 'Missing Integrity Controls',
          file,
          line: lineNum,
          severity: 'high',
          description: 'PHI modification without integrity verification',
          recommendation: 'Implement data integrity controls (checksums, digital signatures)',
          regulation: 'HIPAA Security Rule §164.312(c)(1)',
        });
      }

      // Breach notification missing
      if (/(leak|breach|unauthorized|exposed).*patient/i.test(line) && !/notify|alert|incident/i.test(content) && once('breach')) {
        violations.push({
          standard: 'HIPAA',
          type: 'Missing Breach Notification',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'No breach notification mechanism for PHI exposure',
          recommendation: 'Implement automated breach detection and notification system',
          regulation: 'HIPAA Breach Notification Rule §164.400',
        });
      }
    }

    return violations;
  }

  /**
   * Check PCI-DSS compliance
   * Payment Card Industry Data Security Standard
   */
  private checkPCIDSS(file: string, content: string, codeContent: string, language: string): ComplianceViolation[] {
    const violations: ComplianceViolation[] = [];
    const lines = content.split('\n');
    const codeLines = codeContent.split('\n');
    const once = oncePerFile();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > MAX_CHECKED_LINE_LENGTH) {continue;}
      const code = codeLines[i] ?? line;
      const words = wordLine(code);
      const lineNum = i + 1;

      // Credit card data: field names on whole code words (`update` holds no "date", `wildcard` no "card"),
      // card numbers as written and Luhn-valid.
      const cvv = PCI_CVV.test(words);
      const cardPatterns = [
        { matched: PCI_CARD_NUMBER.test(words) || PCI_CARD_NUMBER_WORD.test(words), type: 'Card Number' },
        { matched: cvv, type: 'CVV/CVC' },
        { matched: PCI_EXPIRY.test(words), type: 'Expiration Date' },
        { matched: hasCardDigits(line), type: 'Card Number Pattern' },
      ].filter(({ matched }) => matched);

      // CVV/CVC storage is NEVER allowed
      if (cvv && /(store|save|persist|database)/i.test(code)) {
        violations.push({
          standard: 'PCI-DSS',
          type: 'CVV/CVC Storage',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'CVV/CVC storage is prohibited under PCI-DSS',
          recommendation: 'NEVER store CVV/CVC codes - this is a critical PCI-DSS violation',
          regulation: 'PCI-DSS Requirement 3.2',
        });
      }

      // Card data must be encrypted
      if (cardPatterns.length > 0 && !/encrypt|tokenize|vault/i.test(content) && once('unencrypted')) {
        violations.push({
          standard: 'PCI-DSS',
          type: 'Unencrypted Cardholder Data',
          file,
          line: lineNum,
          severity: 'critical',
          description: `${cardPatterns[0].type} without encryption or tokenization`,
          recommendation: 'Use encryption or tokenization for all cardholder data',
          regulation: 'PCI-DSS Requirement 3.4',
        });
      }

      // Logging card data
      if (PCI_CARD_IN_LOG.test(words)) {
        violations.push({
          standard: 'PCI-DSS',
          type: 'Card Data in Logs',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'Cardholder data in log files',
          recommendation: 'Never log full card numbers - mask all but last 4 digits',
          regulation: 'PCI-DSS Requirement 3.3',
        });
      }

      // Weak encryption. The algorithm may be a string the field view blanks (`Cipher.getInstance("DES/ECB/…")`), so a
      // string value starting with a weak algorithm counts too; the encryption name must still be code.
      if (/(card|payment).*encrypt/i.test(code) && (/(md5|sha1|des)\b/i.test(code) || WEAK_ALGORITHM_STRING.test(line))) {
        violations.push({
          standard: 'PCI-DSS',
          type: 'Weak Encryption Algorithm',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'Using weak encryption for cardholder data',
          recommendation: 'Use strong cryptography (AES-256, RSA 2048+)',
          regulation: 'PCI-DSS Requirement 4.1',
        });
      }

      // Transmission security
      if (/(send|transmit|transfer).*card/i.test(code) && !/(https|tls|ssl)/i.test(line)) {
        violations.push({
          standard: 'PCI-DSS',
          type: 'Insecure Card Data Transmission',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'Card data transmission without TLS/SSL',
          recommendation: 'Use TLS 1.2+ for all cardholder data transmissions',
          regulation: 'PCI-DSS Requirement 4.1',
        });
      }

      // Access controls
      if (PCI_PAYMENT_DATA.test(words) && !/authenticate|authorize/i.test(content) && once('access')) {
        violations.push({
          standard: 'PCI-DSS',
          type: 'Missing Access Controls',
          file,
          line: lineNum,
          severity: 'high',
          description: 'Payment data access without authentication/authorization',
          recommendation: 'Implement strong access control measures',
          regulation: 'PCI-DSS Requirement 7',
        });
      }

      // File integrity monitoring
      if (/(payment|card).*config/i.test(code) && !/integrity|hash|verify/i.test(content) && once('file-integrity')) {
        violations.push({
          standard: 'PCI-DSS',
          type: 'Missing File Integrity Monitoring',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'Payment configuration without integrity monitoring',
          recommendation: 'Implement file integrity monitoring for payment-related files',
          regulation: 'PCI-DSS Requirement 11.5',
        });
      }
    }

    return violations;
  }

  /**
   * Check SOC 2 compliance
   * Service Organization Control 2
   */
  private checkSOC2(file: string, content: string, codeContent: string, language: string): ComplianceViolation[] {
    const violations: ComplianceViolation[] = [];
    const lines = content.split('\n');
    const codeLines = codeContent.split('\n');
    const once = oncePerFile();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > MAX_CHECKED_LINE_LENGTH) {continue;}
      const code = codeLines[i] ?? line;
      const lineNum = i + 1;

      // Security controls: raw text, since a credential in a comment is still leaked.
      if (CREDENTIAL_ASSIGNMENT.test(line)) {
        violations.push({
          standard: 'SOC2',
          type: 'Hardcoded Credentials',
          file,
          line: lineNum,
          severity: 'critical',
          description: 'Hardcoded credentials violate SOC 2 security controls',
          recommendation: 'Use environment variables or secrets management',
          regulation: 'SOC 2 CC6.1 (Logical Access)',
        });
      }

      // Change management
      if (!content.includes('version') && !content.includes('changelog') && /(deploy|release)/i.test(code) && once('change')) {
        violations.push({
          standard: 'SOC2',
          type: 'Missing Change Documentation',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'Deployment without version tracking or change documentation',
          recommendation: 'Implement version control and change documentation',
          regulation: 'SOC 2 CC8.1 (Change Management)',
        });
      }

      // Monitoring and logging
      if (/(error|exception|failure)/i.test(code) && !/(log|monitor|alert)/i.test(content) && once('monitoring')) {
        violations.push({
          standard: 'SOC2',
          type: 'Missing Error Monitoring',
          file,
          line: lineNum,
          severity: 'medium',
          description: 'Error handling without monitoring/alerting',
          recommendation: 'Implement comprehensive monitoring and alerting',
          regulation: 'SOC 2 CC7.2 (System Monitoring)',
        });
      }

      // Data backup: a data store (database, db, storage) named in code, not any use of the word "data".
      if (SOC2_DATA_STORE.test(wordLine(code)) && !/(backup|snapshot|replication)/i.test(content) && once('backup')) {
        violations.push({
          standard: 'SOC2',
          type: 'Missing Backup Strategy',
          file,
          line: lineNum,
          severity: 'high',
          description: 'Data storage without backup/recovery mechanism',
          recommendation: 'Implement automated backup and disaster recovery',
          regulation: 'SOC 2 A1.2 (Availability)',
        });
      }
    }

    return violations;
  }
}

function isDirectorySymlink(file: string): boolean {
  try {return fs.statSync(file).isDirectory();} catch {return false;}
}

export const complianceChecker = new ComplianceChecker();
