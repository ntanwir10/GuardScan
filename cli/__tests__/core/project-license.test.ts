import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { projectLicenseNotice, resolveProjectLicense } from '../../src/core/project-license';
import { parseConfig } from '../../src/core/config';
import { scanEngine } from '../../src/core/scan-engine';

describe('project license resolver', () => {
  let repo: string;
  const write = (file: string, content: string): void => fs.writeFileSync(path.join(repo, file), content);

  beforeEach(() => {repo = fs.mkdtempSync(path.join(os.tmpdir(), 'project-license-'));});
  afterEach(() => fs.rmSync(repo, {recursive: true, force: true}));

  it.each([
    ['package.json', JSON.stringify({license: 'GPL-3.0'}), 'GPL-3.0', 'open-source'],
    ['package.json', JSON.stringify({license: {type: 'MIT'}}), 'MIT', 'proprietary'],
    ['package.json', JSON.stringify({licenses: [{type: 'MIT'}, {type: 'Apache-2.0'}]}), '(MIT OR Apache-2.0)', 'proprietary'],
    ['pyproject.toml', '[project]\nname = "x"\nlicense = "Apache-2.0"\n', 'Apache-2.0', 'proprietary'],
    ['pyproject.toml', '[project]\nname = "x"\nlicense = {text = "BSD-3-Clause"}\n', 'BSD-3-Clause', 'proprietary'],
    ['pyproject.toml', '[tool.poetry]\nname = "x"\nlicense = "MIT"\n', 'MIT', 'proprietary'],
    ['Cargo.toml', '[package]\nname = "x"\nlicense = "MIT OR Apache-2.0"\n', 'MIT OR Apache-2.0', 'proprietary'],
    ['composer.json', JSON.stringify({license: 'GPL-2.0-only'}), 'GPL-2.0-only', 'open-source'],
    ['composer.json', JSON.stringify({license: ['MIT', 'GPL-2.0-only']}), '(MIT OR GPL-2.0-only)', 'open-source'],
    ['package.json', JSON.stringify({license: 'LGPL-2.1-only'}), 'LGPL-2.1-only', 'proprietary'],
  ])('reads %s', (file, content, expected, projectType) => {
    write(file, content);
    expect(resolveProjectLicense(repo)).toEqual({license: expected, projectType, source: file, assumed: false});
  });

  it('treats UNLICENSED and "SEE LICENSE IN" as proprietary but declared', () => {
    for (const license of ['UNLICENSED', 'SEE LICENSE IN LICENSE.txt']) {
      write('package.json', JSON.stringify({license}));
      expect(resolveProjectLicense(repo)).toMatchObject({license, projectType: 'proprietary', assumed: false});
    }
  });

  it('lets the configured license override the manifest', () => {
    write('package.json', JSON.stringify({license: 'MIT'}));
    expect(resolveProjectLicense(repo, ' AGPL-3.0 ')).toEqual({license: 'AGPL-3.0', projectType: 'open-source', source: 'config', assumed: false});
    expect(parseConfig({provider: 'none', projectLicense: 'MIT'}).projectLicense).toBe('MIT');
    expect(() => parseConfig({provider: 'none', projectLicense: 3})).toThrow();
  });

  it('falls back to proprietary and reports the assumption', () => {
    write('package.json', '{not json');
    const resolved = resolveProjectLicense(repo);
    expect(resolved).toEqual({license: 'proprietary', projectType: 'proprietary', source: 'assumed', assumed: true});
    expect(projectLicenseNotice(resolved)).toMatch(/assuming proprietary/);
    expect(projectLicenseNotice(resolveProjectLicense(repo, 'MIT'))).toBeUndefined();
  });

  it('judges a GPL-3.0 dependency by the declared project license, and reports the assumption in scanner metadata', async () => {
    write('package.json', JSON.stringify({name: 'app', version: '1.0.0', license: 'GPL-3.0', dependencies: {dep: '1.0.0'}}));
    write('package-lock.json', JSON.stringify({
      name: 'app', version: '1.0.0', lockfileVersion: 3,
      packages: {'': {name: 'app', version: '1.0.0', dependencies: {dep: '1.0.0'}}, 'node_modules/dep': {version: '1.0.0'}},
    }));
    fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), {recursive: true});
    fs.writeFileSync(path.join(repo, 'node_modules', 'dep', 'package.json'), JSON.stringify({name: 'dep', version: '1.0.0', license: 'GPL-3.0'}));
    const run = (): ReturnType<typeof scanEngine.runSecurityScan> =>
      scanEngine.runSecurityScan({repoPath: repo, offline: true, includeLicenses: true, includeGitHistory: false, includeVulnerabilities: false});
    const licenseFindings = (result: Awaited<ReturnType<typeof run>>) =>
      result.findings.filter(finding => finding.category.startsWith('License'));

    const declared = await run();
    expect(licenseFindings(declared)).toEqual([]);
    expect(declared.scannerResults.find(s => s.scanner === 'licenses')?.metadata)
      .toMatchObject({projectLicense: {license: 'GPL-3.0', source: 'package.json', assumed: false}});

    write('package.json', JSON.stringify({name: 'app', version: '1.0.0', license: 'MIT', dependencies: {dep: '1.0.0'}}));
    expect(licenseFindings(await run()).map(f => f.severity)).toEqual(['critical']);

    write('package.json', JSON.stringify({name: 'app', version: '1.0.0', dependencies: {dep: '1.0.0'}}));
    const assumed = await run();
    expect(licenseFindings(assumed).map(f => f.severity)).toEqual(['critical']);
    expect(assumed.scannerResults.find(s => s.scanner === 'licenses')?.metadata)
      .toMatchObject({projectLicense: {license: 'proprietary', assumed: true}});
  });
});
