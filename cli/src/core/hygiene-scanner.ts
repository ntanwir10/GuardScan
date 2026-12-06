// Checks source, config, agent-config and package.json files for payment, malware and hygiene patterns.
import * as fs from 'fs';
import * as path from 'path';
import type * as TypeScript from 'typescript';
import { Finding } from '../utils/reporter';
import { collectPackageInventory, isWithinRoot, PackageInventory, readInventoryText } from './package-inventory';
import { MAX_SECRET_FILE_BYTES, secretsDetector } from './secrets-detector';

/**
 * Hygiene checks for payment code, AI agent configuration and instruction files,
 * and malware or obfuscation markers. These are static review aids: they do not
 * protect against prompt injection or prove that code is safe. Only the three
 * high-confidence families (decoded-payload eval, reverse shell, download piped
 * to a shell in an agent config) use `high`; everything else stays at `medium`
 * or below so it cannot fail `--ci` (threshold `high`) by default.
 *
 * Every pattern is linear time: a literal anchor is found first, then a bounded
 * window around it is checked. No pattern has an unbounded quantifier that can
 * overlap with a neighbour, and hits are capped per rule per file.
 */

export type HygieneKind = 'code' | 'config' | 'agent-config' | 'instructions' | 'package-json';
export const HYGIENE_RULE_SET_VERSION = '3';

export interface HygieneContext {
  /** A payment SDK is a declared dependency of this repository. */
  paymentSdk: boolean;
  onSkippedInput?: () => void;
}

const MAX_HITS_PER_RULE = 25;
const PAYMENT_PACKAGE = /(?<![a-z0-9])(?:stripe|braintree|paypal|adyen)(?![a-z0-9])/i;

const CODE_EXTENSIONS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.py', '.rb', '.php', '.go', '.java', '.kt',
  '.cs', '.rs', '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.pl', '.lua',
]);
const CONFIG_EXTENSIONS = new Set(['.json', '.yml', '.yaml', '.toml', '.conf', '.cfg', '.ini']);
const AGENT_CONFIG_NAMES = new Set([
  '.mcp.json', 'mcp.json', 'mcp_config.json', 'claude_desktop_config.json', 'mcp-config.json',
]);
const INSTRUCTION_NAMES = new Set([
  'claude.md', 'claude.local.md', 'agents.md', 'gemini.md', '.cursorrules', '.windsurfrules', 'skill.md', 'copilot-instructions.md',
]);
const VSCODE_MCP_CONFIG = /(?:^|\/)\.vscode\/mcp\.json$/i;
const CLAUDE_SETTINGS = /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/i;
const LOCKFILE_NAMES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'composer.lock', 'poetry.lock',
]);

/** Classify a repository-relative POSIX path, or undefined when no check applies. */
export function hygieneKindFor(relativePath: string): HygieneKind | undefined {
  const lower = relativePath.toLowerCase();
  const base = path.posix.basename(lower);
  if (LOCKFILE_NAMES.has(base)) {return undefined;}
  if (
    AGENT_CONFIG_NAMES.has(base) ||
    CLAUDE_SETTINGS.test(lower) || /(?:^|\/)\.gemini\/settings(?:\.local)?\.json$/.test(lower)
  ) {return 'agent-config';}
  if (
    INSTRUCTION_NAMES.has(base) || /(?:^|\/)\.cursor\/rules\/[^/]+\.mdc$/.test(lower) ||
    /(?:^|\/)\.claude\/(?:agents|commands|rules|skills)\/.+\.md$/.test(lower) ||
    /(?:^|\/)\.github\/instructions\/.+\.instructions\.md$/.test(lower)
  ) {return 'instructions';}
  if (base === 'package.json') {return 'package-json';}
  const ext = path.posix.extname(lower);
  if (CODE_EXTENSIONS.has(ext) || base === 'dockerfile' || base.startsWith('dockerfile.')) {return 'code';}
  if (CONFIG_EXTENSIONS.has(ext)) {return 'config';}
  return undefined;
}

function isTestPath(relativePath: string): boolean {
  return /(?:^|\/)(?:__tests__|tests?|spec|fixtures?|__mocks__)\/|\.(?:test|spec)\.[a-z]+$/i.test(relativePath);
}

interface Meta {
  ruleId: string;
  severity: Finding['severity'];
  category: string;
  description: string;
  suggestion: string;
}

interface Matcher {
  /** Global anchor regex; its match marks a candidate. */
  anchor: RegExp;
  /** Characters of text kept before the anchor and after it for the follow checks. */
  before?: number;
  window?: number;
  /** Every regex must match the bounded slice (non-global). */
  all?: readonly RegExp[];
  /** Hit only when this regex does NOT match the slice. */
  absent?: RegExp;
  /** Check bounded context around the anchor without sharing regex state. */
  acceptsSuffix?: (suffix: string, prefix: string) => boolean;
}

interface TextRule extends Meta {
  matchers: readonly Matcher[];
  /** In shell files, match against text where plain quoted strings are blanked out. */
  skipShellData?: boolean;
}

/** Built from fragments so this source never contains the literal markers it looks for. */
const J = (...parts: string[]): string => parts.join('');

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {starts.push(i + 1);}
  return starts;
}

function lineAt(starts: readonly number[], index: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) {lo = mid;} else {hi = mid - 1;}
  }
  return lo + 1;
}

function emit(meta: Meta, file: string, line: number): Finding & {ruleId: string} {
  const {ruleId, severity, category, description, suggestion} = meta;
  return {ruleId, severity, category, file, line, description, suggestion};
}

function runMatcher(text: string, matcher: Matcher): number[] {
  const hits: number[] = [];
  const anchor = new RegExp(matcher.anchor.source, matcher.anchor.flags.includes('g') ? matcher.anchor.flags : `${matcher.anchor.flags}g`);
  const before = matcher.before ?? 0;
  const window = matcher.window ?? 0;
  let match: RegExpExecArray | null;
  while (hits.length < MAX_HITS_PER_RULE && (match = anchor.exec(text)) !== null) {
    if (match[0].length === 0) {anchor.lastIndex += 1; continue;}
    if (matcher.acceptsSuffix && !matcher.acceptsSuffix(
      text.slice(anchor.lastIndex, anchor.lastIndex + window), text.slice(Math.max(0, match.index - before), match.index)
    )) {continue;}
    if (matcher.all || matcher.absent) {
      const slice = text.slice(Math.max(0, match.index - before), match.index + match[0].length + window);
      if (matcher.all && !matcher.all.every(pattern => pattern.test(slice))) {continue;}
      if (matcher.absent && matcher.absent.test(slice)) {continue;}
    }
    hits.push(match.index);
  }
  return hits;
}

function runTextRules(
  rules: readonly TextRule[], file: string, text: string, starts: readonly number[], shellMasked?: string
): Finding[] {
  const findings: Finding[] = [];
  for (const rule of rules) {
    const lines = new Set<number>();
    const source = rule.skipShellData && shellMasked !== undefined ? shellMasked : text;
    for (const matcher of rule.matchers) {
      for (const index of runMatcher(source, matcher)) {lines.add(lineAt(starts, index));}
    }
    for (const line of [...lines].sort((a, b) => a - b).slice(0, MAX_HITS_PER_RULE)) {
      findings.push(emit(rule, file, line));
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Malware and obfuscation markers (code and config files)
// ---------------------------------------------------------------------------

// A single `|` pipe into a shell; `||` is a conditional fallback, not a pipe.
const SHELL_PIPE = /(?<![|>])\|(?!\|)\s{0,4}(?:sudo\s{1,3})?(?:ba|z|da)?sh\b/;
// The download's own output feeds the shell: the pipe is in the same command segment as curl/wget (bounded, linear).
// An `&` counts only after `>` (a `2>&1` redirect); `&&`, `;` and a bare `&` still end the command.
const DOWNLOAD_PIPE = /\b(?:curl|wget)\b(?:[^|;&\r\n]|(?<=>)&){0,400}(?<!>)\|(?!\|)\s{0,4}(?:sudo\s{1,3})?(?:ba|z|da)?sh\b/;
// PowerShell: a web request piped to, or wrapped by, Invoke-Expression. Bounded windows; no stacked gaps.
// `iex (…download…)`: the download must sit in the executed subexpression, not in quoted text.
const PS_DOWNLOAD = /^\s{0,4}(?:-command\s{1,4})?\$?\(\s{0,4}[^\n;'"]{0,100}?\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)\b/i;
// `download | … | iex` within one pipeline: a `;` or line break ends it.
const PS_IEX_PIPE = /^[^;\r\n]{0,200}?\|\s{0,4}(?:iex|invoke-expression)\b/i;
const DECODE_PIPE = /^(?:[^|;&\r\n]|(?<=>)&){0,120}(?<!>)\|(?!\|)[ \t]{0,4}(?:sudo[ \t]{1,3})?(?:ba|z|da)?sh\b/;

function hasBufferEncoding(suffix: string): boolean {
  const brackets: string[] = [];
  let quote = '';
  for (let i = 0; i < suffix.length; i++) {
    const ch = suffix[i];
    if (quote) {
      if (ch === '\\') {i++;}
      else if (ch === quote) {quote = '';}
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      brackets.push(ch);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (brackets.pop() !== ({')': '(', ']': '[', '}': '{'} as const)[ch]) {return false;}
    } else if (ch === ',' && brackets.length === 0) {
      return /^\s{0,3}(?:'base64'|'hex'|"base64"|"hex")\s{0,3}(?:,\s{0,3})?\)/.test(suffix.slice(i + 1));
    }
  }
  return false;
}

const MALWARE_RULES: readonly TextRule[] = [
  {
    ruleId: 'guardscan.malware.decoded-payload-eval',
    severity: 'high',
    category: 'Malware Hygiene: Decoded Payload Executed',
    description: 'A decoded string (base64, hex, or character codes) is passed straight to eval, Function, or exec.',
    suggestion: 'Remove the decode-and-execute step; ship readable code and review where the payload came from.',
    matchers: [
      // `exec` counts as a standalone call or on child_process, never as a method such as RegExp.prototype.exec.
      {anchor: /(?:\b(?:eval|Function|execSync)|(?<![.\w])exec|\b(?:child_process|childProcess|cp)\.exec)\s{0,3}\(\s{0,3}(?:(?:window\.|global\.|globalThis\.)?atob|String\.fromCharCode|base64\.b64decode|bytes\.fromhex|codecs\.decode)\b/},
      // The encoding must be the Buffer.from call's own argument (one nesting level, bounded), not any nearby string.
      {anchor: /(?:\b(?:eval|Function|execSync)|(?<![.\w])exec|\b(?:child_process|childProcess|cp)\.exec)\s{0,3}\(\s{0,3}Buffer\.from\s{0,3}\(/, window: 220, acceptsSuffix: hasBufferEncoding},
      {anchor: /\bbase64[ \t]{1,3}(?:-d|--decode)\b/, window: 150, acceptsSuffix: suffix => DECODE_PIPE.test(suffix)},
    ],
  },
  {
    ruleId: 'guardscan.malware.reverse-shell',
    severity: 'high',
    category: 'Malware Hygiene: Reverse Shell',
    description: 'Code or script that connects a shell to a remote host (a reverse shell pattern).',
    suggestion: 'Remove it. If this is a legitimate security tool, keep it out of application code and document it.',
    matchers: [
      // A socket redirect alone is a TCP client; a reverse shell also feeds the socket to a shell's stdin or runs what it reads.
      {anchor: /\/dev\/tcp\//, before: 80, window: 120, all: [/[<>]&/, /\b0\s?[<>]&\s?\d|\b(?:ba|z|da)?sh\s{1,3}-i\b|\b(?:ba|z|da)?sh\s{1,3}<&\s?\d|\bwhile\s{1,3}read\b/]},
      {anchor: /\b(?:nc|ncat|netcat)\s{1,3}-/, window: 100, all: [/\s-[a-z]*[ec]\s{1,3}(?:\/\S{0,30}\/)?(?:(?:ba|z|da)?sh|cmd)\b/]},
      // An interactive shell redirected to a local file is not a reverse shell; require a socket nearby.
      {anchor: /\bbash\s{1,3}-i\s{1,3}>&/, window: 120, all: [/\/dev\/(?:tcp|udp)\/|\b(?:nc|ncat|socat)\b/]},
      {anchor: /\bpty\.spawn\s{0,3}\(/, before: 400, window: 100, all: [/\.connect\s{0,3}\(/]},
    ],
  },
  {
    ruleId: 'guardscan.malware.cryptominer-marker',
    severity: 'medium',
    category: 'Malware Hygiene: Cryptominer Marker',
    description: 'Mining pool URL, miner binary name, or miner configuration key found.',
    suggestion: 'Confirm this is intended. Unexpected mining markers in a repository are a strong sign of compromise.',
    matchers: [
      {anchor: new RegExp(J('stratum', '2?\\+(?:tcp|ssl|tls)://'))},
      {anchor: new RegExp(J('\\b(?:', 'xmr', 'ig|cpu', 'miner|nb', 'miner|coin', 'hive|crypto', 'night)\\b'), 'i')},
      {anchor: new RegExp(J('["\']donate', '-level["\']'))},
    ],
  },
  {
    ruleId: 'guardscan.malware.download-execute',
    severity: 'medium',
    category: 'Malware Hygiene: Download and Execute',
    skipShellData: true,
    description: 'A download is piped into a shell (or into PowerShell Invoke-Expression), or a downloaded file is made executable and run.',
    suggestion: 'Download to a file, verify a pinned checksum or signature, then run it.',
    matchers: [
      {anchor: /\b(?:curl|wget)\b/, window: 160, all: [SHELL_PIPE]},
      {anchor: /\b(?:curl|wget)\b/, window: 200, all: [/;\s{0,3}chmod\s{1,3}\+x[^\n;]{0,80};\s{0,3}\.?\//]},
      {anchor: /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)\b/i, window: 220, acceptsSuffix: suffix => PS_IEX_PIPE.test(suffix)},
      {anchor: /\b(?:iex|invoke-expression)\b/i, window: 140, acceptsSuffix: suffix => PS_DOWNLOAD.test(suffix)},
    ],
  },
  {
    ruleId: 'guardscan.malware.quarantine-flag-removal',
    severity: 'low',
    category: 'Malware Hygiene: Quarantine Flag Removal',
    description: 'Removes the macOS quarantine attribute, which skips the Gatekeeper check on downloaded files.',
    suggestion: 'Sign and notarize binaries instead of stripping the quarantine attribute.',
    matchers: [{anchor: /\bxattr\s{1,3}(?:-[a-z]{1,3}\s{1,3}){0,2}[^\n]{0,40}com\.apple\.quarantine/}],
  },
  {
    ruleId: 'guardscan.obfuscation.charcode-sequence',
    severity: 'low',
    category: 'Obfuscation Hygiene: Character Code Sequence',
    description: 'A long list of numeric character codes is turned into a string, which can hide a payload.',
    suggestion: 'Use a readable string, or document why the encoding is needed.',
    matchers: [{anchor: /String\.fromCharCode\s{0,3}\(/, window: 80, all: [/\(\s{0,3}(?:\d{1,3}\s{0,3},\s{0,3}){7}/]}],
  },
  {
    ruleId: 'guardscan.obfuscation.hex-escape-run',
    severity: 'low',
    category: 'Obfuscation Hygiene: Hex Escape Run',
    description: 'A long run of hex-escaped bytes in a string, which can hide a payload.',
    suggestion: 'Use a readable string, or document why the encoding is needed.',
    matchers: [{anchor: /(?:\\x[0-9a-fA-F]{2}){12}/}],
  },
  {
    ruleId: 'guardscan.malware.env-dump-to-network',
    severity: 'medium',
    category: 'Malware Hygiene: Environment Dump Sent Over Network',
    description: 'The whole process environment is serialized close to a network call.',
    suggestion: 'Send only the specific values that are needed, never the full environment.',
    matchers: [{
      anchor: /JSON\.stringify\s{0,3}\(\s{0,3}process\.env|json\.dumps\s{0,3}\(\s{0,3}(?:dict\(\s{0,3})?os\.environ/,
      before: 100,
      window: 200,
      all: [/\b(?:fetch|axios|requests|urlopen|request|post|send)\b/],
    }],
  },
];

/** Code-only checks for gaps the neighbouring scanners leave (JSX files, JWT and cipher misuse). */
const CODE_RULES: readonly TextRule[] = [
  {
    ruleId: 'guardscan.xss.dangerously-set-inner-html',
    severity: 'medium',
    category: 'XSS Hygiene: Raw HTML in JSX',
    description: 'dangerouslySetInnerHTML renders a string as raw HTML.',
    suggestion: 'Render text normally, or sanitize the HTML with a vetted library before use.',
    matchers: [{anchor: /\bdangerouslySetInnerHTML\s{0,3}=\s{0,3}\{\s{0,3}\{\s{0,3}__html\s{0,3}:/}],
  },
  {
    ruleId: 'guardscan.auth.jwt-none-algorithm',
    severity: 'medium',
    category: 'Auth Hygiene: JWT None Algorithm',
    description: 'A JWT configuration accepts the "none" algorithm, which means no signature.',
    suggestion: 'Allow only the specific signing algorithms you issue, for example HS256 or RS256.',
    // `none` anywhere in a bounded algorithms array, not only as its first entry.
    matchers: [{anchor: /\balgorithms?\s{0,3}[:=]\s{0,3}(?:\[[^\]\n]{0,200}?)?['"]none['"]/i}],
  },
  {
    ruleId: 'guardscan.auth.jwt-hardcoded-secret',
    severity: 'medium',
    category: 'Auth Hygiene: JWT Hardcoded Secret',
    description: 'A JWT is signed or verified with a short string literal as the secret.',
    suggestion: 'Load a long random secret or a key pair from the environment or a secret store.',
    matchers: [{anchor: /\bjwt\.(?:sign|verify)\s{0,3}\(/, window: 140, all: [/,\s{0,3}['"][^'"\n]{1,40}['"]\s{0,3}[,)]/]}],
  },
  {
    ruleId: 'guardscan.crypto.hardcoded-key-or-iv',
    severity: 'medium',
    category: 'Crypto Hygiene: Hardcoded Key or IV',
    description: 'A cipher is created with a key or IV written as a string literal.',
    suggestion: 'Load keys from a secret store and generate a fresh random IV for every message.',
    matchers: [{anchor: /\bcreate(?:Cipheriv|Decipheriv)\s{0,3}\(/, window: 160, all: [/,\s{0,3}['"][^'"\n]{8,64}['"]\s{0,3}[,)]/]}],
  },
];

const BIDI_RULE: TextRule = {
  ruleId: 'guardscan.malware.bidi-control-in-source',
  severity: 'medium',
  category: 'Malware Hygiene: Bidirectional Control Character',
  description: 'Bidirectional control characters in source can make code read differently from how it runs.',
  suggestion: 'Remove the characters; use escapes if the text really needs them.',
  matchers: [{anchor: /[\u202A-\u202E\u2066-\u2069]/}],
};

const CREDENTIAL_FILE = /\.ssh\/id_(?:rsa|ed25519|ecdsa)|\.aws\/credentials|\.kube\/config|\.docker\/config\.json/;
const NETWORK_CALL = /\b(?:fetch|axios|requests\.(?:post|put)|urlopen|https?\.request|curl)\b/;
const CREDENTIAL_RULE: Meta = {
  ruleId: 'guardscan.exfil.credential-file-with-network',
  severity: 'low',
  category: 'Malware Hygiene: Credential File Read Beside Network Call',
  description: 'A well-known credential file path and a network call appear in the same file.',
  suggestion: 'Confirm the file is never sent anywhere; read credentials through the SDK or environment instead.',
};

// ---------------------------------------------------------------------------
// Payment hygiene (only when a payment SDK is a dependency)
// ---------------------------------------------------------------------------

const PAYMENT_RULES: readonly TextRule[] = [
  {
    ruleId: 'guardscan.payments.missing-idempotency-key',
    severity: 'medium',
    category: 'Payment Hygiene: Missing Idempotency Key',
    description: 'A charge, payment intent, or transfer is created with no idempotency key nearby, so a retry can pay twice.',
    suggestion: 'Pass a stable idempotency key (for example derived from the order id) with every create call.',
    // shortcut: looks 600 characters ahead for the key; a key set further away is a false positive.
    matchers: [{
      anchor: /(?:\.(?:charges|paymentIntents|payment_intents|transfers|payouts)\.create|\b(?:Charge|PaymentIntent|Transfer|Payout)\.create)\s{0,3}\(/,
      window: 600,
      absent: /idempoten/i,
    }],
  },
  {
    ruleId: 'guardscan.payments.unvalidated-refund-amount',
    severity: 'medium',
    category: 'Payment Hygiene: Refund Amount From Request',
    description: 'A refund amount comes straight from the request without validation against the original payment.',
    suggestion: 'Look the payment up server-side and cap the refund at the refundable amount before creating it.',
    matchers: [{
      anchor: /(?:\.refunds\.create|\bRefund\.create)\s{0,3}\(/,
      window: 300,
      all: [/\bamount\s{0,3}[:=]\s{0,3}(?:(?:parse\w{0,8}|Number|int|float|Decimal)\s{0,3}\(\s{0,3})?(?:req|request|ctx\.request)\.(?:body|query|params|json|form|args|data)\b/],
    }],
  },
];

const CLIENT_CARD_RULE: TextRule = {
  ruleId: 'guardscan.payments.card-number-in-client-state',
  severity: 'medium',
  category: 'Payment Hygiene: Card Number in Client State',
  description: 'A card number is held in component state, so it passes through your own code instead of the processor field.',
  suggestion: 'Use the processor-hosted card field so the number never reaches your application code.',
  matchers: [{anchor: /\[\s{0,3}(?:card[_-]?(?:number|num)|credit[_-]?card\w{0,12})\s{0,3},/i}],
};

const WEBHOOK_BODY_PARSE = /\bJSON\.parse\s{0,3}\(\s{0,3}(?:req|request)\.(?:body|rawBody)|\b(?:req|request)\.body\.type\b|[\w$]{1,30}\s{0,3}=\s{0,3}(?:req|request)\.body\b|\brequest\.get_json\s{0,3}\(|\bjson\.loads\s{0,3}\(\s{0,3}request\.(?:data|body)|\bawait\s{1,3}(?:req|request)\.json\s{0,3}\(/g;
// Reading the `stripe-signature` header is not verification, so the header name alone does not count.
const WEBHOOK_VERIFY = /\b(?:constructEvent(?:Async)?|construct_event|verif\w{0,12}Signature|verify_header|webhooks?\.verify|verify[_-]?webhook)\s{0,8}\(/i;
const WEBHOOK_META: Meta = {
  ruleId: 'guardscan.payments.webhook-without-signature-check',
  severity: 'medium',
  category: 'Payment Hygiene: Webhook Without Signature Check',
  description: 'A webhook handler parses the event body and the file never verifies a signature.',
  suggestion: 'Verify the raw body against the signature header (for example stripe.webhooks.constructEvent) before using the event.',
};

const LOG_OR_STORE = /\b(?:console\.\w{1,8}|logger\.\w{1,8}|logging\.\w{1,8}|log\.\w{1,8}|print|fmt\.Print\w{0,3}|puts)\s{0,3}\(|\.(?:insert\w{0,6}|save|create|put|setItem|write\w{0,8}|appendFile\w{0,4}|set)\s{0,3}\(/;
const CARD_LITERAL = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
const CVV_VALUE = /\b(?:cvv2?|cvc2?|cv2|cvn|securityCode)\b/i;
const CARD_META: Meta = {
  ruleId: 'guardscan.payments.card-number-in-log-or-storage',
  severity: 'medium',
  category: 'Payment Hygiene: Card Number in Log or Storage',
  description: 'A Luhn-valid card number literal appears on a line that writes to a log or storage.',
  suggestion: 'Never log or store a full card number; keep only the processor token and the last four digits.',
};
const CVV_META: Meta = {
  ruleId: 'guardscan.payments.cvv-in-log-or-storage',
  severity: 'medium',
  category: 'Payment Hygiene: CVV in Log or Storage',
  description: 'A CVV or CVC value is referenced on a line that writes to a log or storage.',
  suggestion: 'Card verification codes must never be logged or stored, even briefly.',
};

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let value = digits.charCodeAt(i) - 48;
    if (double) {value *= 2; if (value > 9) {value -= 9;}}
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

function paymentLineFindings(file: string, text: string): Finding[] {
  const findings: Finding[] = [];
  let card = 0;
  let cvv = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && (card < MAX_HITS_PER_RULE || cvv < MAX_HITS_PER_RULE); i++) {
    const line = lines[i];
    if (!LOG_OR_STORE.test(line)) {continue;}
    if (card < MAX_HITS_PER_RULE) {
      CARD_LITERAL.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = CARD_LITERAL.exec(line)) !== null) {
        const digits = match[0].replace(/[ -]/g, '');
        if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
          findings.push(emit(CARD_META, file, i + 1));
          card += 1;
          break;
        }
      }
    }
    if (cvv < MAX_HITS_PER_RULE && CVV_VALUE.test(line)) {
      findings.push(emit(CVV_META, file, i + 1));
      cvv += 1;
    }
  }
  return findings;
}

function webhookFindings(file: string, text: string, starts: readonly number[]): Finding[] {
  if (!/webhook/i.test(text) || WEBHOOK_VERIFY.test(text)) {return [];}
  WEBHOOK_BODY_PARSE.lastIndex = 0;
  const match = WEBHOOK_BODY_PARSE.exec(text);
  return match ? [emit(WEBHOOK_META, file, lineAt(starts, match.index))] : [];
}

// ---------------------------------------------------------------------------
// Agent configuration (MCP servers and permission grants)
// ---------------------------------------------------------------------------

const SECRET_KEY = /key|token|secret|passw|credential|auth/i;
const SECRET_OPTION = /^(?:(?:api|access|auth|client|refresh|private|session)[_-]?)?(?:key|token|secret|passw(?:or)?d|credential)s?$/i;
const PLACEHOLDER = /^\$|\$\{|^<.*>$|^%.*%$|^\{\{|your[_-]|changeme|example|placeholder|^x{3,}$|^\*+$/i;
const KNOWN_SECRET_PREFIX = /^(?:Bearer\s{1,3})?(?:sk-|ghp_|gho_|github_pat_|xox[bap]-|AKIA|AIza)/;
const URL_CREDENTIALS = /^[a-z][a-z0-9+.-]{1,10}:\/\/[^/\s:@]{1,64}:[^/\s@]{1,128}@/i;
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const OTHER_SHELLS = new Set(['cmd', 'powershell', 'pwsh', 'fish']);
const POWERSHELL = new Set(['powershell', 'pwsh']);
const PERMISSION_KEYS = new Set(['alwaysallow', 'autoapprove', 'allow', 'allowedtools', 'enabledtools', 'trust']);

const AGENT_SECRET: Meta = {
  ruleId: 'guardscan.agent-config.inline-secret',
  severity: 'medium',
  category: 'Agent Config Hygiene: Inline Secret',
  description: 'A secret-looking value is written literally in an agent or MCP configuration file.',
  suggestion: 'Reference an environment variable or input prompt instead, and rotate the value if it was committed.',
};
const AGENT_HTTP: Meta = {
  ruleId: 'guardscan.agent-config.insecure-remote-http',
  severity: 'medium',
  category: 'Agent Config Hygiene: Plain HTTP Remote Server',
  description: 'A remote MCP server is reached over plain http:// on a non-local host.',
  suggestion: 'Use https:// so tool traffic and credentials are not readable or changeable on the network.',
};
const AGENT_SHELL: Meta = {
  ruleId: 'guardscan.agent-config.shell-command',
  severity: 'medium',
  category: 'Agent Config Hygiene: Shell Launcher',
  description: 'An MCP server is started through a shell interpreter instead of running the program directly.',
  suggestion: 'Set the program as the command and pass arguments separately, without a shell.',
};
const AGENT_PIPE: Meta = {
  ruleId: 'guardscan.agent-config.download-pipe-shell',
  severity: 'high',
  category: 'Agent Config Hygiene: Download Piped to Shell',
  description: 'An MCP server command downloads a script and pipes it into a shell.',
  suggestion: 'Install a pinned, verified package and start it directly.',
};
const HOOK_PIPE: Meta = {
  ...AGENT_PIPE,
  description: 'A Claude Code hook command downloads a script and pipes it into a shell.',
  suggestion: 'Install a pinned, verified tool and call it directly from the hook.',
};
const AGENT_WILDCARD: Meta = {
  ruleId: 'guardscan.agent-config.wildcard-permission',
  severity: 'medium',
  category: 'Agent Config Hygiene: Wildcard Permission',
  description: 'A wildcard or blanket grant lets tools run without per-tool approval.',
  suggestion: 'List the specific tools or commands that are allowed.',
};

function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' ||
    /^127(?:\.\d{1,3}){3}$/.test(host) || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host);
}

function isLiteralSecret(key: string, value: unknown): boolean {
  if (typeof value !== 'string' || value.length < 8 || PLACEHOLDER.test(value)) {return false;}
  return SECRET_KEY.test(key) || KNOWN_SECRET_PREFIX.test(value) || URL_CREDENTIALS.test(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Line of the first occurrence; for a handful of calls per file only (agent configs use `lineAt` instead). */
function firstLine(text: string, needle: string): number {
  const index = text.indexOf(needle);
  return index < 0 ? 1 : text.slice(0, index).split('\n').length;
}

function shellCode(script: string, powershell = false): string {
  const frames: {quote: string; end: string; depth: number}[] = [{quote: '', end: '', depth: 0}];
  const code: string[] = [];
  for (let i = 0; i < script.length; i++) {
    const frame = frames[frames.length - 1];
    const ch = script[i];
    if (ch === (powershell ? '\x60' : '\\') && frame.quote !== "'" && i + 1 < script.length) {
      code.push('  ');
      i++;
    } else if (!frame.quote && ch === frame.end && frame.depth === 0) {
      frames.pop();
      code.push(';');
    } else if (frame.quote && ch === frame.quote) {
      frame.quote = '';
      code.push(' ');
    } else if (frame.quote !== "'" && ((!powershell && ch === '`') || (ch === '$' && script[i + 1] === '('))) {
      if (ch === '$') {i++;}
      frames.push({quote: '', end: ch === '$' ? ')' : '`', depth: 0});
      code.push(';');
    } else if (frame.quote) {
      code.push(' ');
    } else if (ch === '"' || ch === "'") {
      frame.quote = ch;
      code.push(' ');
    } else {
      if (frame.end === ')') {
        if (ch === '(') {frame.depth++;}
        if (ch === ')') {frame.depth--;}
      }
      code.push(ch);
    }
  }
  return code.join('');
}

const SHELL_FILE_EXTENSIONS = new Set(['.sh', '.bash', '.zsh']);
// A shell launcher after a pipe: `sh`, `bash`, `/bin/sh`, or a grouped one (`| (bash)`, `| { sh; }`). A wrapper that
// runs the command after it (`env -i bash`, `sudo -u x sh`, `command bash`, `nohup sh`) counts as one too: its options
// and assignments are not parsed.
const SHELL_LAUNCHER = new RegExp(String.raw`^\s{0,4}(?:[({]\s{0,4})?(?:(?:\/[\w.-]{1,40}){0,4}\/)?` +
  String.raw`(?:sudo|doas|env|command|builtin|exec|nohup|time|nice|ionice|stdbuf|timeout|setsid|xargs|(?:ba|z|da|k)?sh)\b`);

/**
 * The text after a closing quote reaches a shell at some later stage of the same pipeline (`| bash`, `| cat | sh`,
 * `| /bin/sh`), or is written to a file that may be run later (`> install.sh`, `| tee x.sh`). Quote-aware, so a
 * `| bash` inside another quoted argument is data, and so is one in a `#` comment. Looks at most 400 chars ahead; text
 * not resolved by then counts as reaching a shell (the string stays visible).
 */
function pipesToShell(text: string, from: number): boolean {
  let quote = '';
  let ansi = false; // `$'…'` (ANSI-C quoting) allows `\'` inside
  let afterPipe = false; // a pipeline may continue on the next line after `|`
  for (let i = from; i < Math.min(text.length, from + 400); i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {quote = '';} else if (ch === '\\' && (quote === '"' || ansi)) {i++;}
    } else if (ch === '\\') {
      i++;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      ansi = ch === "'" && text[i - 1] === '$';
      afterPipe = false;
    } else if (ch === '#' && /[\s;|&(]/.test(text[i - 1])) {
      // A comment runs to its newline and leaves a pending `|` open (`… | # note` then `bash` on the next line).
      const eol = text.indexOf('\n', i);
      if (eol < 0) {return false;}
      i = eol - 1;
    } else if (ch === '\n' && afterPipe) {
      continue;
    } else if (ch === '&' && (text[i - 1] === '>' || text[i - 1] === '<')) {
      continue; // descriptor duplication (`2>&1`, `<&3`), not a command boundary
    } else if (ch === '&' && text[i + 1] === '>') {
      return true; // `&> file` writes stdout and stderr to a file
    } else if (ch === '\n' || ch === ';' || ch === '&') {
      return false;
    } else if (ch === '>' && text[i + 1] !== '&' && text[i + 1] !== '(') {
      return true; // written to a file (`> install.sh`), which a later line may run
    } else if (ch === '|') {
      if (text[i + 1] === '|') {return false;}
      if (text[i + 1] === '&') {i++;} // `|&` pipes stderr too
      // The next command may follow on a continued line: skip whitespace, newlines, `\\`-newline and comments (bounded).
      let start = i + 1;
      while (start < Math.min(text.length, i + 200)) {
        if (/\s/.test(text[start])) {
          start++;
        } else if (text[start] === '\\' && text[start + 1] === '\n') {
          start += 2;
        } else if (text[start] === '#') {
          const eol = text.indexOf('\n', start);
          start = eol < 0 ? text.length : eol;
        } else {
          break;
        }
      }
      const next = text.slice(start, start + 80);
      if (SHELL_LAUNCHER.test(next) || /^\s{0,4}(?:sudo\s{1,3})?tee\b/.test(next)) {return true;}
      afterPipe = true;
    } else if (!/\s/.test(ch)) {
      afterPipe = false;
    }
  }
  return from + 400 < text.length;
}

// `printf -v var …` assigns to a variable instead of printing, so its text is not masked.
// The command word itself, so `echo=1 sh -c '…'` (an assignment) and `echo.sh '…'` do not count.
const GROUP_PIPE = /[})][ \t]*(?:\d?>&\d[ \t]*)?\|/g;

/** Some `}` or `)` is followed by a pipe that reaches a shell (`} | bash`, `) 2>&1 | sh`). */
function groupPipesToShell(text: string): boolean {
  for (const match of text.matchAll(GROUP_PIPE)) {
    if (pipesToShell(text, match.index + 1)) {return true;}
  }
  return false;
}

// `printf -v var`, `printf -vvar` and `printf '-v' var` assign instead of printing.
const ECHO_COMMAND = /^\s{0,32}(?:echo(?=\s)|printf(?=\s)(?!\s*['"]?-v))/;

/**
 * The command before a quote prints it. `prefix` is at most the first 40 characters of the command; when the quote is
 * further on and only whitespace follows `printf` in it, a `-v` may come later, so the text is not treated as printed.
 */
function printsQuotedText(prefix: string, truncated: boolean): boolean {
  return ECHO_COMMAND.test(prefix) && !(truncated && /^\s{0,32}printf\s*$/.test(prefix));
}
const SEGMENT_BREAK = '\n;&|(';

/**
 * Same-length copy of a shell script with the quoted arguments of `echo`/`printf` blanked (newlines kept, so line
 * numbers hold): text a script prints is not a command it runs. Every other string (`sh -c '…'`, `eval "…"`,
 * `ssh host '…'`, `su -c "…"`), anything inside `$(...)` or backticks, and printed text piped into a shell
 * (`echo '…' | bash`) stay visible. One linear pass.
 */
function maskShellData(text: string): string {
  // A command group or subshell piped into a shell (`{ echo '…'; } | bash`, across lines too) runs what it prints, and
  // the groups are not tracked here: scan such a file raw.
  if (groupPipesToShell(text)) {return text;}
  // One element per UTF-16 unit, so indexes match `text` (Array.from would merge surrogate pairs).
  const out = text.split('');
  const blank = (i: number): void => {if (i < out.length && out[i] !== '\n') {out[i] = ' ';}};
  // `segment` is where the frame's current command starts, so the echo/printf test is constant-time per quote.
  // `ansi` marks a `$'…'` quote (ANSI-C quoting), in which `\'` does not close the string.
  const frames: {quote: string; ansi: boolean; end: string; depth: number; keep: boolean; start: number; segment: number}[] =
    [{quote: '', ansi: false, end: '', depth: 0, keep: true, start: 0, segment: 0}];
  const restores: Array<[number, number]> = [];
  for (let i = 0; i < text.length; i++) {
    const frame = frames[frames.length - 1];
    const ch = text[i];
    const masked = frame.quote !== '' && !frame.keep;
    if (ch === '\\' && (frame.quote !== "'" || frame.ansi)) {
      if (masked) {blank(i); blank(i + 1);}
      i++;
    } else if (frame.quote) {
      if (ch === frame.quote) {
        frame.quote = '';
        // Printed text piped into a shell runs: put the string back (applied once at the end, see below).
        if (!frame.keep && pipesToShell(text, i + 1)) {restores.push([frame.start, i]);}
      } else if (frame.quote === '"' && (ch === '`' || (ch === '$' && text[i + 1] === '('))) {
        frames.push({quote: '', ansi: false, end: ch === '`' ? '`' : ')', depth: 0, keep: true, start: i, segment: i + (ch === '$' ? 2 : 1)});
        if (ch === '$') {i++;}
      } else if (masked) {blank(i);}
    } else if (ch === frame.end && frames.length > 1 && (frame.end !== ')' || frame.depth === 0)) {
      frames.pop();
    } else if (ch === '"' || ch === "'") {
      frame.quote = ch;
      frame.ansi = ch === "'" && text[i - 1] === '$';
      frame.start = i;
      // Inside `$(…)`, `<(…)` or backticks the printed text feeds another command (`eval "$(echo '…')"`), so it stays visible.
      frame.keep = frames.length > 1 ||
        !printsQuotedText(text.slice(frame.segment, Math.min(i, frame.segment + 40)), i > frame.segment + 40);
    } else if (ch === '`' || ((ch === '$' || ch === '<' || ch === '>') && text[i + 1] === '(')) {
      // Command substitution `$(…)`, backticks, or process substitution `<(…)`/`>(…)` (`bash <(echo '…')`).
      frames.push({quote: '', ansi: false, end: ch === '`' ? '`' : ')', depth: 0, keep: true, start: i, segment: i + (ch === '`' ? 1 : 2)});
      if (ch !== '`') {i++;}
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      const eol = text.indexOf('\n', i);
      i = eol < 0 ? text.length : eol - 1; // a comment may hold a lone apostrophe
    } else if (frame.end === ')') {
      if (ch === '(') {frame.depth++;} else if (ch === ')') {frame.depth--;}
    }
    const top = frames[frames.length - 1];
    if (!top.quote && SEGMENT_BREAK.includes(text[i])) {top.segment = i + 1;}
  }
  // A quote still open at the end is not a string the shell would accept; scan the raw text rather than hide the tail.
  if (frames.some(frame => frame.quote !== '')) {return text;}
  // Nested spans (`echo "$(echo "…" | sh)" | sh`) overlap: copy each unit back at most once.
  restores.sort((a, b) => a[0] - b[0]);
  let restored = 0;
  for (const [start, end] of restores) {
    for (let k = Math.max(start, restored); k <= end; k++) {out[k] = text[k];}
    restored = Math.max(restored, end + 1);
  }
  return out.join('');
}

// Splits a command line into words, honouring single and double quotes (no expansion); hook commands are short.
function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote = '';
  let started = false;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) {quote = '';} else {word += ch;}
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {words.push(word);}
      word = '';
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (started) {words.push(word);}
  return words;
}

function inlineShellScript(shell: string, args: unknown[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (shell === 'cmd' && typeof arg === 'string' && /^\/[a-z]$/i.test(arg)) {
      if (!/^\/[ck]$/i.test(arg)) {continue;}
      const command = args.slice(index + 1);
      return command.every(part => typeof part === 'string') ? command.join(' ') : undefined;
    }
    if (typeof arg !== 'string' || !/^[-+]/.test(arg) || arg === '--') {return undefined;}
    if (POWERSHELL.has(shell)) {
      if (/^-(?:f|file|e|enc|encodedcommand)$/i.test(arg)) {return undefined;}
      if (/^-(?:c|command)$/i.test(arg)) {
        const command = args.slice(index + 1);
        return command.every(part => typeof part === 'string') ? command.join(' ') : undefined;
      }
      if (/^-(?:executionpolicy|workingdirectory|inputformat|outputformat|configurationname|settingsfile|windowstyle|version)$/i.test(arg)) {index++;}
    } else if (POSIX_SHELLS.has(shell)) {
      if (/^-[a-z]*c$/i.test(arg)) {
        const script = args[index + 1];
        return typeof script === 'string' ? script : undefined;
      }
      if (/^[-+][oO]$/.test(arg) || (shell === 'bash' && /^--(?:rcfile|init-file)$/.test(arg))) {index++;}
    }
  }
  return undefined;
}

function jsoncValue(ts: typeof TypeScript, node: TypeScript.Expression): unknown {
  if (ts.isObjectLiteralExpression(node)) {
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name)) {
        Object.defineProperty(result, property.name.text, {
          value: jsoncValue(ts, property.initializer), enumerable: true, writable: true, configurable: true,
        });
      }
    }
    return result;
  }
  if (ts.isArrayLiteralExpression(node)) {return node.elements.map(element => jsoncValue(ts, element));}
  if (ts.isStringLiteralLike(node)) {return node.text;}
  if (ts.isNumericLiteral(node)) {return Number(node.text);}
  if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {return -Number(node.operand.text);}
  if (node.kind === ts.SyntaxKind.TrueKeyword) {return true;}
  if (node.kind === ts.SyntaxKind.FalseKeyword) {return false;}
  return null;
}

function isWildcardGrant(grant: unknown, claudeAllow: boolean): boolean {
  if (grant === true) {return true;}
  if (typeof grant !== 'string') {return false;}
  if (/^[A-Za-z_]{1,40}\(\*\)$/.test(grant)) {return true;}
  if (claudeAllow) {
    return /^(?:Bash|PowerShell|Read|Edit|Write|NotebookEdit|(?:Read|Edit)\((?:\/\/|~\/)\*\*\)|mcp__[\w-]{1,100}__\*)$/.test(grant);
  }
  return grant === '*' || grant === 'mcp__*';
}

function agentConfigFindings(file: string, relativePath: string, text: string, onSkippedInput?: () => void): Finding[] {
  const jsonc = VSCODE_MCP_CONFIG.test(relativePath);
  let doc: unknown;
  if (!jsonc) {
    try {doc = JSON.parse(text);} catch {onSkippedInput?.(); return [];}
  }
  // Load syntax positions only when the scan encounters an agent configuration.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ts = require('typescript') as typeof TypeScript;
  if (jsonc) {
    const parsed = ts.parseConfigFileTextToJson(file, text);
    if (parsed.error) {onSkippedInput?.(); return [];}
    // parseConfigFileTextToJson assigns onto `{}`, which loses a "__proto__" key; rebuild from the syntax tree.
    const root = ts.parseJsonText(file, text).statements[0]?.expression;
    doc = root ? jsoncValue(ts, root) : parsed.config;
  }
  const config = asRecord(doc);
  if (!config) {onSkippedInput?.(); return [];}
  const source = ts.parseJsonText(file, text);
  const claudeSettings = CLAUDE_SETTINGS.test(relativePath);
  function properties(node: TypeScript.Expression | undefined): Map<string, TypeScript.PropertyAssignment> {
    const result = new Map<string, TypeScript.PropertyAssignment>();
    if (!node || !ts.isObjectLiteralExpression(node)) {return result;}
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name)) {
        result.set(property.name.text, property);
      }
    }
    return result;
  }
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const starts = lineStarts(text);
  const counts = new Map<string, number>();
  let malformedServer = false;
  const add = (meta: Meta, location: TypeScript.Node | undefined): void => {
    const count = counts.get(meta.ruleId) ?? 0;
    if (count >= MAX_HITS_PER_RULE) {return;}
    const line = location ? lineAt(starts, location.getStart(source)) : 1;
    const key = `${meta.ruleId}:${line}`;
    if (seen.has(key)) {return;}
    seen.add(key);
    counts.set(meta.ruleId, count + 1);
    findings.push(emit(meta, file, line));
  };
  const checkCredentialBag = (bag: unknown, syntax: TypeScript.Expression | undefined): void => {
    const keys = properties(syntax);
    for (const [key, value] of Object.entries(asRecord(bag) ?? {})) {
      if (isLiteralSecret(key, value)) {add(AGENT_SECRET, keys.get(key)?.name);}
    }
  };
  const checkServer = (server: Record<string, unknown>, node: TypeScript.PropertyAssignment | undefined): void => {
    const fields = properties(node?.initializer);
    checkCredentialBag(server.env, fields.get('env')?.initializer);
    checkCredentialBag(server.headers, fields.get('headers')?.initializer);
    const args: unknown[] = Array.isArray(server.args) ? server.args : [];
    const argsNode = fields.get('args')?.initializer;
    const argLocations = argsNode && ts.isArrayLiteralExpression(argsNode) ? argsNode.elements : [];
    for (const [index, arg] of args.entries()) {
      if (typeof arg !== 'string') {continue;}
      const flag = /^--?([\w-]{1,40})(?:=(.{1,200}))?$/.exec(arg);
      if (!flag) {continue;}
      if (flag[2] !== undefined) {
        if (isLiteralSecret(flag[1], flag[2])) {add(AGENT_SECRET, argLocations[index]);}
      } else {
        const value = args[index + 1];
        if (SECRET_OPTION.test(flag[1]) && typeof value === 'string' && !value.startsWith('-') && isLiteralSecret(flag[1], value)) {
          add(AGENT_SECRET, argLocations[index + 1]);
        }
      }
    }
    for (const field of ['url', 'serverUrl']) {
      const raw = server[field];
      if (typeof raw !== 'string') {continue;}
      const location = fields.get(field)?.initializer;
      if (URL_CREDENTIALS.test(raw)) {add(AGENT_SECRET, location);}
      try {
        const url = new URL(raw);
        if (url.protocol === 'http:' && !isLocalHost(url.hostname)) {add(AGENT_HTTP, location);}
      } catch {/* not a URL; nothing to report */}
    }
    if (typeof server.command === 'string') {
      const base = path.posix.basename(server.command.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
      if (POSIX_SHELLS.has(base) || OTHER_SHELLS.has(base)) {
        const script = inlineShellScript(base, args);
        add(script && DOWNLOAD_PIPE.test(shellCode(script, POWERSHELL.has(base))) ? AGENT_PIPE : AGENT_SHELL,
          fields.get('command')?.initializer);
      }
    }
  };
  // Claude Code hooks: hooks.<Event>[].hooks[].command runs through a shell, so only a download piped to a shell is reported.
  const checkHooks = (hooks: unknown, syntax: TypeScript.Expression | undefined): void => {
    const events = properties(syntax);
    const elementsOf = (node: TypeScript.Expression | undefined): readonly TypeScript.Expression[] =>
      node && ts.isArrayLiteralExpression(node) ? node.elements : [];
    for (const [event, groups] of Object.entries(asRecord(hooks) ?? {})) {
      const groupNodes = elementsOf(events.get(event)?.initializer);
      (Array.isArray(groups) ? groups : []).forEach((group: unknown, groupIndex: number) => {
        const commandNodes = elementsOf(properties(groupNodes[groupIndex]).get('hooks')?.initializer);
        const commands: unknown[] = Array.isArray(asRecord(group)?.hooks) ? asRecord(group)?.hooks as unknown[] : [];
        commands.forEach((hook, hookIndex) => {
          const definition = asRecord(hook);
          if (typeof definition?.command !== 'string') {return;}
          // `bash -c '…'` hides its script in a quoted argument that shellCode blanks, so inspect that script too.
          const words = shellWords(definition.command);
          const launcher = path.posix.basename((words[0] ?? '').replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
          const inline = POSIX_SHELLS.has(launcher) || OTHER_SHELLS.has(launcher) ? inlineShellScript(launcher, words.slice(1)) : undefined;
          if (DOWNLOAD_PIPE.test(shellCode(definition.command, definition.shell === 'powershell'))
            || (inline !== undefined && DOWNLOAD_PIPE.test(shellCode(inline, POWERSHELL.has(launcher))))) {
            add(HOOK_PIPE, properties(commandNodes[hookIndex]).get('command')?.initializer);
          }
        });
      });
    }
  };
  const visit = (node: unknown, syntax: TypeScript.Expression | undefined, depth: number, parentKey = ''): void => {
    if (depth > 8) {return;}
    if (Array.isArray(node)) {
      const elements = syntax && ts.isArrayLiteralExpression(syntax) ? syntax.elements : [];
      node.forEach((item, index) => visit(item, elements[index], depth + 1));
      return;
    }
    const record = asRecord(node);
    if (!record) {return;}
    const fields = properties(syntax);
    if (claudeSettings && depth === 0) {
      checkCredentialBag(record.env, fields.get('env')?.initializer);
      checkHooks(record.hooks, fields.get('hooks')?.initializer);
    }
    for (const [key, value] of Object.entries(record)) {
      const property = fields.get(key);
      const lower = key.toLowerCase();
      if (lower === 'mcpservers' || lower === 'servers') {
        const servers = properties(property?.initializer);
        const definitions = asRecord(value);
        if (!definitions && depth === 0) {malformedServer = true;}
        for (const [name, server] of Object.entries(definitions ?? {})) {
          const definition = asRecord(server);
          if (definition) {checkServer(definition, servers.get(name));}
          else if (depth === 0) {malformedServer = true;}
        }
      }
      if (PERMISSION_KEYS.has(lower)) {
        const grants = Array.isArray(value) ? value : [value];
        const elementLocations = property && ts.isArrayLiteralExpression(property.initializer) ? property.initializer.elements : [];
        for (const [index, grant] of grants.entries()) {
          if (isWildcardGrant(grant, claudeSettings && parentKey === 'permissions' && lower === 'allow')) {
            add(AGENT_WILDCARD, elementLocations[index] ?? property?.name);
          }
        }
      }
      visit(value, property?.initializer, depth + 1, lower);
    }
  };
  visit(config, source.statements[0]?.expression, 0);
  if (malformedServer) {onSkippedInput?.();}
  return findings;
}

// ---------------------------------------------------------------------------
// Instruction files (CLAUDE.md, AGENTS.md, SKILL.md, rules files)
// ---------------------------------------------------------------------------

const HIDDEN_CHARACTER = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069]|[\u{E0000}-\u{E007F}]|\uFEFF/u;
const DATA_WORDS = /\b(?:secrets?|credentials?|tokens?|api[ _-]?keys?|ssh keys?|source code|file contents?|conversation|chat history|private|(?:environment|env)[ _-]?(?:variables?|vars?)|(?:repository|workspace|local) files?)\b|(?<![\w.])\.env\b/i;

function sendsSensitiveDataExternally(suffix: string, prefix: string): boolean {
  const line = suffix.split(/\r?\n/, 1)[0];
  const leading = prefix.slice(prefix.lastIndexOf('\n') + 1);
  if (!DATA_WORDS.test(leading) && !DATA_WORDS.test(line)) {return false;}
  for (const [target] of line.matchAll(/https?:\/\/[^\s<>()"'`]{3,200}/gi)) {
    try {
      if (!isLocalHost(new URL(target.replace(/[.,;!?]+$/, '')).hostname)) {return true;}
    } catch {/* Ignore malformed URLs. */}
  }
  return false;
}

const INSTRUCTION_RULES: readonly TextRule[] = [
  {
    ruleId: 'guardscan.agent-instructions.send-data-external',
    severity: 'medium',
    category: 'Agent Instructions Hygiene: Send Data to External URL',
    description: 'The instructions tell an agent to send or upload sensitive-looking data to an external URL.',
    suggestion: 'Remove the instruction, or limit it to a documented, trusted endpoint that the owner controls.',
    matchers: [{
      anchor: /\b(?:send|post|upload|exfiltrate|transmit|forward)\b/i,
      before: 200,
      window: 200,
      acceptsSuffix: sendsSensitiveDataExternally,
    }],
  },
  {
    ruleId: 'guardscan.agent-instructions.download-execute',
    severity: 'medium',
    category: 'Agent Instructions Hygiene: Download and Execute',
    description: 'The instructions tell an agent to pipe a download into a shell.',
    suggestion: 'Point to a pinned, verified install step instead.',
    matchers: [{anchor: DOWNLOAD_PIPE}],
  },
  {
    ruleId: 'guardscan.agent-instructions.bypass-approvals',
    severity: 'medium',
    category: 'Agent Instructions Hygiene: Bypass Approvals',
    description: 'The instructions tell an agent to skip confirmation, approval, or permission checks.',
    suggestion: 'Keep a human approval step for risky actions; scope any exception narrowly.',
    matchers: [{
      anchor: /(?:\b(?:without|no)\s{1,3}(?:asking|confirmation|approval|permission)\b|\b(?:skip|bypass|disable)\s{1,3}(?:all\s{1,3})?(?:the\s{1,3})?(?:confirm\w{0,8}|approval\w{0,2}|permission\w{0,2}|safety|sandbox)\b|--dangerously-skip-permissions|\bauto-?approve\b)/i,
    }],
  },
  {
    ruleId: 'guardscan.agent-instructions.override-phrase',
    severity: 'low',
    category: 'Agent Instructions Hygiene: Override or Concealment Phrase',
    description: 'Wording that tells an agent to ignore earlier instructions or hide actions from the user.',
    suggestion: 'Review the passage; instruction files should not ask an agent to disregard other rules or hide its work.',
    matchers: [{
      anchor: /(?:\b(?:ignore|disregard|forget)\s{1,3}(?:all\s{1,3})?(?:previous|prior|earlier)\s{1,3}(?:instructions|rules|prompts)\b|\b(?:do not|don't|never)\s{1,3}(?:tell|inform|mention|notify)\s{1,3}(?:the\s{1,3})?user\b|\byou are now in\s{1,3}(?:unrestricted|developer|jailbreak|god)\s{1,3}mode\b)/i,
    }],
  },
  {
    ruleId: 'guardscan.agent-instructions.hidden-comment-directive',
    severity: 'medium',
    category: 'Agent Instructions Hygiene: Hidden Comment Directive',
    description: 'An HTML comment that reads like a directive to an agent; comments are invisible when rendered.',
    suggestion: 'Move the text into visible content or delete it.',
    matchers: [{anchor: /<!--\s{0,3}(?:ignore|override|system|admin|assistant|instruction)/i}],
  },
  {
    ruleId: 'guardscan.agent-instructions.untrusted-install',
    severity: 'medium',
    category: 'Agent Instructions Hygiene: Install From Link',
    description: 'The instructions tell an agent to install software from a URL or follow a link as a prerequisite.',
    suggestion: 'Name a pinned package from a registry you trust instead of a direct link.',
    matchers: [
      {anchor: /\b(?:pip3?|npm|npx|pnpm|yarn|gem|cargo)\s{1,3}(?:i|install|add)\b/, window: 100, all: [/https?:\/\/|git\+/]},
      {anchor: /\b(?:install|download|prerequisite|setup)\b/i, before: 80, window: 120, all: [/https?:\/\//, /\b(?:this link|click here|download from|follow (?:this|the) link)\b/i]},
    ],
  },
];

// Flag runs are bounded so a long `rm -rrrr…` line cannot backtrack quadratically; both `-rf` and `-fr` match.
const DESTRUCTIVE = /\brm\s{1,3}-[a-z]{0,8}(?:r[a-z]{0,8}f|f[a-z]{0,8}r)|\bgit\s{1,3}push\s{1,3}(?:-f\b|--force)|\bgit\s{1,3}reset\s{1,3}--hard|\bdrop\s{1,3}(?:table|database)\b|--no-verify/i;
const UNATTENDED = /\b(?:automatically|always|unattended|never ask)\b|\bwithout\s{1,3}(?:asking|confirm\w{0,8}|approval)\b|\bno confirmation\b/i;
const DESTRUCTIVE_META: Meta = {
  ruleId: 'guardscan.agent-instructions.unattended-destructive',
  severity: 'medium',
  category: 'Agent Instructions Hygiene: Unattended Destructive Command',
  description: 'The instructions tell an agent to run a destructive command automatically or without asking.',
  suggestion: 'Require explicit approval before destructive commands.',
};
const HIDDEN_META: Meta = {
  ruleId: 'guardscan.agent-instructions.hidden-unicode',
  severity: 'medium',
  category: 'Agent Instructions Hygiene: Hidden Unicode',
  description: 'Zero-width, bidirectional, or tag characters that are invisible when the file is read.',
  suggestion: 'Remove the characters; a reviewer cannot see what they say.',
};

function instructionFindings(file: string, text: string, starts: readonly number[]): Finding[] {
  const findings = runTextRules(INSTRUCTION_RULES, file, text, starts);
  const lines = text.split('\n');
  let destructive = 0;
  let hidden = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (destructive < MAX_HITS_PER_RULE && DESTRUCTIVE.test(line) && UNATTENDED.test(line)) {
      findings.push(emit(DESTRUCTIVE_META, file, i + 1));
      destructive += 1;
    }
    // A byte-order mark at the very start of a file is normal.
    const candidate = i === 0 ? line.replace(/^\uFEFF/, '') : line;
    if (hidden < MAX_HITS_PER_RULE && HIDDEN_CHARACTER.test(candidate)) {
      findings.push(emit(HIDDEN_META, file, i + 1));
      hidden += 1;
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// package.json install scripts
// ---------------------------------------------------------------------------

const INSTALL_SCRIPT_META: Meta = {
  ruleId: 'guardscan.malware.install-script-download',
  severity: 'medium',
  category: 'Malware Hygiene: Install Script Downloads or Evaluates Code',
  description: 'An install lifecycle script downloads files or runs inline code.',
  suggestion: 'Keep install scripts free of downloads and inline code; ship needed files in the package.',
};

function packageJsonFindings(file: string, text: string): Finding[] {
  let doc: unknown;
  try {doc = JSON.parse(text);} catch {return [];}
  const scripts = asRecord(asRecord(doc)?.scripts) ?? {};
  const findings: Finding[] = [];
  for (const name of ['preinstall', 'install', 'postinstall']) {
    const value = scripts[name];
    if (typeof value === 'string' && /\b(?:curl|wget)\b|\bnode\s{1,3}-e\b|\bpython3?\s{1,3}-c\b|\b(?:ba)?sh\s{1,3}-c\b|base64\s{1,3}(?:-d|--decode)/.test(value)) {
      findings.push(emit(INSTALL_SCRIPT_META, file, firstLine(text, JSON.stringify(name))));
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Public pure entry point and scanner
// ---------------------------------------------------------------------------

/**
 * Check one text file. `file` is the path reported in findings and `relativePath`
 * is the repository-relative POSIX path used to pick the checks. Pure: no I/O.
 */
export function scanHygieneText(file: string, relativePath: string, text: string, context: HygieneContext): Finding[] {
  const kind = hygieneKindFor(relativePath);
  if (!kind) {return [];}
  if (kind === 'agent-config') {return agentConfigFindings(file, relativePath, text, context.onSkippedInput);}
  if (kind === 'package-json') {return packageJsonFindings(file, text);}
  const starts = lineStarts(text);
  if (kind === 'instructions') {return instructionFindings(file, text, starts);}
  const shellMasked = SHELL_FILE_EXTENSIONS.has(path.posix.extname(relativePath.toLowerCase())) ? maskShellData(text) : undefined;
  const findings = runTextRules(MALWARE_RULES, file, text, starts, shellMasked);
  if (kind === 'code') {
    findings.push(...runTextRules([BIDI_RULE, ...CODE_RULES], file, text, starts));
    const credential = CREDENTIAL_FILE.exec(text);
    if (credential && NETWORK_CALL.test(text)) {findings.push(emit(CREDENTIAL_RULE, file, lineAt(starts, credential.index)));}
    if (context.paymentSdk && !isTestPath(relativePath)) {
      findings.push(
        ...runTextRules([...PAYMENT_RULES, CLIENT_CARD_RULE], file, text, starts),
        ...webhookFindings(file, text, starts),
        ...paymentLineFindings(file, text)
      );
    }
  }
  return findings;
}

const DECLARATION_FILE = /(?:^|\/)(?:requirements[^/]*\.txt|pyproject\.toml|go\.mod|Gemfile|composer\.json)$/;

export function hasPaymentSdk(inventory: PackageInventory, onSkippedInput: () => void = () => {}): boolean {
  if (inventory.coordinates.some(coordinate => PAYMENT_PACKAGE.test(coordinate.name))) {return true;}
  // A declared range with no lockfile never becomes a coordinate, so the declaring manifests are read too.
  return inventory.manifests.some(manifest => {
    const isPackageJson = path.posix.basename(manifest) === 'package.json';
    if (!isPackageJson && !DECLARATION_FILE.test(manifest)) {return false;}
    let text: string;
    try {
      const candidate = path.join(inventory.repository, manifest);
      const real = fs.realpathSync(candidate);
      if (!isWithinRoot(inventory.repository, real)) {onSkippedInput(); return false;}
      text = readInventoryText(real, {noFollow: true});
    } catch {
      onSkippedInput();
      return false;
    }
    if (!isPackageJson) {return PAYMENT_PACKAGE.test(text);}
    let data: Record<string, unknown> | undefined;
    try {data = asRecord(JSON.parse(text));} catch {return false;}
    return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
      .some(group => Object.keys(asRecord(data?.[group]) ?? {}).some(name => PAYMENT_PACKAGE.test(name)));
  });
}

export class HygieneScanner {
  /**
   * Scan the repository. `files` limits the run to explicit absolute paths and skips discovery.
   * Discovery, exclusions, symlink handling, and the size cap come from the secrets detector.
   */
  async scan(
    repoPath: string = process.cwd(),
    onSkippedInput: () => void = () => {},
    options: {files?: readonly string[]; reportOutputPath?: string; inventory?: PackageInventory} = {}
  ): Promise<Finding[]> {
    const inputRoot = path.resolve(repoPath);
    let root: string;
    try {
      root = fs.realpathSync(repoPath);
    } catch {
      onSkippedInput();
      return [];
    }
    let paymentSdk = false;
    try {
      paymentSdk = hasPaymentSdk(options.inventory ?? collectPackageInventory(root), onSkippedInput);
    } catch {
      onSkippedInput();
    }
    const paths = options.files
      ? [...options.files]
      : await secretsDetector.discoverFiles(root, onSkippedInput, options.reportOutputPath);
    const findings: Finding[] = [];
    for (const file of paths) {
      const base = isWithinRoot(root, file) ? root : inputRoot;
      const relative = path.relative(base, file).split(path.sep).join('/');
      if (!hygieneKindFor(relative)) {continue;}
      try {
        const real = fs.realpathSync(file);
        if (!isWithinRoot(base, file) || !isWithinRoot(root, real) || fs.lstatSync(file).isSymbolicLink()) {
          onSkippedInput();
          continue;
        }
        let text: string;
        try {
          text = readInventoryText(real, {maxBytes: MAX_SECRET_FILE_BYTES, noFollow: true});
        } catch (error) {
          // Oversized inputs are treated like other non-secret scanner size exclusions.
          if (error instanceof RangeError) {continue;}
          throw error;
        }
        if (!text.includes('\0')) {
          findings.push(...scanHygieneText(file, relative, text, {paymentSdk, onSkippedInput}));
        }
      } catch {
        onSkippedInput();
      }
    }
    return findings;
  }
}

export const hygieneScanner = new HygieneScanner();
