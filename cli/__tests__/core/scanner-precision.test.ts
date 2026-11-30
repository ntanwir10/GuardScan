/**
 * Precision of the older heuristic scanners (OWASP, API, compliance, built-in patterns).
 *
 * "keeps" cases are true positives that must keep firing. "drops" cases are false positives
 * taken from a GuardScan self-scan (`security --offline --no-cve --format json` on this repository).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {OwaspScanner} from '../../src/core/owasp-scanner';
import {APIScanner} from '../../src/core/api-scanner';
import {ComplianceChecker, ComplianceViolation} from '../../src/core/compliance-checker';
import {ScanEngine, ScanEngineOptions, ScanFile, ScannerTask} from '../../src/core/scan-engine';
import {Finding} from '../../src/utils/reporter';

type BuiltInTaskFactory = {
  createBuiltInTasks(options: ScanEngineOptions, repoPath: string, files: ScanFile[], offline: boolean): ScannerTask[];
};

const LANGUAGE: Record<string, string> = {
  '.js': 'javascript', '.ts': 'typescript', '.py': 'python', '.java': 'java', '.php': 'php', '.rb': 'ruby', '.go': 'go',
};

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-precision-'));
});

afterEach(() => {
  fs.rmSync(root, {recursive: true, force: true});
});

function write(file: string, content: string): string {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content);
  return full;
}

function owasp(file: string, content: string): Finding[] {
  return new OwaspScanner().scanFile(path.join(root, file), content, LANGUAGE[path.extname(file)] || 'unknown');
}

async function api(file: string, content: string): Promise<Array<{type: string; line: number; severity: string}>> {
  write(file, content);
  return (await new APIScanner().scan(root)).map(({type, line, severity}) => ({type, line, severity}));
}

async function compliance(file: string, content: string): Promise<ComplianceViolation[]> {
  write(file, content);
  return (await new ComplianceChecker().check(root)).flatMap(report => report.violations);
}

async function patterns(file: string, content: string): Promise<Finding[]> {
  const full = write(file, content);
  const task = (new ScanEngine() as unknown as BuiltInTaskFactory)
    .createBuiltInTasks({includeVulnerabilities: false, includeGitHistory: false}, root, [{path: full}], true)
    .find(candidate => candidate.scanner === 'patterns')!;
  const output = await task.run();
  return Array.isArray(output) ? output : output.findings;
}

const at = (findings: Array<{category?: string; type?: string; line?: number; severity: string}>, kind: string) =>
  findings.filter(f => (f.category ?? f.type) === kind).map(f => [f.line, f.severity]);

describe('OWASP command injection', () => {
  it.each([
    ['cmd.ts', "exec('ls ' + dir);", 'critical'],
    ['cmd.ts', 'exec(`ls ${dir}`);', 'critical'],
    ['cmd.js', "child_process.exec('rm -rf ' + target);", 'critical'],
    ['cmd.js', "shell.exec('rm ' + file);", 'critical'],
    ['Cmd.java', 'Process p = Runtime.getRuntime().exec("ls " + dir);', 'critical'],
    ['Cmd.java', 'Process p = rt.exec("sh -c " + cmd);', 'critical'],
    ['cmd.php', 'exec($cmd, $output);', 'critical'],
    ['cmd.py', 'os.system("ls " + directory)', 'medium'],
    ['cmd.py', "os.popen('cat ' + name)", 'medium'],
    ['cmd.rb', 'system("ls " + dir)', 'medium'],
  ])('keeps %s: %s', (file, line, severity) => {
    expect(at(owasp(file, `${line}\n`), 'command-injection')).toContainEqual([1, severity]);
  });
});

describe('OWASP eval', () => {
  it.each([
    ['calc.ts', 'return eval(expr);'],
    ['calc.py', 'result = eval(user_input)'],
    ['calc.js', 'const v = eval(input); const broken = `unterminated'],
  ])('keeps %s: %s', (file, line) => {
    expect(at(owasp(file, `${line}\n`), 'dangerous-function')).toContainEqual([1, 'critical']);
  });
});

describe('OWASP path traversal', () => {
  it.each([
    ['read.ts', "const data = fs.readFileSync('./uploads/' + filename);"],
    ['read.ts', "const file = req.query.path.replace('../', '');"],
    ['read.py', "open('/srv/files/' + request.args['name'])"],
  ])('keeps %s: %s', (file, line) => {
    expect(at(owasp(file, `${line}\n`), 'path-traversal')).toContainEqual([1, 'high']);
  });
});

describe('built-in pattern code injection', () => {
  it.each([
    ['run.js', 'eval(code);'],
    ['run.ts', 'const run = new Function(body);'],
    ['run.py', 'execute = new Function(untrusted_input)'],
  ])('keeps %s: %s', async (file, line) => {
    expect(at(await patterns(file, `${line}\n`), 'Code Injection')).toContainEqual([1, 'high']);
  });
});

describe('API REST checks', () => {
  it('keeps unauthenticated Express routes, in any file name', async () => {
    const findings = await api('server.js', [
      "const app = require('express')();",
      "app.delete('/users/:id', (req, res) => {",
      '  users.remove(req.params.id);',
      '});',
    ].join('\n'));
    expect(at(findings, 'Missing Authentication')).toContainEqual([2, 'critical']);
    expect(at(findings, 'Missing Rate Limiting')).toContainEqual([2, 'high']);
    expect(at(findings, 'Unprotected Destructive Operation')).toContainEqual([2, 'critical']);
    expect(at(findings, 'Missing Input Validation')).toContainEqual([3, 'high']);
  });

  // One file per test: api() scans the whole temp directory.
  it.each([
    ['users.controller.ts', "@Get(':id')\nfindOne(@Param('id') id: string) {}\n", 'Missing Authentication'],
    ['admin.py', "@app.route('/admin')\ndef admin():\n    return 'ok'\n", 'Missing Authentication'],
    ['routes.js', "router.put('/items/:id', update);\n", 'Unprotected Destructive Operation'],
  ])('keeps routers, decorators and Flask routes: %s', async (file, content, type) => {
    expect(at(await api(file, content), type)).toContainEqual([1, 'critical']);
  });

  it('keeps general API checks in files that are not route files', async () => {
    expect(at(await api('util.js', "console.log('login', password);\n"), 'Sensitive Data in Logs')).toContainEqual([1, 'high']);
  });
});

describe('compliance', () => {
  const kinds = (violations: ComplianceViolation[]) => violations.map(v => `${v.standard}:${v.type}:${v.line}`);

  it('keeps cardholder data, CVV storage and card logging', async () => {
    const violations = await compliance('pay.js', [
      'const cardNumber = req.body.cardNumber;',
      'db.save({cvv: req.body.cvv});',
      "logger.info('charging card', card.number);",
      'const testCard = "4111 1111 1111 1111";',
      'const expDate = card.expDate;',
    ].join('\n'));
    expect(kinds(violations)).toEqual(expect.arrayContaining([
      'PCI-DSS:Unencrypted Cardholder Data:1',
      'PCI-DSS:CVV/CVC Storage:2',
      'PCI-DSS:Card Data in Logs:3',
    ]));
    const unencrypted = violations.filter(v => v.type === 'Unencrypted Cardholder Data');
    expect(unencrypted.every(v => v.severity === 'critical')).toBe(true);
  });

  it('keeps protected health information', async () => {
    const violations = await compliance('records.ts', 'const patientId = req.params.id;\nsavePatientData(record);\n');
    expect(kinds(violations)).toEqual(expect.arrayContaining(['HIPAA:Unencrypted PHI:1', 'HIPAA:Missing Access Controls:2']));
  });

  it('keeps personal data fields', async () => {
    const violations = await compliance('profile.js', 'user.streetAddress = form.street;\nconst dob = req.body.dob;\n');
    expect(kinds(violations)).toEqual(expect.arrayContaining(['GDPR:Unprotected PII:1', 'GDPR:Unprotected PII:2']));
  });

  it('keeps hardcoded credentials', async () => {
    const violations = await compliance('config.ts', 'const dbPassword = "hunter2";\nthis.secretKey = \'xyz\';\n');
    expect(kinds(violations)).toEqual(expect.arrayContaining(['SOC2:Hardcoded Credentials:1', 'SOC2:Hardcoded Credentials:2']));
  });

  it('keeps a missing backup strategy for a database', async () => {
    const violations = await compliance('store.js', "const db = new Database('app.sqlite');\n");
    expect(kinds(violations)).toContain('SOC2:Missing Backup Strategy:1');
  });
});

// ---------------------------------------------------------------------------
// False positives from the GuardScan self-scan (file:line of the original hit in each comment)
// ---------------------------------------------------------------------------

describe('OWASP false positives', () => {
  it.each([
    ['owasp-scanner.ts:26', 'scan.ts', 'const m = globals[k].exec(line);'],
    ['lib.js:145', 'lib.js', 'const unreleasedHeading = /^## \\[Unreleased\\][^\\n]*$/m.exec(changelog);'],
    ['source-lexer.ts:186', 'lex.ts', '? /^R"([^()\\s\\\\]{0,16})\\(/.exec(content.slice(i, i + 19))'],
    ['staged-lint.ts:172', 'lint.ts', "js: [/(?<![\\w$.])exec(?:Sync)?\\s*\\(\\s*(?:`[^`]*\\$\\{|\"[^\"]*\"\\s*\\+)/],"],
    ['any template literal', 'msg.ts', 'const message = `Scanned ${count} files`;'],
  ])('drops command-injection on a non-shell call (%s)', (_origin, file, line) => {
    expect(at(owasp(file, `${line}\n`), 'command-injection')).toEqual([]);
  });

  it.each([
    ['owasp-scanner.ts:649', 'scan.ts', '// eval() usage'],
    ['owasp-scanner.ts:656', 'scan.ts', "description: 'Use of eval() is dangerous',"],
    ['rule-engine.ts:736', 'rules.ts', "name: 'Dangerous eval() Usage',"],
    ['after a non-null assertion', 'chunk.ts', 'if (loc > options.maxFileSize! / 10) {}\nconst note = "eval(x)";'],
  ])('drops eval in comments, strings and regexes (%s)', (_origin, file, content) => {
    expect(at(owasp(file, `${content}\n`), 'dangerous-function')).toEqual([]);
  });

  it.each([
    ['cisa-kev.ts:3', "import { getGuardScanCacheDir } from '../utils/path-helper';"],
    ['chat.ts:23 (multi-line import tail)', '} from "../core/embedding-store";'],
    ['require', "const lexer = require('../utils/source-lexer');"],
    ['dynamic import', "const mod = await import('../core/file-reader');"],
    ['license-scanner.ts:1172', "const schema = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../schemas/spdx.schema.json'), 'utf8'));"],
  ])('drops path-traversal on module specifiers and anchored paths (%s)', (_origin, line) => {
    expect(at(owasp('mod.ts', `${line}\n`), 'path-traversal')).toEqual([]);
  });

  it('reports one path-traversal finding per line (owasp-scanner.test.ts:162)', () => {
    expect(at(owasp('read.ts', "return fs.readFileSync('./uploads/' + filename);\n"), 'path-traversal')).toEqual([[1, 'high']]);
  });

  it('drops XSS words in description strings (hygiene-scanner.ts:290)', () => {
    expect(at(owasp('rules.ts', "description: 'dangerouslySetInnerHTML renders a string as raw HTML.',\n"), 'xss')).toEqual([]);
    expect(at(owasp('page.ts', 'element.innerHTML = html;\n'), 'xss')).toEqual([[1, 'high']]);
  });
});

describe('built-in pattern false positives', () => {
  it.each([
    ['rule-engine.ts:736', "name: 'Dangerous eval() Usage',", 'Code Injection'],
    ['staged-lint.test.ts:137', "['ts', '// eval(code); new Function(body);'],", 'Code Injection'],
    ['staged-lint.test.ts:99', "['js', 'child_process.exec(\"rm -rf \" + dir);'],", 'Command Injection'],
  ])('drops calls quoted in strings (%s)', async (_origin, line, category) => {
    expect(at(await patterns('rules.ts', `${line}\n`), category)).toEqual([]);
  });
});

describe('API false positives', () => {
  it.each([
    ['codebase-indexer.ts:135', 'indexer.ts', 'this.cache.delete(lru);'],
    ['model-router.test.ts:150', 'router.ts', "const selection = router.selectOptimalModel('chat');"],
    ['model-router.ts:361', 'router.ts', 'for (const task of ModelRouter.getTaskTypes()) {}'],
    ['release workflow test', 'routes.ts', "expect(writer.env.GH_TOKEN).toBe('${{ steps.app.outputs.token }}');"],
    ['Express setting', 'server.ts', "const env = app.get('env');"],
    ['middleware, not an endpoint', 'server.ts', 'app.use(cors({ origin: allowed }));'],
  ])('drops REST findings without a route definition (%s)', async (_origin, file, line) => {
    const types = (await api(file, `${line}\n`)).map(f => f.type);
    expect(types).not.toEqual(expect.arrayContaining(['Missing Authentication']));
    expect(types).not.toContain('Missing Rate Limiting');
    expect(types).not.toContain('Unprotected Destructive Operation');
  });

  it('drops a JSDoc @param as input validation (providers/base.ts:56)', async () => {
    expect(at(await api('base.service.ts', '/**\n * @param messages - Array of messages\n */\n'), 'Missing Input Validation')).toEqual([]);
  });

  it('runs route-shaped REST checks only in route files', async () => {
    expect(at(await api('helpers.ts', "const rows = db.query('SELECT * FROM users');\n"), 'Potential Excessive Data Exposure')).toEqual([]);
  });

  it('drops message words in logs (config.ts:360)', async () => {
    expect(at(await api('config.ts', 'console.log(chalk.green("✓ API key updated"));\n'), 'Sensitive Data in Logs')).toEqual([]);
  });
});

describe('compliance false positives', () => {
  const lockfile = [
    '{',
    '  "packages": {',
    '    "node_modules/a": {',
    '      "integrity": "sha512-IayShXAgj/QMXgB0IWmKx+rOPuGMhqm5w6jvFxmVenXKIzRqTAAsbBPT3kWQeGANj3jGgvcvv4yK6SxqYmikgw==",',
    '      "integrity2": "sha512-DObd/KKUsU+FaFv4PLxSRenpXfQWmPXXP3pPZ6/K1PCrMu2vQpMDMuQe/BqYeoLcz8ro0bVDF1RxOJgfVEdhUw=="',
    '    }',
    '  }',
    '}',
  ].join('\n');

  it('skips lockfile integrity hashes (cli/package-lock.json:4825, :1390)', async () => {
    await expect(compliance('package-lock.json', lockfile)).resolves.toEqual([]);
  });

  it.each([
    ['update.ts:83', 'export async function updateCommand(options: LifecycleOptions): Promise<void> {}'],
    ['scan-baseline.ts:19', "export type BaselineFindingState = 'new' | 'unchanged' | 'updated';"],
    ['provider-onboarding-attestation.js:85', 'const expiresAt = new Date(issuedAt.getTime() + validDays * DAY_MS);'],
    ['hygiene-scanner.ts:406', "description: 'A CVV or CVC value is referenced on a line that writes to a log or storage.',"],
    ['hygiene-scanner.ts:739', "if (isWildcardGrant(grant, claudeSettings)) {}"],
    ['hygiene-scanner.ts:341', '// Payment hygiene (only when a payment SDK is a dependency)'],
  ])('drops PCI findings on words that are not card data (%s)', async (_origin, line) => {
    expect((await compliance('scanner.ts', `${line}\n`)).filter(v => v.standard === 'PCI-DSS')).toEqual([]);
  });

  it('requires a Luhn-valid card number', async () => {
    expect((await compliance('ids.ts', 'const id = "1234 5678 9012 3456";\n')).filter(v => v.standard === 'PCI-DSS')).toEqual([]);
  });

  it.each([
    ['dockerfile-scanner.ts:80', 'findings.push(...this.checkHealthcheck(lines, dockerfilePath));'],
    ['dockerfile-scanner.ts:248', "const hasHealthcheck = lines.some(line => line.trim().startsWith('HEALTHCHECK '));"],
    ['telemetry-client.ts:193', 'await this.client.get("/health", { timeout: 3000 });'],
    ['release-credential-monitor.test.ts:131', "{provider: 'trusted-publishers', status: 'unhealthy'},"],
  ])('drops HIPAA findings on health checks (%s)', async (_origin, line) => {
    expect((await compliance('docker.ts', `${line}\n`)).filter(v => v.standard === 'HIPAA')).toEqual([]);
  });

  it.each([
    ['resume-release-checkpoint.js:53', 'check.js', "const zip = path.join(directory, 'canonical.zip');"],
    ['verify-artifact-download.py:71', 'verify.py', 'def verify_zip(transport, directory):'],
    ['sarif-schema-2.1.0.json:58', 'schema.json', '{"$schema": "http://json-schema.org/draft-07/schema#",\n      "absoluteAddress": {'],
    ['sarif-schema-2.1.0.json:59', 'schema.json', '{"$schema": "http://json-schema.org/draft-07/schema#",\n        "description": "The address expressed as a byte offset from the start of the addressable region.",'],
    ['compliance-checker.ts:33', 'checker.ts', '/**\n * Same matches as /(email|e-mail).*[:=]\\s*[^\\s]+@[^\\s]+/i, in linear time\n */'],
  ])('drops GDPR PII on words that are not personal data (%s)', async (_origin, file, line) => {
    expect((await compliance(file, `${line}\n`)).filter(v => v.type === 'Unprotected PII')).toEqual([]);
  });

  it.each([
    ['installation.ts:82', "windows ? key.toUpperCase() === 'PATH' : key === 'PATH',"],
    ['csharp-parser.ts:341', "isStruct: typeKeyword === 'struct',"],
    ['events.js:501', "if (typeof event.idempotencyKey !== 'string') {}"],
    ['checkpoint.js:277', "if (Object.keys(file).sort().join('\\n') !== 'mode\\npath') {}"],
  ])('drops SOC 2 hardcoded credentials on comparisons (%s)', async (_origin, line) => {
    expect((await compliance('util.ts', `${line}\n`)).filter(v => v.type === 'Hardcoded Credentials')).toEqual([]);
  });

  it('drops a backup finding for the word "data" (report-templates.ts:127)', async () => {
    const line = 'report += `**Generated:** ${data.timestamp.toISOString()}\\n\\n`;';
    expect((await compliance('report.ts', `${line}\n`)).filter(v => v.type === 'Missing Backup Strategy')).toEqual([]);
  });

  it('reports a file-level rule once per file, at its first line', async () => {
    const content = "const db = new Database('a.sqlite');\nconst db2 = new Database('b.sqlite');\nthrow new Error('failure');\nthrow new Error('failure');\n";
    const violations = await compliance('store.js', content);
    expect(violations.filter(v => v.type === 'Missing Backup Strategy').map(v => v.line)).toEqual([1]);
    expect(violations.filter(v => v.type === 'Missing Error Monitoring').map(v => v.line)).toEqual([3]);
  });
});

describe('code view on hostile long lines', () => {
  // The code view lexes every JS/TS file before matching; it must stay linear and fail open on these shapes.
  const fragments = ['(', 'a<', '`', "'", '/', '/*', 'x! / ', '${', 'SELECT ', 'eval( '];

  it('scans 250 KB single lines through every scanner that uses the code view', async () => {
    const start = Date.now();
    for (const fragment of fragments) {
      const line = fragment.repeat(Math.ceil(250000 / fragment.length));
      new OwaspScanner().scanFile(path.join(root, 'hostile.js'), line, 'javascript');
      await patterns('hostile.ts', line);
      await api('hostile.routes.ts', line);
      await compliance('hostile.js', line);
    }
    expect(Date.now() - start).toBeLessThan(30000);
  }, 60000);

  it('still reports eval in a file the lexer cannot finish', () => {
    expect(at(owasp('broken.ts', 'eval(userInput);\nconst open = `never closed\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });
});

// ---------------------------------------------------------------------------
// True positives that the first cut of these rules lost (found by probing main against the branch)
// ---------------------------------------------------------------------------

describe('keeps review-probe true positives', () => {
  it.each([
    ['cmd.js', "require('child_process').exec('rm ' + d);"],
    ['cmd.js', "import * as proc from 'child_process';\nproc.exec('ls ' + d);"],
  ])('keeps shell calls on any receiver in a file that loads child_process: %s %s', (file, content) => {
    expect(at(owasp(file, `${content}\n`), 'command-injection').map(([, severity]) => severity)).toContain('critical');
  });

  it('keeps RegExp.exec silent in a file that does not load a process API', () => {
    expect(at(owasp('re.js', "const m = /x/.exec('a' + b);\n"), 'command-injection')).toEqual([]);
  });

  it('keeps a naive ../ strip next to path.join', () => {
    expect(at(owasp('p.ts', "const p = path.join(root, name.replace('../', ''));\n"), 'path-traversal')).toEqual([[1, 'high']]);
  });

  it('keeps routes on named routers and destructive routes on any server', async () => {
    const named = await api('users.js', "usersRouter.delete('/users/:id', h);\n");
    expect(at(named, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(named, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it('keeps destructive routes on any server object', async () => {
    expect(at(await api('server.js', "fastify.delete('/x', h);\n"), 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it('treats a file under controllers/ as API code', async () => {
    expect(at(await api('controllers/users.js', 'const name = req.body.name;\n'), 'Missing Input Validation')).toEqual([[1, 'high']]);
  });

  it.each([
    ['pay.py', 'charge(request.form["card_number"])'],
    ['pay.php', "<?php\nsave($_POST['card_number']);"],
    ['pay.js', "const n = req.body['cardNumber'];"],
    ['exp.js', 'const exp = card.cardExpiry;'],
    ['cvc.js', 'const c = form.securitycode;'],
  ])('keeps cardholder field names, including string subscripts: %s', async (file, content) => {
    expect((await compliance(file, `${content}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it.each([
    ['log.py', 'print(os.environ["API_TOKEN"])'],
    ['log.js', "console.log(req.headers['authorization']);"],
  ])('keeps sensitive values named by a string subscript in logs: %s', async (file, line) => {
    expect(at(await api(file, `${line}\n`), 'Sensitive Data in Logs')).toEqual([[1, 'high']]);
  });

  it('keeps credential names with a suffix', async () => {
    const violations = await compliance('cfg.py', 'SECRET_KEY_BASE = "abc123"\nprivate_key_pem = "xyz"\npassword1 = "hunter2"\n');
    expect(violations.filter(v => v.type === 'Hardcoded Credentials').map(v => v.line)).toEqual([1, 2, 3]);
  });

  it('keeps GDPR operation rules that read route paths', async () => {
    const violations = await compliance('users.js', "usersRouter.delete('/users/:id', h);\n");
    expect(violations.map(v => v.type)).toContain('Missing Audit Trail');
  });
});

// ---------------------------------------------------------------------------
// True positives from the PR #85 review
// ---------------------------------------------------------------------------

describe('keeps review-comment true positives', () => {
  it.each([
    ["app.delete('*', h);"],
    ['router.delete(routePath, h);'],
  ])('keeps an app/router route without a /-prefixed literal: %s', async line => {
    const findings = await api('server.js', `${line}\n`);
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it('keeps a module-anchored path with a dynamic part', () => {
    expect(at(owasp('read.ts', "const data = fs.readFileSync(path.join(__dirname, '../uploads', req.query.path));\n"), 'path-traversal'))
      .toEqual([[1, 'high']]);
  });

  it('keeps eval after a spaced non-null assertion', () => {
    expect(at(owasp('ratio.ts', 'const ratio = numerator ! / eval(input) / scale;\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('still treats a ! after a line break as a prefix operator', () => {
    expect(at(owasp('flag.js', 'const a = b\n!/eval\\(/.test(c);\n'), 'dangerous-function')).toEqual([]);
  });

  it.each([
    ['{"name":"Alice","address":"123 Main St","dob":"1990-01-01"}'],
    ['{"user":{"address":"123 Main St","dob":"1990-01-01"}}'],
  ])('keeps every scalar field of a compact JSON object: %s', async line => {
    const pii = (await compliance('people.json', `${line}\n`)).filter(v => v.type === 'Unprotected PII').map(v => v.description);
    expect(pii).toEqual(expect.arrayContaining([expect.stringContaining('Physical Address'), expect.stringContaining('Date of Birth')]));
  });
});

describe('keeps second-review true positives', () => {
  it.each([
    ['cfg.py', 'config["password"] = "hunter2"'],
    ['cfg.py', "settings['SECRET_KEY'] = 'abc123'"],
  ])('keeps credentials assigned through a subscript: %s %s', async (file, line) => {
    expect((await compliance(file, `${line}\n`)).map(v => v.type)).toContain('Hardcoded Credentials');
  });

  it('still drops a subscript comparison', async () => {
    expect((await compliance('cfg.py', 'if config["password"] == "x":\n    pass\n')).map(v => v.type)).not.toContain('Hardcoded Credentials');
  });

  it.each([
    ['store.py', 'database.execute("INSERT INTO cards (cvv) VALUES (?)", [value])'],
    ['store.js', 'database.run(`INSERT INTO cards (cvv) VALUES (?)`, [value]);'],
  ])('keeps card data stored through embedded SQL: %s', async (file, line) => {
    expect((await compliance(file, `${line}\n`)).map(v => v.type)).toEqual(expect.arrayContaining(['CVV/CVC Storage', 'Unencrypted Cardholder Data']));
  });

  it('keeps prose that starts with an SQL-like word blanked', async () => {
    expect((await compliance('ui.js', "const tip = 'Select a card from the list';\n")).filter(v => v.standard === 'PCI-DSS')).toEqual([]);
  });
});

describe('keeps third-review true positives', () => {
  it('keeps a route whose first argument starts on the next line, reported at the call', async () => {
    const findings = await api('server.js', "app.delete(\n  '/users/:id',\n  handler\n);\n");
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it('keeps eval after a keyword used as a property name', () => {
    expect(at(owasp('ratio.js', 'const ratio = obj.default / eval(input) / scale;\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('keeps eval inside a PHP region of an HTML template', () => {
    expect(at(owasp('form.php', '<input value="<?php echo eval($_GET[\'expr\']); ?>">\n'), 'dangerous-function'))
      .toContainEqual([1, 'critical']);
  });

  it('scans PHP raw, so string interpolation that runs code is never hidden', () => {
    expect(at(owasp('tool.php', "<?php\n$str = \"{$obj->{eval($_GET['expr'])}}\";\n"), 'dangerous-function')).toContainEqual([2, 'critical']);
  });
});

describe('fourth-review cases', () => {
  it('does not report an outbound HTTP client call as an unprotected destructive route', async () => {
    expect(at(await api('client.js', "axios.delete('/users/1');\n"), 'Unprotected Destructive Operation')).toEqual([]);
  });

  it('keeps eval after a regex that follows an if condition', () => {
    expect(at(owasp('check.js', 'if (ok) /[//]/.test(value); eval(input);\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('stays fast on a long whitespace run after import', () => {
    const start = Date.now();
    owasp('mod.ts', `const file = "../"; import${' '.repeat(200000)}name\n`);
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it('measures the code-view size limit in UTF-8 bytes', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const {codeView} = require('../../src/core/source-analysis') as typeof import('../../src/core/source-analysis');
    const content = `// eval(x)\n${'界'.repeat(2_000_000)}`;
    expect(codeView(content, 'big.ts')).toBe(content);
  });
});

describe('fifth-review true positives', () => {
  it('keeps eval after a TypeScript instantiation expression', () => {
    expect(at(owasp('ratio.ts', 'const ratio = fn<number> / eval(input) / scale;\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('checks every route on a line', async () => {
    const findings = await api('server.js', "app.get('/public', list); app.delete('/users/:id', remove);\n");
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it.each([
    ['pay.js', 'const cardnumber = req.body.cardnumber;'],
    ['pay.py', 'charge(request.form["creditcardnumber"])'],
    ['exp.js', 'const expdate = form.expdate;'],
  ])('keeps lowercase compound cardholder fields: %s %s', async (file, line) => {
    expect((await compliance(file, `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it('keeps a lowercase compound PHI field', async () => {
    expect((await compliance('records.js', 'const patientid = req.params.patientid;\n')).map(v => v.type)).toContain('Unencrypted PHI');
  });
});

describe('sixth-review true positives', () => {
  it('scans Ruby raw, so a multi-line string cannot hide later code', () => {
    expect(at(owasp('app.rb', 'message = "hello\nworld"; eval(input)\n'), 'dangerous-function')).toContainEqual([2, 'critical']);
  });

  it.each([
    ['main.go', 'password := "hunter2"'],
    ['app.rb', 'password ||= "hunter2"'],
  ])('keeps credentials assigned with := and ||=: %s', async (file, line) => {
    expect((await compliance(file, `${line}\n`)).map(v => v.type)).toContain('Hardcoded Credentials');
  });

  it.each([
    ["const plugin = require('../plugins/' + req.query.path);"],
    ["const plugin = await import('../plugins/' + req.query.path);"],
  ])('keeps a module path built from user input: %s', line => {
    expect(at(owasp('load.js', `${line}\n`), 'path-traversal')).toEqual([[1, 'high']]);
  });
});

describe('seventh-review true positives', () => {
  it('scans JSX-looking JavaScript raw, so JSX text quotes cannot hide an expression', () => {
    expect(at(owasp('view.js', "const view = <div>don't {eval(input)} don't</div>;\n"), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('scans Python raw when an f-string reuses its quote inside braces', () => {
    expect(at(owasp('calc.py', 'result = f"{data["x"] + eval(user_input)}"\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('scans Python raw, so code in strings passed to exec is never hidden', () => {
    expect(at(owasp('run.py', 'exec("eval(user_input)")\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
    expect(at(owasp('calc.py', 'result = f"{value[\'\\\'}\'] + eval(user_input)}"\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('checks request input in a handler module that defines no route', async () => {
    expect(at(await api('users.js', 'module.exports = (req, res) => users.insert(req.body);\n'), 'Missing Input Validation')).toEqual([[1, 'high']]);
  });
});

describe('eighth-review true positives', () => {
  it('scans raw when a regex may follow a statement block', () => {
    expect(at(owasp('check.js', 'if (ok) {} /[//]/.test(value); eval(input);\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('keeps credentials in typed Go declarations', async () => {
    expect((await compliance('main.go', 'var password string = "hunter2"\n')).map(v => v.type)).toContain('Hardcoded Credentials');
  });

  it('still drops a typed comparison', async () => {
    expect((await compliance('main.go', 'if key == "PATH" {}\n')).map(v => v.type)).not.toContain('Hardcoded Credentials');
  });
});

describe('ninth-review cases', () => {
  it('reads middleware listed on the lines of a multi-line route', async () => {
    const protectedRoute = "app.delete(\n  '/users/:id',\n  requireAuth,\n  rateLimit,\n  handler\n);\n";
    const findings = await api('server.js', protectedRoute);
    expect(at(findings, 'Missing Authentication')).toEqual([]);
    expect(at(findings, 'Missing Rate Limiting')).toEqual([]);
  });

  it('keeps credentials with a spaced union type', async () => {
    expect((await compliance('config.ts', 'const password: string | undefined = "hunter2";\n')).map(v => v.type)).toContain('Hardcoded Credentials');
  });

  it('scans raw when a regex may follow >', () => {
    expect(at(owasp('check.js', 'const ok = count > /[//]/.test(value); eval(input);\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
    expect(at(owasp('ratio.ts', 'const ratio = fn<number> / eval(input) / scale;\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('exempts only the fixed anchored path, not the rest of the line', () => {
    const line = "const base = path.join(__dirname, 'assets'); fs.readFileSync('../' + req.query.path);";
    expect(at(owasp('read.ts', `${line}\n`), 'path-traversal')).toEqual([[1, 'high']]);
  });

  it('keeps lowercase embedded SQL that has SQL punctuation', async () => {
    // No database call before it, so only the SQL punctuation can restore it.
    const violations = await compliance('store.js', 'const databaseSql = "insert into cards (cvv) values (?)";\n');
    expect(violations.map(v => v.type)).toEqual(expect.arrayContaining(['CVV/CVC Storage', 'Unencrypted Cardholder Data']));
  });

  it.each([
    ['pay.js', 'charge(form[`card_number`]);'],
    ['pay.go', 'number := r.FormValue(`card_number`)'],
  ])('keeps field names in static backtick strings: %s', async (file, line) => {
    expect((await compliance(file, `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it('scans raw when an f-string expression holds a quoted brace', () => {
    expect(at(owasp('calc.py', 'result = f"{value.rstrip(\'}\') + eval(user_input)}"\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });
});

describe('tenth-review cases', () => {
  const longRoute = (middleware: string) => [
    'app.delete(',
    "  '/users/:id',",
    ...middleware ? [middleware] : [],
    ...Array.from({length: 14}, (_, n) => `  // step ${n}`),
    '  handler',
    ');',
  ].join('\n') + '\n';

  it('reads middleware in a registration longer than a dozen lines', async () => {
    const findings = await api('server.js', longRoute('  requireAuth, rateLimit,'));
    expect(at(findings, 'Missing Authentication')).toEqual([]);
    expect(at(findings, 'Missing Rate Limiting')).toEqual([]);
  });

  it('reads auth middleware late in a long destructive registration', async () => {
    const findings = await api('server.js', longRoute('').replace('  handler', '  requireAuth,\n  handler'));
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([]);
  });

  it('still reports a long unprotected registration', async () => {
    const findings = await api('server.js', longRoute(''));
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Missing Rate Limiting')).toEqual([[1, 'high']]);
  });
});

describe('eleventh-review true positives', () => {
  it.each(['exec', 'execSync', 'spawnSync'])('keeps a %s call whose template argument is on the next line', (verb) => {
    const call = (args: string): string => `import {${verb}} from 'node:child_process';\n${verb}(${args});\n`;
    const sameLine = at(owasp('run.ts', call('`cat ${req.query.path}`')), 'command-injection');
    expect(sameLine).toHaveLength(1);
    expect(at(owasp('run.ts', call('\n  `cat ${req.query.path}`\n')), 'command-injection')).toEqual(sameLine);
  });

  it('reports a multi-line exec template as critical', () => {
    const content = "import {exec} from 'node:child_process';\nexec(\n  `cat ${req.query.path}`\n);\n";
    expect(at(owasp('run.ts', content), 'command-injection')).toContainEqual([2, 'critical']);
  });

  it('keeps eval after a regex that follows a for-await header', () => {
    const content = 'async function run(xs) { for await (const x of xs) /[//]/.test(x); eval(input); }\n';
    expect(at(owasp('loop.js', content), 'dangerous-function')).toContainEqual([1, 'critical']);
  });
});

describe('multi-line shell call reporting', () => {
  it('reports a shell call on the next line only once, on its own line', () => {
    const content = "import {exec} from 'child_process';\nwrap(\n  exec('ls ' + dir)\n);\n";
    expect(at(owasp('run.ts', content), 'command-injection').map(([line]) => line)).toEqual([3]);
  });
});

describe('twelfth-review true positives', () => {
  it('keeps eval after a TypeScript const assertion', () => {
    expect(at(owasp('ratio.ts', 'const ratio = 1 as const / eval(input) / scale;\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });
});

describe('thirteenth-review true positives', () => {
  it.each([
    ['async function run() { await /[//]/.test(value); eval(input); }'],
    ['for (const x of /[//]/.exec(value)) eval(input);'],
  ])('keeps eval after a regex that follows await or of: %s', line => {
    expect(at(owasp('run.js', `${line}\n`), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('scans raw when a triple-quoted f-string has a quote inside braces', () => {
    expect(at(owasp('calc.py', 'result = f"""{value.rstrip(\'}\') + eval(user_input)}"""\n'), 'dangerous-function'))
      .toContainEqual([1, 'critical']);
  });

  it.each([
    ["app.delete(['/users/:id', '/accounts/:id'], remove);"],
    ['app.delete(/^\\/users\\/[^/]+$/, remove);'],
  ])('keeps array and regex route paths: %s', async line => {
    const findings = await api('server.js', `${line}\n`);
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });
});

describe('fourteenth-review true positives', () => {
  it('scans raw when a / follows of, await or yield used as identifiers', () => {
    expect(at(owasp('ratio.js', 'let of = 2; const ratio = of / eval(input) / scale;\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('scans raw when an ordinary f-string expression spans lines', () => {
    expect(at(owasp('calc.py', 'result = f"{(\n value\n)}"; eval(user_input)\n'), 'dangerous-function')).toContainEqual([3, 'critical']);
  });

  it('reads a route path array that spans lines', async () => {
    const findings = await api('server.js', "app.delete([\n  '/users/:id',\n  '/accounts/:id',\n], remove);\n");
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it('keeps an interpolated execSync command', () => {
    const content = "import { execSync } from 'node:child_process';\nexecSync(`rm -rf ${req.query.path}`);\n";
    expect(at(owasp('run.ts', content), 'command-injection').length).toBeGreaterThan(0);
  });

  it('keeps lowercase SQL passed to a database call', async () => {
    expect((await compliance('store.js', 'cursor.execute("select card_number, cvv from cards")\n')).map(v => v.type))
      .toContain('Unencrypted Cardholder Data');
  });
});

describe('fifteenth-review true positives', () => {
  it('keeps SQL column names in an interpolated template passed to a query', async () => {
    const line = 'db.query(`SELECT card_number, cvv FROM cards WHERE id = ${id}`);';
    expect((await compliance('repo.js', `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it.each([
    ['@app.delete(path="/users/{id}")'],
    ['@app.route(rule="/users/<id>", methods=["DELETE"])'],
  ])('keeps a Python route whose path is passed by keyword: %s', async decorator => {
    const findings = await api('server.py', `${decorator}\ndef remove(id):\n    pass\n`);
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
  });

  it('scans JS raw when a string is passed to a code-executing sink', () => {
    expect(at(owasp('timer.js', "setTimeout('eval(input)', 10);\n"), 'dangerous-function')).toContainEqual([1, 'critical']);
  });
});

describe('sixteenth-review true positives', () => {
  it('keeps a Python decorator route whose path is a variable', async () => {
    const findings = await api('server.py', '@app.delete(DELETE_PATH)\ndef remove(id):\n    pass\n');
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it.each([
    ['eval?.("eval(input)");'],
    ['(0, eval)("eval(input)");'],
  ])('scans JS raw for optional and indirect eval of a string: %s', line => {
    expect(at(owasp('run.js', `${line}\n`), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('does not take response text in a long handler as authentication', async () => {
    const content = [
      "app.delete('/users/:id', (req, res) => {",
      '  users.remove(req.params.id);',
      "  res.json({message: 'Ask an administrator to authorize a replacement account'});",
      '});',
    ].join('\n') + '\n';
    expect(at(await api('server.js', content), 'Missing Authentication')).toEqual([[1, 'critical']]);
  });

  it.each([
    ['{"address":{"line1":"123 Main St","city":"Boston","country":"US"}}'],
    ['{"addresses":["123 Main St","45 Oak Ave"]}'],
  ])('keeps structured address values in JSON data: %s', async line => {
    expect((await compliance('users.json', `${line}\n`)).map(v => v.type)).toContain('Unprotected PII');
  });
});

describe('eighteenth-review cases', () => {
  it('keeps an indexed route path', async () => {
    const findings = await api('routes.js', 'router.delete(paths[index], remove);\n');
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it('keeps JSON data that has a properties key', async () => {
    const violations = await compliance('users.json', '{"properties":{"address":{"city":"Boston"}}}\n');
    expect(violations.map(v => v.type)).toContain('Unprotected PII');
  });

  it('still skips object-valued declarations in a type: object schema', async () => {
    const schema = '{\n  "type": "object",\n  "properties": {\n    "address": {"type": "string"}\n  }\n}\n';
    expect((await compliance('user.schema.json', schema)).map(v => v.type)).not.toContain('Unprotected PII');
  });

  it('scans raw when a regex starts the line after continue label', () => {
    const content = 'outer: for (const x of xs) {\n  if (skip) continue outer\n  /[//]/.test(text); eval(expression);\n}\n';
    expect(at(owasp('loop.js', content), 'dangerous-function')).toContainEqual([3, 'critical']);
  });

  it('keeps the string passed to a parenthesized eval', () => {
    expect(at(owasp('run.js', "(eval)('eval(input)');\n"), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it.each([['exec('.repeat(400_000) + ' +'], ["exec('a') ".repeat(200_000) + '+'], ["exec(')".repeat(300_000)]])(
    'reads shell-call arguments in linear time on a hostile line %#', line => {
      const start = process.hrtime.bigint();
      owasp('big.ts', line);
      expect(Number(process.hrtime.bigint() - start) / 1e9).toBeLessThan(5);
    });

  it('drops a template after a constant shell call ends', () => {
    expect(at(owasp('run.ts', "exec('status'); const message = `done ${name}`;\n"), 'command-injection')).toEqual([]);
  });

  it.each([
    ['run.ts', 'exec(command(x) + flags);'],
    ['run.ts', 'exec(`ls ${dir}`, (err) => done(err));'],
    ['run.py', "os.system('echo ) ' + name)"],
  ])('keeps a command built inside the shell call: %s %s', (file, line) => {
    expect(at(owasp(file, `${line}\n`), 'command-injection').length).toBe(1);
  });

  it('exempts a fixed module specifier in a raw-fallback file', () => {
    // `count > /re/` is ambiguous to the lexer, so the whole file is scanned raw.
    const content = "const ok = count > /[//]/.test(value);\nconst file = require('../lib/file');\nconst loaded = require('../files/' + name);\n";
    expect(at(owasp('load.js', content), 'path-traversal')).toEqual([[3, 'high']]);
  });

  it('drops a log call whose only argument is a field-like word', async () => {
    expect(at(await api('log.js', "console.log('password');\n"), 'Sensitive Data in Logs')).toEqual([]);
  });
});

describe('nineteenth-review cases', () => {
  it('keeps a route on a router stored on an object', async () => {
    const findings = await api('server.js', "api.router.delete('/users/:id', remove);\n");
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it('drops a two-argument get on a configuration dictionary', async () => {
    const findings = await api('settings.py', 'app_config = {}\nvalue = app_config.get(CONFIG_KEY, "light")\n');
    expect(findings.filter(f => f.type === 'Missing Authentication' || f.type === 'Missing Rate Limiting')).toEqual([]);
  });

  it.each([
    ['address: {line1: "123 Main St", city: "Boston"}\n'],
    ['addresses:\n  - 123 Main St\n  - 45 Oak Ave\n'],
  ])('keeps structured address values in YAML data: %s', async content => {
    expect((await compliance('users.yaml', content)).map(v => v.type)).toContain('Unprotected PII');
  });

  it('still skips object-valued declarations in a YAML schema', async () => {
    const schema = 'type: object\nproperties:\n  address:\n    type: string\n';
    expect((await compliance('user.schema.yaml', schema)).map(v => v.type)).not.toContain('Unprotected PII');
  });

  it('keeps a parenthesized string passed to a code-executing sink', () => {
    expect(at(owasp('timer.js', 'setTimeout(("eval(input)"), 10);\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('keeps PHP backtick execution with an interpolated variable', () => {
    const content = '<?php\n$name = $_GET["name"];\n$output = `printf %s ${name}`;\n';
    expect(at(owasp('run.php', content), 'command-injection').map(([line]) => line)).toEqual([3]);
  });

  it('drops a backtick-quoted SQL identifier in a PHP string', () => {
    const content = '<?php\n$sql = "SELECT `id` FROM `users` WHERE id = $id";\n';
    expect(at(owasp('query.php', content), 'command-injection')).toEqual([]);
  });
});

describe('twenty-first-review cases', () => {
  it.each([
    ['const m = `id ${x}`; charge(form["card_number"]);'],
    ['const m = `a ${f(`b ${y}`)} c`; charge(form["card_number"]);'],
    ['const m = `a ${ {k: 1}.k }`; charge(form["card_number"]);'],
    ['log(`paid ${form["card_number"]}`);'],
  ])('reads field names after and inside an interpolated template: %s', async line => {
    expect((await compliance('pay.js', `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });
});

describe('twenty-second-review cases', () => {
  it('keeps a Function body passed after a parameter name', () => {
    const content = "const parameterName = 'input';\nFunction(parameterName, 'return eval(input)')(userInput);\n";
    expect(at(owasp('run.js', content), 'dangerous-function')).toContainEqual([2, 'critical']);
  });

  it.each([
    ["const plugin = require('../plugins/'.concat(req.query.path));"],
    ["const plugin = require('../plugins/'[0] + req.query.path);"],
  ])('keeps a module path built from a literal: %s', line => {
    expect(at(owasp('load.js', `${line}\n`), 'path-traversal')).toEqual([[1, 'high']]);
  });

  it.each([
    ["import data from '../fixtures/file.json' with { type: 'json' };"],
    ["const file = require('../lib/file').default;"],
    ["import('../lib/file').then(load);"],
  ])('still exempts a complete specifier: %s', line => {
    expect(at(owasp('load.ts', `${line}\n`), 'path-traversal')).toEqual([]);
  });

  it('keeps an optional typed credential field', async () => {
    const violations = await compliance('connection.ts', "class Connection { password?: string = 's3cr3t'; }\n");
    expect(violations.map(v => v.type)).toContain('Hardcoded Credentials');
  });
});

describe('twenty-third-review cases', () => {
  it.each([
    ['server.py', '@app.api_route("/users/{id}", methods=["DELETE"])\ndef remove(id):\n    return id\n'],
    ['server.py', 'app.add_api_route("/users/{id}", remove, methods=["DELETE"])\n'],
  ])('keeps FastAPI generic route registrations: %s', async (file, content) => {
    const findings = await api(file, content);
    expect(at(findings, 'Missing Authentication')).toContainEqual([1, 'critical']);
    expect(at(findings, 'Missing Rate Limiting')).toContainEqual([1, 'high']);
  });

  it('reads keys inside a YAML flow mapping', async () => {
    const violations = await compliance('users.yaml', 'user: {address: "123 Main St", dob: "1990-01-01"}\n');
    expect(violations.map(v => v.description)).toEqual(expect.arrayContaining([
      expect.stringContaining('Physical Address'), expect.stringContaining('Date of Birth'),
    ]));
  });

  it('keeps the source passed to a VM Script constructor', () => {
    expect(at(owasp('vm.js', "new vm.Script('eval(input)').runInNewContext({input});\n"), 'dangerous-function'))
      .toContainEqual([1, 'critical']);
  });

  it.each([
    ['charge(form["card number"]);'],
    ["const row = {'card number': value};"],
  ])('restores a field name with spaces in a key or subscript: %s', async line => {
    expect((await compliance('pay.js', `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it('keeps prose with spaces blanked outside keys and subscripts', async () => {
    const line = "const message = ok ? 'card number saved' : 'card number missing';";
    expect((await compliance('pay.js', `${line}\n`)).map(v => v.type)).not.toContain('Unencrypted Cardholder Data');
  });
});

describe('code-executing call arguments', () => {
  it.each([
    ["Function('a', 'return eval(a)');"],
    ["eval('x' + 'eval(y)');"],
    ["setTimeout(`${prefix}eval(input)`, 10);"],
  ])('reads every string in the call as code: %s', line => {
    expect(at(owasp('run.js', `${line}\n`), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('keeps other strings in the file masked', () => {
    const content = "const run = new Script(`return 1`);\nconst description = 'Avoid eval() usage';\n";
    expect(at(owasp('engine.ts', content), 'dangerous-function')).toEqual([]);
  });

  it('keeps field names after a sink string that holds an escaped quote', async () => {
    const content = "setTimeout('it\\'s', 1);\ncharge(form['card_number']);\n";
    expect((await compliance('pay.js', content)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it('scans raw when a sink call is not closed', () => {
    expect(at(owasp('run.js', "setTimeout('eval(input)', 10\n"), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it.each([
    ['Function('.repeat(400_000)],
    ["eval('a');".repeat(200_000)],
    ['setTimeout(`' + 'a'.repeat(2_000_000) + '`);'],
    ['setTimeout(`${'.repeat(200_000) + '`);'],
  ])('restores sink arguments in linear time on a hostile line %#', line => {
    const start = process.hrtime.bigint();
    owasp('big.js', line);
    expect(Number(process.hrtime.bigint() - start) / 1e9).toBeLessThan(5);
  });
});

describe('twenty-fourth-review cases', () => {
  it.each([
    ['db.query("WITH stored AS (SELECT card_number, cvv FROM cards) SELECT * FROM stored");'],
    ['db.query("with recursive stored as (select card_number from cards) select * from stored");'],
  ])('keeps column names in a CTE query: %s', async line => {
    expect((await compliance('store.js', `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });
});

describe('twenty-fifth-review cases', () => {
  it('keeps an uppercase Go route registration', async () => {
    const findings = await api('server.go', 'func routes(router *gin.Engine) {\n\trouter.DELETE("/users/:id", removeUser)\n}\n');
    expect(at(findings, 'Missing Authentication')).toEqual([[2, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[2, 'critical']]);
  });
});

describe('twenty-sixth-review cases', () => {
  it.each([
    ['server.js', "app.head('/private', handler);\n"],
    ['server.js', "app.options('/private', handler);\n"],
    ['server.py', "@app.head('/private')\ndef private():\n    return ''\n"],
  ])('keeps HEAD and OPTIONS routes: %s %s', async (file, content) => {
    const findings = await api(file, content);
    expect(at(findings, 'Missing Authentication')).toContainEqual([1, 'critical']);
    expect(at(findings, 'Missing Rate Limiting')).toContainEqual([1, 'high']);
  });

  it('restores sink strings after a nonliteral prefix', () => {
    const content = "const prefix = '';\nnew vm.Script(prefix + 'eval(input)').runInNewContext({input});\n";
    expect(at(owasp('vm.js', content), 'dangerous-function')).toContainEqual([2, 'critical']);
  });

  it('keeps the strings of a timer callback masked', () => {
    expect(at(owasp('timer.js', "setTimeout(() => console.log('Avoid eval() here'), 0);\n"), 'dangerous-function')).toEqual([]);
  });

  it('keeps a weak cipher transformation string', async () => {
    const content = 'Cipher cardEncrypt = Cipher.getInstance("DES/ECB/PKCS5Padding");\n';
    expect((await compliance('Pay.java', content)).map(v => v.type)).toContain('Weak Encryption Algorithm');
  });

  it('does not read a description string as a weak algorithm', async () => {
    const content = 'String cardEncryptNote = "description of the flow";\n';
    expect((await compliance('Pay.java', content)).map(v => v.type)).not.toContain('Weak Encryption Algorithm');
  });
});

describe('twenty-seventh-review cases', () => {
  it('restores the whole SQL template around a nested template', async () => {
    const line = 'database.execute(`INSERT INTO cards (${column(`cvv`)}) VALUES (?)`, [value]);';
    expect((await compliance('store.js', `${line}\n`)).map(v => v.type)).toContain('CVV/CVC Storage');
  });

  it('reads a multi-line Function call', () => {
    const content = 'Function(\n  parameterName,\n  "return eval(input)"\n)(userInput);\n';
    expect(at(owasp('run.js', content), 'dangerous-function')).toContainEqual([3, 'critical']);
  });
});

describe('twenty-eighth-review cases', () => {
  it.each([
    ['router := http.NewServeMux()\nrouter.HandleFunc("/private", privateHandler)\n'],
    ['http.Handle("/private", privateHandler)\n'],
  ])('keeps Go HandleFunc and Handle registrations: %s', async content => {
    const findings = await api('server.go', content);
    expect(at(findings, 'Missing Authentication').length).toBe(1);
    expect(at(findings, 'Missing Rate Limiting').length).toBe(1);
  });

  it('restores a concatenated timer source', () => {
    const content = "const prefix = '';\nsetTimeout(prefix + 'eval(input)', 10);\n";
    expect(at(owasp('timer.js', content), 'dangerous-function')).toContainEqual([2, 'critical']);
  });

  it.each([
    ["setTimeout(function () { console.log('Avoid eval() here'); }, 0);"],
    ["setTimeout(async (x) => console.log('Avoid eval() here'), 0);"],
    ["setTimeout(done, 10, 'eval(input) is only a message');"],
  ])('keeps timer callback strings and later arguments masked: %s', line => {
    expect(at(owasp('timer.js', `${line}\n`), 'dangerous-function')).toEqual([]);
  });

  it('keeps eval inside a timer callback', () => {
    expect(at(owasp('timer.js', "setTimeout(() => eval('2 + 2'), 0);\n"), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('reports logging a plural card collection', async () => {
    const content = 'const cards = [{card_number: "4111111111111111"}];\nconsole.log(cards);\n';
    expect((await compliance('pay.js', content)).map(v => v.type)).toContain('Card Data in Logs');
  });

  it('keeps an optional shell call', () => {
    const content = "import {exec} from 'node:child_process';\nexec?.(`cat ${req.query.path}`);\n";
    expect(at(owasp('run.ts', content), 'command-injection')).toContainEqual([2, 'critical']);
  });

  it('restores timer sources in linear time on hostile lines', () => {
    for (const line of ['setTimeout(() => '.repeat(200_000), 'setTimeout(x, '.repeat(200_000), 'setTimeout((('.repeat(200_000)]) {
      const start = process.hrtime.bigint();
      owasp('big.js', line);
      expect(Number(process.hrtime.bigint() - start) / 1e9).toBeLessThan(5);
    }
  });
});

describe('twenty-ninth-review cases', () => {
  it('reads the keys of a JSON record passed to JSON.parse', async () => {
    const types = (await compliance('store.js', 'store(JSON.parse(\'{"cvv":"123"}\'));\n')).map(v => v.type);
    expect(types).toEqual(expect.arrayContaining(['CVV/CVC Storage']));
  });

  it('keeps a JSON-looking message outside a parser call masked', async () => {
    const types = (await compliance('store.js', 'log(\'{"cvv": "redacted"} is never stored\');\n')).map(v => v.type);
    expect(types).not.toContain('CVV/CVC Storage');
  });

  it.each([
    ['db.query(`-- fetch saved payment data\nSELECT card_number, cvv FROM cards`);'],
    ['db.query("/* saved cards */ SELECT card_number, cvv FROM cards");'],
  ])('reads SQL that begins with a comment: %s', async line => {
    expect((await compliance('store.js', `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });
});

describe('thirtieth-review cases', () => {
  it('reads nested timers ending in a callback in linear time', () => {
    const n = 20_000;
    const content = 'const label = "timer";\n' + 'setTimeout('.repeat(n) + '() => 1' + ')'.repeat(n) + '\n';
    const start = process.hrtime.bigint();
    owasp('nested.js', content);
    expect(Number(process.hrtime.bigint() - start) / 1e9).toBeLessThan(3);
  });

  it('still treats an arrow first argument as a callback', () => {
    expect(at(owasp('timer.js', "setTimeout((a, b) => log('Avoid eval() here'), 0);\n"), 'dangerous-function')).toEqual([]);
  });
});

describe('thirty-first-review cases', () => {
  it('does not treat a path-keyed cache as a server', async () => {
    const findings = await api('cache.js', "const appCache = new Map();\nappCache.delete('/users');\n");
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([]);
  });

  it('keeps a destructive route on an express app', async () => {
    const findings = await api('server.js', "expressApp.delete('/users/:id', remove);\n");
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it.each([
    ['React.createElement(\'div\', {"dangerouslySetInnerHTML": {__html: req.query.html}});'],
    ["el['innerHTML'] = req.query.html;"],
  ])('keeps a quoted HTML-sink key: %s', line => {
    expect(at(owasp('view.js', `${line}\n`), 'xss')).toEqual([[1, 'high']]);
  });

  it('does not read a quoted sink name inside a message as a key', () => {
    expect(at(owasp('view.js', 'const msg = \'never set "dangerouslySetInnerHTML": directly\';\n'), 'xss')).toEqual([]);
  });
});

describe('thirty-second-review cases', () => {
  it.each([
    ['server.py', '@app.websocket("/private")\nasync def private(websocket):\n    await websocket.accept()\n'],
    ['server.js', "app.ws('/private', handler);\n"],
  ])('keeps WebSocket endpoints: %s', async (file, content) => {
    expect(at(await api(file, content), 'Missing Authentication')).toContainEqual([1, 'critical']);
  });

  it('reads PHP code after a closed block comment', () => {
    const content = '<?php\n$name = $_GET["name"];\n/* execute */ $output = `printf %s ${name}`;\n';
    expect(at(owasp('run.php', content), 'command-injection').map(([line]) => line)).toEqual([3]);
  });

  it('still ignores a backtick inside an unclosed PHP block comment', () => {
    const content = '<?php\n/* $output = `printf %s ${name}`;\n';
    expect(at(owasp('run.php', content), 'command-injection')).toEqual([]);
  });
});

describe('thirty-third-review cases', () => {
  it.each([
    ["setTimeout([prefix, 'eval(input)'].join(''), 10);"],
    ["setTimeout({a: prefix, b: 'eval(input)'}.b, 10);"],
  ])('reads a timer source that holds an array or object: %s', line => {
    expect(at(owasp('timer.js', `const prefix = '';\n${line}\n`), 'dangerous-function')).toContainEqual([2, 'critical']);
  });
});

describe('thirty-fourth-review cases', () => {
  it.each([
    ["import {exec} from 'child_process';\nexec(\n  // run command\n  `cat ${req.query.path}`\n);\n"],
    ["import {exec} from 'child_process';\nexec(\n\n  `cat ${req.query.path}`\n);\n"],
  ])('reads a shell argument past comment and blank lines %#', content => {
    expect(at(owasp('run.ts', content), 'command-injection')).toContainEqual([2, 'critical']);
  });

  it('reads field names in a Go struct tag', async () => {
    const content = 'package store\n\ntype Stored struct {\n\tValue string `json:"cvv" db:"cvv"`\n}\n';
    expect((await compliance('store.go', content)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it('keeps a Go raw-string message masked', async () => {
    const content = 'package store\n\nconst help = `card number: see the docs`\n';
    expect((await compliance('store.go', content)).map(v => v.type)).not.toContain('Unencrypted Cardholder Data');
  });

  it('keeps a Ruby route registered without parentheses', async () => {
    const findings = await api('server.rb', "app = Class.new(Sinatra::Base)\napp.get '/private' do\n  'ok'\nend\n");
    expect(at(findings, 'Missing Authentication')).toContainEqual([2, 'critical']);
    expect(at(findings, 'Missing Rate Limiting')).toContainEqual([2, 'high']);
  });
});

describe('thirty-fifth-review cases', () => {
  it('reads a shell argument expression that spans lines', () => {
    const content = "import {exec} from 'child_process';\nexec(\n  prefix\n  + `cat ${req.query.path}`\n);\n";
    expect(at(owasp('run.ts', content), 'command-injection')).toContainEqual([2, 'critical']);
  });

  it('ignores arithmetic in a shell call options object', () => {
    const content = "import {execSync} from 'child_process';\nexecSync('git status', {maxBuffer: 1024 + 1024});\n";
    expect(at(owasp('run.ts', content), 'command-injection')).toEqual([]);
  });

  it('keeps an interpolated spawn argument list', () => {
    const content = "import {spawn} from 'child_process';\nspawn('sh', ['-c', `cat ${req.query.path}`]);\n";
    const descriptions = owasp('run.ts', content).filter(f => f.category === 'command-injection').map(f => f.description);
    expect(descriptions).toContain('Potential command injection');
  });

  it('reads a CTE with a column list', async () => {
    const line = "db.query('WITH saved(card_number, cvv) AS (SELECT card_number, cvv FROM cards) SELECT * FROM saved');";
    expect((await compliance('store.js', `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it('restores a dotted MongoDB update key', async () => {
    const line = "db.collection('users').updateOne({_id: id}, {$set: {'payment.card_number': value}});";
    expect((await compliance('users.js', `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });
});

describe('thirty-sixth-review cases', () => {
  it.each([
    ["db.query('SELECT card_number, cvv ' + 'FROM cards');"],
    ["db.query('SELECT ' + 'card_number, cvv FROM cards');"],
  ])('reads SQL built from concatenated pieces: %s', async line => {
    expect((await compliance('store.js', `${line}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it('keeps concatenated prose outside a database call masked', async () => {
    const line = "log('select a theme ' + 'card_number is required');";
    expect((await compliance('store.js', `${line}\n`)).map(v => v.type)).not.toContain('Unencrypted Cardholder Data');
  });
});

describe('thirty-seventh-review cases', () => {
  it('reads a shell argument that starts on the call line and continues', () => {
    const content = "import {exec} from 'child_process';\nexec(prefix\n  + `cat ${req.query.path}`\n);\n";
    expect(at(owasp('run.ts', content), 'command-injection')).toContainEqual([2, 'critical']);
  });

  it('reads the string branch of a conditional timer argument', () => {
    expect(at(owasp('timer.js', "setTimeout(enabled ? () => {} : 'eval(input)', 10);\n"), 'dangerous-function'))
      .toContainEqual([1, 'critical']);
  });

  it.each([
    ["secret_key = '''abc123'''"],
    ['private_key = """-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----"""'],
  ])('keeps a triple-quoted Python credential: %s', async content => {
    expect((await compliance('settings.py', `${content}\n`)).map(v => v.type)).toContain('Hardcoded Credentials');
  });

  it('still skips an empty triple-quoted value', async () => {
    expect((await compliance('settings.py', "secret_key = ''''''\n")).map(v => v.type)).not.toContain('Hardcoded Credentials');
  });
});

describe('thirty-eighth-review cases', () => {
  it.each([
    ["app.delete(BASE_PATH + '/users/:id', removeUser);"],
    ["app.delete(makePath('/users/:id'), removeUser);"],
  ])('keeps a route whose path is an expression: %s', async line => {
    const findings = await api('server.js', `${line}\n`);
    expect(at(findings, 'Missing Authentication')).toEqual([[1, 'critical']]);
    expect(at(findings, 'Unprotected Destructive Operation')).toEqual([[1, 'critical']]);
  });

  it('does not read a one-argument app getter as a route', async () => {
    expect(at(await api('server.js', "const mode = app.get(prefix + 'env');\n"), 'Missing Authentication')).toEqual([]);
  });

  it.each([
    ["eval.call(null, 'eval(\"6 * 7\")');"],
    ["eval.apply(null, ['eval(\"6 * 7\")']);"],
  ])('restores strings passed through call and apply: %s', line => {
    expect(at(owasp('run.js', `${line}\n`), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('reports card data logged with Go slog', async () => {
    const content = 'package pay\n\nfunc charge(cardNumber string) {\n\tslog.Info("checkout", "number", cardNumber)\n}\n';
    expect((await compliance('pay.go', content)).map(v => v.type)).toContain('Card Data in Logs');
  });
});

describe('thirty-ninth-review cases', () => {
  it.each([
    ["const query = 'select card_number, cvv from cards';\ndb.query(query);"],
    ['const rows = await sql`select card_number, cvv from cards`;'],
    ["const cardSql = 'select card_number, cvv ' + 'from cards';"],
  ])('reads lowercase SQL kept in a query variable or tagged template: %s', async content => {
    expect((await compliance('store.js', `${content}\n`)).map(v => v.type)).toContain('Unencrypted Cardholder Data');
  });

  it('keeps lowercase prose in an ordinary variable masked', async () => {
    const content = "const label = 'select card_number then save from the menu';\n";
    expect((await compliance('store.js', content)).map(v => v.type)).not.toContain('Unencrypted Cardholder Data');
  });
});

describe('fortieth-review cases', () => {
  it('restores the template passed to Function as a tag', () => {
    expect(at(owasp('run.js', 'Function`return eval("6 * 7")`();\n'), 'dangerous-function')).toContainEqual([1, 'critical']);
  });

  it('reads a comma expression that starts with a function', () => {
    expect(at(owasp('timer.js', "setTimeout((function () {}, 'eval(input)'), 10);\n"), 'dangerous-function'))
      .toContainEqual([1, 'critical']);
  });

  it.each([
    ["setTimeout(function () { console.log('Avoid eval() here'); }, 0);"],
    ["setTimeout((function named(a) { log('Avoid eval() here'); }), 0);"],
  ])('keeps a function callback masked: %s', line => {
    expect(at(owasp('timer.js', `${line}\n`), 'dangerous-function')).toEqual([]);
  });

  it('skips nested function callbacks in linear time', () => {
    const n = 20_000;
    const content = 'setTimeout(function () {'.repeat(n) + '}, 1);'.repeat(n) + '\n';
    const start = process.hrtime.bigint();
    owasp('nested.js', content);
    expect(Number(process.hrtime.bigint() - start) / 1e9).toBeLessThan(3);
  });
});

describe('forty-first-review cases', () => {
  it('keeps a lowercase decorator with a keyword path', async () => {
    const findings = await api('server.py', "@get(path='/private')\nasync def private() -> str:\n    return 'ok'\n");
    expect(at(findings, 'Missing Authentication')).toContainEqual([1, 'critical']);
    expect(at(findings, 'Missing Rate Limiting')).toContainEqual([1, 'high']);
  });

  it('scans a Java file raw when a Unicode escape can end a comment', () => {
    const content = 'class Run { void run(String input) throws Exception {\n' +
      '// \\u000a Runtime.getRuntime().exec(new String[]{"sh", "-c", "cat " + input});\n} }\n';
    expect(at(owasp('Run.java', content), 'command-injection')).toContainEqual([2, 'critical']);
  });

  it('keeps a Java comment masked beside an ordinary Unicode escape', () => {
    const content = 'class Run { String s = "caf\\u00e9"; // Runtime.getRuntime().exec("ls " + x)\n}\n';
    expect(at(owasp('Run.java', content), 'command-injection')).toEqual([]);
  });

  it('keeps a Bun subprocess call', () => {
    expect(at(owasp('run.ts', 'Bun.spawn(["sh", "-c", `cat ${req.query.path}`]);\n'), 'command-injection').length).toBeGreaterThan(0);
  });
});
