/**
 * OWASP Scanner Tests
 *
 * Tests for OWASP Top 10 vulnerability detection
 */

import * as owasp from "../../src/core/owasp-scanner";
import { OwaspScanner } from "../../src/core/owasp-scanner";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

import { describe, expect, it, beforeEach, afterEach } from "@jest/globals";

describe("OwaspScanner", () => {
  let scanner: OwaspScanner;
  let tempDir: string;

  beforeEach(() => {
    scanner = new OwaspScanner();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "owasp-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("SQL Injection Detection", () => {
    it("should detect SQL injection vulnerabilities", async () => {
      const code = `
        function getUserById(id: string) {
          const query = "SELECT * FROM users WHERE id = '" + id + "'";
          return db.execute(query);
        }
      `;
      const filePath = path.join(tempDir, "sql-injection.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const sqlInjection = results.find((r) => r.category === "sql-injection");
      expect(sqlInjection).toBeDefined();
      expect(sqlInjection?.severity).toBe("high");
    });

    it("should not flag parameterized queries", async () => {
      const code = `
        function getUserById(id: string) {
          const query = "SELECT * FROM users WHERE id = ?";
          return db.execute(query, [id]);
        }
      `;
      const filePath = path.join(tempDir, "safe-query.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const sqlInjection = results.find((r) => r.category === "sql-injection");
      expect(sqlInjection).toBeUndefined();
    });
  });

  describe("XSS Detection", () => {
    it("should detect XSS vulnerabilities with innerHTML", async () => {
      const code = `
        function displayMessage(msg: string) {
          document.getElementById('message').innerHTML = msg;
        }
      `;
      const filePath = path.join(tempDir, "xss.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const xss = results.find((r) => r.category === "xss");
      expect(xss).toBeDefined();
      expect(xss?.severity).toBe("high");
    });

    it("should detect XSS in React dangerouslySetInnerHTML", async () => {
      const code = `
        function Component({ html }: { html: string }) {
          return <div dangerouslySetInnerHTML={{ __html: html }} />;
        }
      `;
      const filePath = path.join(tempDir, "react-xss.tsx");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const xss = results.find((r) => r.category === "xss");
      expect(xss).toBeDefined();
    });

    it("should not flag safe text content", async () => {
      const code = `
        function displayMessage(msg: string) {
          document.getElementById('message').textContent = msg;
        }
      `;
      const filePath = path.join(tempDir, "safe-text.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const xss = results.find((r) => r.category === "xss");
      expect(xss).toBeUndefined();
    });
  });

  describe("Command Injection Detection", () => {
    it("should detect command injection with exec", async () => {
      const code = `
        import { exec } from 'child_process';

        function runCommand(cmd: string) {
          exec('ls ' + cmd, (error, stdout) => {
            console.log(stdout);
          });
        }
      `;
      const filePath = path.join(tempDir, "cmd-injection.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const cmdInjection = results.find(
        (r) => r.category === "command-injection"
      );
      expect(cmdInjection).toBeDefined();
      expect(cmdInjection?.severity).toBe("critical");
    });

    it("should detect command injection with spawn", async () => {
      const code = `
        import { spawn } from 'child_process';

        function gitClone(repo: string) {
          spawn('git', ['clone', repo]);
        }
      `;
      const filePath = path.join(tempDir, "spawn.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      // spawn with array is safer but should still be flagged for review
      const cmdInjection = results.find(
        (r) => r.category === "command-injection"
      );
      expect(cmdInjection).toBeDefined();
      expect(cmdInjection?.severity).toBe("medium");
    });
  });

  describe("Path Traversal Detection", () => {
    it("should detect path traversal vulnerabilities", async () => {
      const code = `
        function readFile(filename: string) {
          return fs.readFileSync('./uploads/' + filename);
        }
      `;
      const filePath = path.join(tempDir, "path-traversal.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const pathTraversal = results.find(
        (r) => r.category === "path-traversal"
      );
      expect(pathTraversal).toBeDefined();
    });

    it("should not flag sanitized paths", async () => {
      const code = `
        import path from 'path';

        function readFile(filename: string) {
          const safePath = path.basename(filename);
          return fs.readFileSync('./uploads/' + safePath);
        }
      `;
      const filePath = path.join(tempDir, "safe-path.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const pathTraversal = results.find(
        (r) => r.category === "path-traversal"
      );
      expect(pathTraversal).toBeUndefined();
    });

    it("flags a path variable only inside a file operation", async () => {
      const code = "const fullPath = baseDir + '/report.txt';\nconst data = fs.readFileSync(uploadPath + name);\n";
      const results = await scanner.scanFile(path.join(tempDir, "path-var.ts"), code, "typescript");
      const lines = results.filter((r) => r.category === "path-traversal").map((r) => r.line);
      expect([...new Set(lines)]).toEqual([2]);
    });
  });

  describe("Insecure Deserialization Detection", () => {
    it("should detect unsafe JSON.parse usage", async () => {
      const code = `
        function processData(data: string) {
          const obj = JSON.parse(data);
          eval(obj.code); // Very dangerous!
        }
      `;
      const filePath = path.join(tempDir, "unsafe-deserialize.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const evalUsage = results.find(
        (r) => r.category === "dangerous-function"
      );
      expect(evalUsage).toBeDefined();
    });

    it("should detect eval() usage", async () => {
      const code = `
        function calculate(expr: string) {
          return eval(expr);
        }
      `;
      const filePath = path.join(tempDir, "eval.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const evalUsage = results.find(
        (r) => r.category === "dangerous-function"
      );
      expect(evalUsage).toBeDefined();
      expect(evalUsage?.severity).toBe("critical");
    });
  });

  describe("Weak Cryptography Detection", () => {
    it("should detect MD5 usage", async () => {
      const code = `
        import crypto from 'crypto';

        function hashPassword(password: string) {
          return crypto.createHash('md5').update(password).digest('hex');
        }
      `;
      const filePath = path.join(tempDir, "weak-crypto.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const weakCrypto = results.find(
        (r) => r.category === "weak-cryptography"
      );
      expect(weakCrypto).toBeDefined();
      expect(weakCrypto?.severity).toBe("high");
    });

    it("should detect SHA1 usage", async () => {
      const code = `
        import crypto from 'crypto';

        function hashData(data: string) {
          return crypto.createHash('sha1').update(data).digest('hex');
        }
      `;
      const filePath = path.join(tempDir, "sha1.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const weakCrypto = results.find(
        (r) => r.category === "weak-cryptography"
      );
      expect(weakCrypto).toBeDefined();
    });

    it("should not flag strong cryptography", async () => {
      const code = `
        import crypto from 'crypto';

        function hashPassword(password: string) {
          return crypto.createHash('sha256').update(password).digest('hex');
        }
      `;
      const filePath = path.join(tempDir, "strong-crypto.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const weakCrypto = results.find(
        (r) => r.category === "weak-cryptography"
      );
      expect(weakCrypto).toBeUndefined();
    });
  });

  describe("Insecure Random Detection", () => {
    it("should detect Math.random() for security purposes", async () => {
      const code = `
        function generateToken() {
          return Math.random().toString(36);
        }
      `;
      const filePath = path.join(tempDir, "weak-random.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const weakRandom = results.find((r) => r.category === "insecure-random");
      expect(weakRandom).toBeDefined();
    });

    it("should not flag crypto.randomBytes", async () => {
      const code = `
        import crypto from 'crypto';

        function generateToken() {
          return crypto.randomBytes(32).toString('hex');
        }
      `;
      const filePath = path.join(tempDir, "secure-random.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const weakRandom = results.find((r) => r.category === "insecure-random");
      expect(weakRandom).toBeUndefined();
    });
  });

  describe("Authentication Issues Detection", () => {
    it("should detect missing authentication middleware", async () => {
      const code = `
        app.get('/admin/users', (req, res) => {
          res.json(getAllUsers());
        });
      `;
      const filePath = path.join(tempDir, "no-auth.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const authIssue = results.find(
        (r) => r.category === "missing-authentication"
      );
      expect(authIssue).toBeDefined();
    });

    it("should not flag routes with authentication", async () => {
      const code = `
        app.get('/admin/users', authenticate, authorize(['admin']), (req, res) => {
          res.json(getAllUsers());
        });
      `;
      const filePath = path.join(tempDir, "with-auth.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const authIssue = results.find(
        (r) => r.category === "missing-authentication"
      );
      expect(authIssue).toBeUndefined();
    });
  });

  describe("CORS Misconfiguration Detection", () => {
    it("should detect wildcard CORS origin", async () => {
      const code = `
        app.use(cors({
          origin: '*'
        }));
      `;
      const filePath = path.join(tempDir, "cors.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const corsIssue = results.find(
        (r) => r.category === "cors-misconfiguration"
      );
      expect(corsIssue).toBeDefined();
    });

    it("should not flag specific CORS origins", async () => {
      const code = `
        app.use(cors({
          origin: 'https://example.com'
        }));
      `;
      const filePath = path.join(tempDir, "safe-cors.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      const corsIssue = results.find(
        (r) => r.category === "cors-misconfiguration"
      );
      expect(corsIssue).toBeUndefined();
    });
  });

  describe("Comprehensive Scan", () => {
    it("should detect multiple vulnerability types in one file", async () => {
      const code = `
        import { exec } from 'child_process';
        import crypto from 'crypto';

        function vulnerableFunction(userInput: string) {
          // SQL Injection
          const query = "SELECT * FROM users WHERE name = '" + userInput + "'";

          // Command Injection
          exec('ls ' + userInput);

          // Weak Cryptography
          const hash = crypto.createHash('md5').update(userInput).digest('hex');

          // XSS
          document.getElementById('output').innerHTML = userInput;

          return { query, hash };
        }
      `;
      const filePath = path.join(tempDir, "multiple-vulns.ts");
      fs.writeFileSync(filePath, code);

      const results = await scanner.scanFile(filePath, code, "typescript");

      expect(results.length).toBeGreaterThanOrEqual(4);
      expect(results.some((r) => r.category === "sql-injection")).toBe(true);
      expect(results.some((r) => r.category === "command-injection")).toBe(
        true
      );
      expect(results.some((r) => r.category === "weak-cryptography")).toBe(
        true
      );
      expect(results.some((r) => r.category === "xss")).toBe(true);
    });
  });

  describe("Performance", () => {
    it("should scan large files efficiently", async () => {
      let code = 'import fs from "fs";\n';
      for (let i = 0; i < 1000; i++) {
        code += `function func${i}() { return ${i}; }\n`;
      }
      const filePath = path.join(tempDir, "large.ts");
      fs.writeFileSync(filePath, code);

      const start = Date.now();
      await scanner.scanFile(filePath, code, "typescript");
      const duration = Date.now() - start;

      expect(duration).toBeLessThan(2000); // Should complete in < 2 seconds
    });
  });
});

describe("OwaspScanner linear-time line patterns", () => {
  const FILE_OPS = "readFile|writeFile|readFileSync|writeFileSync|open|createReadStream|createWriteStream";
  const JS_CALL = String.raw`(?:(?<![\w$.])|\b(?:child_process|childProcess|cp|shell)\.)(?:exec|spawn|system|popen)`;
  const noise = [" ", "\r", "\u2028", "\u2029", ")", "(", "a", "\"", "'", "+", "$", "{", "}", "=", "*", "[", "]", "6", "<"];
  // [name, original regex(es) copied from the pre-fix scanner, replacement, tokens that exercise it]
  const cases: Array<[string, (l: string) => boolean, (l: string) => boolean, string[]]> = [
    ["file op concat", (l) => new RegExp(`(${FILE_OPS})\\s*\\([^)]*\\+`).test(l), (l) => owasp.FILE_OP_CONCAT.test(l),
      ["readFile", "open", "createReadStream", "(", "+", ")", " ", "\r"]],
    ["file op filename or path", (l) => new RegExp(`(${FILE_OPS})\\s*\\([^)]*(?:filename|path)`, "i").test(l),
      (l) => owasp.FILE_OP_FILENAME.test(l), ["readFile", "OPEN", "(", "filename", "FILENAME", ")", "path", "Path", " "]],
    ["weak key literal", (l) => /(encrypt|cipher|aes).*key.*=.*['"][^'"]{16,}['"]/i.test(l), (l) => owasp.WEAK_KEY_LITERAL.test(l),
      ["encrypt", "Cipher", "key", "KEY", "=", "\"abcdefghijklmnop\"", "\"abc\"", "\"", "\r"]],
    ["sql concat", (l) => /(SELECT|INSERT|UPDATE|DELETE|DROP|CREATE).*\+/.test(l), (l) => owasp.SQL_CONCAT.test(l),
      ["SELECT", "DROP", "select", "+", " ", "\r"]],
    ["sql template", (l) => /\$\{.*\}.*FROM/.test(l), (l) => owasp.SQL_TEMPLATE.test(l), ["${", "}", "FROM", "from", "$", "{"]],
    ["nosql operator", (l) => /(find|findOne|update|remove)\s*\(.*\$/.test(l), (l) => owasp.NOSQL_OPERATOR.test(l),
      ["find", "findOne", "update", " (", "(", "$", "\r", " "]],
    // A template counts only after a shell call; in JS/TS only bare calls and child_process/shelljs receivers are shell calls.
    ["command concat/template", (l) => /(exec|spawn|system|popen)\s*\(.*\+|(exec|spawn|system|popen)\s*\(.*`.*\$\{/.test(l),
      (l) => owasp.COMMAND_CONCAT.test(l) || owasp.COMMAND_TEMPLATE.test(l), ["exec", "system", "popen", " (", "(", "+", "`", "${", "\r"]],
    ["js command concat/template", (l) => new RegExp(String.raw`${JS_CALL}\s*\(.*\+|${JS_CALL}\s*\(.*` + "`" + String.raw`.*\$\{`).test(l),
      (l) => owasp.JS_COMMAND_CONCAT.test(l) || owasp.JS_COMMAND_TEMPLATE.test(l),
      ["exec", "spawn", ".", "re.", "cp.", "shell.", "child_process.", "_", "$", "(", " (", "+", "`", "${", "\r"]],
    ["array with identifier", (l) => /\[.*[a-zA-Z_$][a-zA-Z0-9_$]*.*\]/.test(l), (l) => owasp.ARRAY_WITH_IDENTIFIER.test(l),
      ["[", "]", "x", "_", "$", "1", "-", "\r"]],
    ["ldap filter", (l) => /ldap.*filter.*\+/.test(l.toLowerCase()), (l) => owasp.LDAP_FILTER_CONCAT.test(l.toLowerCase()),
      ["ldap", "LDAP", "filter", "Filter", "+", "\r"]],
    ["weak password policy", (l) => /password.*length.*<.*6|password.*\{1,5\}/i.test(l),
      (l) => owasp.SHORT_PASSWORD_LENGTH.test(l) || owasp.SHORT_PASSWORD_QUANTIFIER.test(l),
      ["password", "PASSWORD", "length", "<", "6", "{1,5}", "{1,5", "\r"]],
    ["cors wildcard", (l) => /Access-Control-Allow-Origin.*\*|origin.*['"]\*['"]|cors\(.*origin.*\*/.test(l),
      (l) => owasp.CORS_HEADER_WILDCARD.test(l) || owasp.CORS_ORIGIN_WILDCARD.test(l) || owasp.CORS_CALL_WILDCARD.test(l),
      ["Access-Control-Allow-Origin", "origin", "cors(", "'*'", "\"*\"", "*", "\r"]],
    ["insecure cookie", (l) => /session.*cookie.*secure.*false|httpOnly.*false/i.test(l),
      (l) => owasp.INSECURE_COOKIE.test(l) || owasp.HTTPONLY_FALSE.test(l),
      ["session", "Cookie", "secure", "false", "httpOnly", "HTTPONLY", "\r"]],
    ["weak session id/token", (l) => /sessionId.*=.*Math\.random|token.*=.*Date\.now/.test(l),
      (l) => owasp.WEAK_SESSION_ID.test(l) || owasp.WEAK_TOKEN.test(l), ["sessionId", "token", "=", "Math.random", "Date.now", "\r"]],
    ["unsafe deserialization", (l) => /pickle\.loads|yaml\.load|unserialize|json_decode.*assoc/i.test(l),
      (l) => /pickle\.loads|yaml\.load|unserialize/i.test(l) || owasp.JSON_DECODE_ASSOC.test(l),
      ["pickle.loads", "YAML.load", "unserialize", "json_decode", "assoc", "\r"]],
    ["json parse user input", (l) => /JSON\.parse\s*\(.*req\.|JSON\.parse\s*\(.*input|JSON\.parse\s*\(.*params/.test(l),
      (l) => owasp.JSON_PARSE_USER_INPUT.test(l), ["JSON.parse", " (", "(", "req.", "input", "params", "\r"]],
    ["external script", (l) => /<script.*src=["']https?:\/\//.test(l), (l) => owasp.EXTERNAL_SCRIPT.test(l),
      ["<script", "src=\"", "src='", "http://", "https://", "http:/", "\r"]],
    ["credit card", (l) => /(password|token|secret|credit.*card|ssn)/i.test(l),
      (l) => /(password|token|secret|ssn)/i.test(l) || owasp.CREDIT_CARD.test(l), ["credit", "Card", "ssn", "token", "\r"]],
    ["ssrf fetch/get", (l) => /(fetch|axios|request|http\.get)\s*\(.*req\.|\.get\(.*params\./i.test(l),
      (l) => owasp.SSRF_FETCH.test(l) || owasp.SSRF_GET_PARAMS.test(l),
      ["fetch", "Axios", "http.get", " (", "(", "req.", ".get(", "params.", "\r"]],
    ["ssrf url", (l) => /new URL\(.*req\.|URL\.parse\(.*params/i.test(l),
      (l) => owasp.SSRF_NEW_URL.test(l) || owasp.SSRF_URL_PARSE.test(l), ["new URL(", "URL.parse(", "req.", "params.", "params", "[\"url\"]", ")", "\r"]],
  ];

  it.each(cases)("%s: matches the original regex on random lines", (_name, original, replacement, tokens) => {
    let seed = 7;
    const next = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed >>> 4; };
    const parts = [...tokens, ...tokens, ...noise];
    let mismatches = 0;
    let positives = 0;
    for (let n = 0; n < 20000; n++) {
      let line = "";
      for (let i = next() % 12; i > 0; i--) {line += parts[next() % parts.length];}
      const expected = original(line);
      if (expected) {positives++;}
      if (replacement(line) !== expected) {mismatches++;}
    }
    expect(mismatches).toBe(0);
    expect(positives).toBeGreaterThan(0);
  });

  it("does not hang on 250 KB single lines built from token-dense fragments", () => {
    const scanner = new OwaspScanner();
    const fragments = ["open(", "`${", "<script>", "password = \"", "fs.readFile(", "system(", "exec(", "exec(b64decode(",
      "SELECT ", "find(", "[", "origin", "JSON.parse(", "fetch(", "new URL(", "session cookie ", "credit ", "key "];
    const start = Date.now();
    for (const fragment of fragments) {
      const line = fragment.repeat(Math.ceil(250000 / fragment.length));
      scanner.scanFile("hostile.js", line, "javascript");
    }
    expect(Date.now() - start).toBeLessThan(20000);
  });
});
