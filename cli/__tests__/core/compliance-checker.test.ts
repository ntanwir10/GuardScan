import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ComplianceChecker, hasEmailAssignment } from '../../src/core/compliance-checker';

describe('ComplianceChecker GDPR identification numbers', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-test-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function identificationLines(file: string, content: string): Promise<number[]> {
    fs.writeFileSync(path.join(root, file), content);
    const reports = await new ComplianceChecker().check(root);
    return reports
      .flatMap(report => report.violations)
      .filter(violation => violation.description.includes('Identification Number'))
      .map(violation => violation.line);
  }

  it('does not treat software license metadata as personal data', async () => {
    // package.json and every package-lock.json entry carry an SPDX "license" field.
    const manifest = ['{', '  "name": "acme-api",', '  "license": "MIT",', '  "licenses": ["Apache-2.0"]', '}'].join('\n');
    await expect(identificationLines('package.json', manifest)).resolves.toEqual([]);
  });

  it('still flags identification-number fields', async () => {
    const code = [
      'const user = {',
      '  passport_number: input.passport,',
      '  driverLicense: input.dl,',
      '  drivers_license: input.dl,',
      '  license_number: input.licenseNumber,',
      '  id_number: input.nationalId,',
      '  license: "MIT",',
      '};',
    ].join('\n');
    await expect(identificationLines('user.js', code)).resolves.toEqual([2, 3, 4, 5, 6]);
  });
});

describe('ComplianceChecker .gitignore handling', () => {
  it('skips gitignored files and directories but still scans the rest', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-ignore-'));
    try {
      const code = 'const user = { passport_number: input.passport };\n';
      fs.mkdirSync(path.join(root, 'generated'));
      fs.writeFileSync(path.join(root, '.gitignore'), 'generated/\n*.local.js\n');
      for (const file of ['generated/a.js', 'secret.local.js', 'kept.js']) {fs.writeFileSync(path.join(root, file), code);}
      const reports = await new ComplianceChecker().check(root);
      const files = [...new Set(reports.flatMap(report => report.violations).map(v => path.relative(root, v.file)))];
      expect(files).toEqual(['kept.js']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ComplianceChecker .gitignore case sensitivity', () => {
  it('ignores config.js for `Config.js` only on a case-insensitive filesystem', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-case-'));
    try {
      fs.writeFileSync(path.join(root, '.gitignore'), 'Config.js\n');
      fs.writeFileSync(path.join(root, 'config.js'), 'const user = { passport_number: input.passport };\n');
      const caseInsensitive = fs.existsSync(path.join(root, '.GITIGNORE'));
      const reports = await new ComplianceChecker().check(root);
      const files = [...new Set(reports.flatMap(report => report.violations).map(v => path.relative(root, v.file)))];
      expect(files).toEqual(caseInsensitive ? [] : ['config.js']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ComplianceChecker on long lines', () => {
  const EMAIL_REGEX = /(email|e-mail).*[:=]\s*[^\s]+@[^\s]+/i;

  it('matches exactly what the original email regex matched', () => {
    const parts = ['email', 'e-mail', 'E-MAIL', ':', '=', ' ', '\t', '@', 'a', 'x', '\r', ' ', 'mail'];
    let seed = 11;
    const next = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    for (let n = 0; n < 20000; n++) {
      let line = '';
      for (let i = next() % 12; i > 0; i--) {line += parts[next() % parts.length];}
      expect([line, hasEmailAssignment(line)]).toEqual([line, EMAIL_REGEX.test(line)]);
    }
    expect(hasEmailAssignment('user.email = "jane@example.com"')).toBe(true);
    expect(hasEmailAssignment('email: @x')).toBe(false);
  });

  it('finishes quickly on a multi-megabyte single-line JSON file', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-long-'));
    try {
      const nodes = Array.from({length: 60000}, (_, i) => `{"id":"n${i}","email":"x${i}","phone":"${i}","user":"data:${i}"}`);
      fs.writeFileSync(path.join(root, 'graph.json'), `{"nodes":[${nodes.join(',')}]}`);
      const start = Date.now();
      await new ComplianceChecker().check(root);
      expect(Date.now() - start).toBeLessThan(10000);
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  });
});
