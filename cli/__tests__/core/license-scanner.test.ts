import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  filterLicenseEnrichment,
  LicenseFinding,
  LicenseScanner,
  parseNpmLicenseKey,
} from '../../src/core/license-scanner';
import { DependencyCoordinate, PackageInventory } from '../../src/core/package-inventory';
import {
  ScanEngine,
  ScanEngineOptions,
  ScannerTask,
  ScannerTaskOutput,
} from '../../src/core/scan-engine';

function coordinate(overrides: Partial<DependencyCoordinate>): DependencyCoordinate {
  return {
    ecosystem: 'npm',
    osvEcosystem: 'npm',
    name: 'fixture',
    exactVersion: '1.0.0',
    scope: 'unknown',
    direct: false,
    manifestPath: 'package.json',
    lockfilePath: 'package-lock.json',
    dependencyPaths: ['node_modules/fixture'],
    ...overrides,
  };
}

function inventory(repository: string, coordinates: DependencyCoordinate[]): PackageInventory {
  return {
    repository,
    coordinates,
    manifests: ['package-lock.json', 'package.json'],
    errors: [],
    digest: 'fixture-digest',
  };
}

function finding(overrides: Partial<LicenseFinding>): LicenseFinding {
  return {
    package: 'fixture',
    version: '1.0.0',
    license: 'MIT',
    category: 'permissive',
    risk: 'info',
    description: 'fixture',
    source: 'npm',
    ...overrides,
  };
}

describe('LicenseScanner inventory and SBOM contracts', () => {
  let repository: string;

  beforeEach(() => {
    repository = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-license-'));
  });

  afterEach(() => {
    fs.rmSync(repository, { recursive: true, force: true });
  });

  it('surfaces package inventory errors in the license report', async () => {
    const packageInventory = inventory(repository, []);
    packageInventory.errors.push({
      file: 'requirements.txt',
      code: 'UNRESOLVED_VERSION',
      message: 'dependency is not pinned',
    });

    const report = await new LicenseScanner().scan(repository, 'proprietary', {
      offline: true,
      inventory: packageInventory,
    });

    expect(report.inventoryErrors).toEqual(packageInventory.errors);
  });

  it('promotes merged duplicate coordinates to runtime and direct', async () => {
    const report = await new LicenseScanner().scan(repository, 'proprietary', {
      offline: true,
      inventory: inventory(repository, [
        coordinate({ scope: 'development', direct: false }),
        coordinate({ scope: 'runtime', direct: true }),
      ]),
    });

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ scope: 'runtime', direct: true });
  });

  it('preserves scoped npm package names from license-checker keys', () => {
    expect(parseNpmLicenseKey('@scope/pkg@1.2.3')).toEqual({name: '@scope/pkg', version: '1.2.3'});
    expect(parseNpmLicenseKey('plain@2.0.0')).toEqual({name: 'plain', version: '2.0.0'});
  });

  it('restricts executable license enrichment to exact inventory coordinates', () => {
    const packageInventory = inventory(repository, [
      coordinate({ecosystem: 'pip', osvEcosystem: 'PyPI', name: 'requests', exactVersion: '2.32.0'}),
      coordinate({ecosystem: 'pip', osvEcosystem: 'PyPI', name: 'pyyaml', exactVersion: '6.0.2'}),
      coordinate({ecosystem: 'cargo', osvEcosystem: 'crates.io', name: 'third-party', exactVersion: '1.0.0'}),
    ]);
    const enriched = filterLicenseEnrichment([
      finding({source: 'pip', package: 'requests', version: '2.32.0'}),
      finding({source: 'pip', package: 'PyYAML', version: '6.0.2'}),
      finding({source: 'pip', package: 'unrelated-global-package', version: '9.9.9'}),
      finding({source: 'cargo', package: 'workspace-member', version: '0.1.0'}),
      finding({source: 'cargo', package: 'third-party', version: '1.0.0'}),
    ], packageInventory);

    expect(enriched).toEqual([
      expect.objectContaining({source: 'pip', package: 'requests', version: '2.32.0'}),
      expect.objectContaining({source: 'pip', package: 'pyyaml', version: '6.0.2'}),
      expect.objectContaining({source: 'cargo', package: 'third-party', version: '1.0.0'}),
    ]);
  });

  it('bounds compatibility analysis by distinct license combinations', () => {
    const scanner = new LicenseScanner();
    const findings = Array.from({length: 200}, (_, index) => finding({
      package: `package-${index}`,
      license: index < 100 ? 'GPL-2.0' : 'Apache-2.0',
      category: index < 100 ? 'strong-copyleft' : 'permissive',
    }));
    const issues = (scanner as unknown as {
      checkCompatibility(values: LicenseFinding[], projectType: string): Array<{
        license1: string;
        license2: string;
      }>;
    }).checkCompatibility(findings, 'proprietary');

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      license1: 'GPL-2.0',
      license2: 'Apache-2.0',
    });
  });

  it.each([
    ['GPL-3.0', 'GPL-2.0-only', true],
    ['GPL-3.0-only', 'GPL-2.0', true],
    ['GPL-2.0-only', 'GPL-3.0-or-later', true],
    ['GPL-2.0-only', 'GPL-3.0-only', true],
    ['GPL-3.0-only', 'GPL-2.0-or-later', false],
    ['GPL-3.0-or-later', 'GPL-2.0-only', true],
    ['GPL-3.0', 'GPL-3.0-or-later', false],
    ['GPL-2.0-or-later', 'GPL-3.0-only', false],
    ['AGPL-3.0', 'GPL-3.0', false],
    ['AGPL-3.0', 'GPL-2.0-only', true],
    ['GPL-3.0', 'AGPL-3.0-only', false],
    ['GPL-3.0', 'MIT', false],
    ['GPL-3.0', 'LGPL-2.1', false],
    ['MIT', 'GPL-2.0-only', false],
    ['(GPL-3.0-only)', 'GPL-2.0-only', true],
    ['GPL-2.0-only', 'Apache-2.0', true],
    ['GPL-2.0-or-later', 'Apache-2.0', false],
    ['GPL-3.0', 'Apache-2.0', false],
    ['AGPL-3.0', 'Apache-2.0', false],
    ['(GPL-1.0-only OR GPL-2.0-only)', 'GPL-3.0-only', true],
    ['(GPL-1.0-only OR GPL-3.0-only)', 'GPL-3.0-only', false],
    ['(GPL-1.0-only OR GPL-2.0-only)', 'Apache-2.0', true],
    ['(GPL-2.0-only OR GPL-3.0-only)', 'Apache-2.0', false],
    ['(GPL-3.0-only OR MIT)', 'GPL-2.0-only', false],
  ])('checks the %s project against a %s dependency by version (conflict: %s)', (project, dependency, conflict) => {
    const issues = (new LicenseScanner() as unknown as {
      checkProjectCompatibility(values: LicenseFinding[], license?: string): Array<{package2: string; conflict: string}>;
    }).checkProjectCompatibility([
      finding({package: 'a', license: dependency}), finding({package: 'b', license: dependency}),
    ], project);
    expect(issues).toHaveLength(conflict ? 1 : 0);
    if (conflict) {expect(issues[0]).toMatchObject({package2: 'a (+1 more)', conflict: expect.stringMatching(/a:.*and 1 more/)});}
  });

  it('reports a GPL-2.0-only dependency in a GPL-3.0 project from a full scan', async () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({name: 'app', version: '1.0.0', dependencies: {dep: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'app', version: '1.0.0', lockfileVersion: 3,
      packages: {'': {name: 'app', version: '1.0.0', dependencies: {dep: '1.0.0'}}, 'node_modules/dep': {version: '1.0.0'}},
    }));
    fs.mkdirSync(path.join(repository, 'node_modules', 'dep'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'node_modules', 'dep', 'package.json'), JSON.stringify({name: 'dep', version: '1.0.0', license: 'GPL-2.0-only'}));
    const report = await new LicenseScanner().scan(repository, 'open-source', {offline: true, projectLicense: 'GPL-3.0'});
    expect(report.compatibilityIssues).toEqual([expect.objectContaining({package2: 'dep', severity: 'critical'})]);
    expect((await new LicenseScanner().scan(repository, 'open-source', {offline: true, projectLicense: 'GPL-2.0-or-later'})).compatibilityIssues).toEqual([]);
  });

  it('reports an offline-unresolvable license as medium and keeps a declared UNLICENSED high', async () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({name: 'app', version: '1.0.0', dependencies: {dep: '1.0.0', locked: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'app', version: '1.0.0', lockfileVersion: 3,
      packages: {
        '': {name: 'app', version: '1.0.0', dependencies: {dep: '1.0.0', locked: '1.0.0'}},
        'node_modules/dep': {version: '1.0.0'}, 'node_modules/locked': {version: '1.0.0'},
      },
    }));
    fs.mkdirSync(path.join(repository, 'node_modules', 'locked'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'node_modules', 'locked', 'package.json'), JSON.stringify({name: 'locked', version: '1.0.0', license: 'UNLICENSED'}));
    const report = await new LicenseScanner().scan(repository, 'proprietary', {offline: true});
    const byName = Object.fromEntries(report.findings.map(f => [f.package, f]));
    expect(byName.dep).toMatchObject({license: 'Unknown', risk: 'medium', description: expect.stringContaining('could not be resolved offline')});
    expect(byName.locked.risk).toBe('high');
  });

  it('uses only exact installed npm metadata and resolves nested lockfile-v1 packages', async () => {
    fs.mkdirSync(path.join(repository, 'node_modules', 'child'), { recursive: true });
    fs.mkdirSync(path.join(repository, 'node_modules', 'parent', 'node_modules', 'child'), { recursive: true });
    fs.writeFileSync(path.join(repository, 'node_modules', 'child', 'package.json'), JSON.stringify({
      name: 'child', version: '2.0.0', license: 'GPL-3.0',
    }));
    fs.writeFileSync(path.join(repository, 'node_modules', 'parent', 'node_modules', 'child', 'package.json'), JSON.stringify({
      name: 'child', version: '2.0.0', license: 'Apache-2.0',
    }));

    const report = await new LicenseScanner().scan(repository, 'proprietary', {
      offline: true,
      inventory: inventory(repository, [
        coordinate({
          name: 'child', exactVersion: '2.0.0',
          dependencyPaths: ['parent@1.0.0 > child@2.0.0'],
        }),
        coordinate({ name: 'child', exactVersion: '1.0.0', dependencyPaths: ['node_modules/child'] }),
      ]),
    });

    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ package: 'child', version: '2.0.0', license: 'Apache-2.0' }),
      expect.objectContaining({ package: 'child', version: '1.0.0', license: 'Unknown' }),
    ]));
  });

  it('does not rate an unresolved license as high when offline without node_modules (false positive)', async () => {
    const report = await new LicenseScanner().scan(repository, 'proprietary', {
      offline: true,
      inventory: inventory(repository, [coordinate({ name: 'missing', dependencyPaths: ['node_modules/missing'] })]),
    });

    expect(report.findings).toEqual([
      expect.objectContaining({ package: 'missing', license: 'Unknown', risk: 'medium' }),
    ]);
  });

  it('keeps Unknown at high risk when not offline (true positive)', async () => {
    const report = await new LicenseScanner().scan(repository, 'proprietary', {
      inventory: inventory(repository, [coordinate({ name: 'missing', dependencyPaths: ['node_modules/missing'] })]),
    });

    expect(report.findings).toEqual([
      expect.objectContaining({ package: 'missing', license: 'Unknown', risk: 'high' }),
    ]);
  });

  it('keeps an explicit UNLICENSED declaration at high risk (true positive)', async () => {
    fs.mkdirSync(path.join(repository, 'node_modules', 'closed'), { recursive: true });
    fs.writeFileSync(path.join(repository, 'node_modules', 'closed', 'package.json'), JSON.stringify({
      name: 'closed', version: '1.0.0', license: 'UNLICENSED',
    }));
    const report = await new LicenseScanner().scan(repository, 'proprietary', {
      offline: true,
      inventory: inventory(repository, [coordinate({ name: 'closed', dependencyPaths: ['node_modules/closed'] })]),
    });

    expect(report.findings).toEqual([
      expect.objectContaining({ package: 'closed', license: 'UNLICENSED', risk: 'high' }),
    ]);
  });

  it('rates LGPL as weak copyleft rather than critical for proprietary projects', async () => {
    fs.mkdirSync(path.join(repository, 'node_modules', 'fixture'), { recursive: true });
    fs.writeFileSync(path.join(repository, 'node_modules', 'fixture', 'package.json'), JSON.stringify({
      name: 'fixture', version: '1.0.0', license: 'LGPL-2.1',
    }));

    const report = await new LicenseScanner().scan(repository, 'proprietary', {
      offline: true,
      inventory: inventory(repository, [coordinate({direct: true, scope: 'runtime'})]),
    });

    expect(report.findings[0]).toMatchObject({
      license: 'LGPL-2.1-only',
      category: 'weak-copyleft',
      risk: 'medium',
    });
  });

  it.each([
    ['GPL-1.0-only', 'unknown'],
    ['MIT AND GPL-3.0-only', 'permissive'],
  ])('retains critical risk for strong copyleft expression %s', (license, category) => {
    const scanner = new LicenseScanner() as unknown as {
      calculateRisk(value: string, classification: string, projectType: string): string;
    };

    expect(scanner.calculateRisk(license, category, 'proprietary')).toBe('critical');
  });

  it('resolves installed npm metadata relative to an independent project lockfile', async () => {
    fs.mkdirSync(path.join(repository, 'node_modules', 'fixture'), { recursive: true });
    fs.mkdirSync(path.join(repository, 'packages', 'app', 'node_modules', 'fixture'), { recursive: true });
    fs.writeFileSync(path.join(repository, 'node_modules', 'fixture', 'package.json'), JSON.stringify({
      name: 'fixture', version: '1.0.0', license: 'GPL-3.0',
    }));
    fs.writeFileSync(path.join(repository, 'packages', 'app', 'node_modules', 'fixture', 'package.json'), JSON.stringify({
      name: 'fixture', version: '1.0.0', license: 'Apache-2.0',
    }));

    const report = await new LicenseScanner().scan(repository, 'proprietary', {
      offline: true,
      inventory: inventory(repository, [coordinate({
        lockfilePath: 'packages/app/package-lock.json',
        manifestPath: 'packages/app/package.json',
        dependencyPaths: ['node_modules/fixture'],
      })]),
    });

    expect(report.findings[0]).toMatchObject({ license: 'Apache-2.0' });
  });

  it('emits known npm parent-child edges without promoting transitives to root dependencies', async () => {
    const scanner = new LicenseScanner();
    const report = await scanner.scan(repository, 'proprietary', {
      offline: true,
      inventory: inventory(repository, [
        coordinate({
          name: 'parent',
          direct: true,
          scope: 'runtime',
          dependencyPaths: ['node_modules/parent'],
        }),
        coordinate({
          name: 'child',
          exactVersion: '2.0.0',
          dependencyPaths: ['node_modules/parent/node_modules/child'],
        }),
      ]),
    });

    const document = scanner.generateSBOM(report.findings, 'cyclonedx', 'fixture');
    const rootRef = document.metadata.component['bom-ref'];
    const parentRef = document.components.find(component => component.name === 'parent')!['bom-ref'];
    const childRef = document.components.find(component => component.name === 'child')!['bom-ref'];

    expect(document.dependencies).toEqual(expect.arrayContaining([
      { ref: rootRef, dependsOn: [parentRef] },
      { ref: parentRef, dependsOn: [childRef] },
    ]));
    expect(document.dependencies.find(entry => entry.ref === rootRef)?.dependsOn).not.toContain(childRef);
  });

  it('uses versioned graph paths to disambiguate duplicate npm parent versions', () => {
    const scanner = new LicenseScanner();
    const findings = [
      finding({package: 'parent', version: '1.0.0', direct: true, scope: 'runtime', dependencyPaths: ['parent@1.0.0']}),
      finding({package: 'parent', version: '2.0.0', direct: true, scope: 'development', dependencyPaths: ['parent@2.0.0']}),
      finding({package: 'child', version: '3.0.0', dependencyPaths: ['parent@1.0.0 > child@3.0.0']}),
    ];

    const document = scanner.generateSBOM(findings, 'cyclonedx', 'fixture');
    const runtimeParent = document.components.find(component => component.name === 'parent' && component.version === '1.0.0')!['bom-ref'];
    const developmentParent = document.components.find(component => component.name === 'parent' && component.version === '2.0.0')!['bom-ref'];
    const child = document.components.find(component => component.name === 'child')!['bom-ref'];

    expect(document.dependencies).toEqual(expect.arrayContaining([
      {ref: runtimeParent, dependsOn: [child]},
    ]));
    expect(document.dependencies.find(entry => entry.ref === developmentParent)?.dependsOn || []).not.toContain(child);
  });

  it('emits Cargo parent-child edges from versioned inventory graph paths', () => {
    const scanner = new LicenseScanner();
    const findings = [
      finding({source: 'cargo', package: 'parent', version: '1.0.0', direct: true, scope: 'runtime', dependencyPaths: ['parent@1.0.0']}),
      finding({source: 'cargo', package: 'child', version: '2.0.0', direct: false, scope: 'runtime', dependencyPaths: ['parent@1.0.0 > child@2.0.0']}),
    ];

    const document = scanner.generateSBOM(findings, 'cyclonedx', 'fixture');
    const root = document.metadata.component['bom-ref'];
    const parent = document.components.find(component => component.name === 'parent')!['bom-ref'];
    const child = document.components.find(component => component.name === 'child')!['bom-ref'];

    expect(document.dependencies).toEqual(expect.arrayContaining([
      {ref: root, dependsOn: [parent]},
      {ref: parent, dependsOn: [child]},
    ]));
  });

  it('emits RubyGems parent-child edges from versioned inventory graph paths', () => {
    const scanner = new LicenseScanner();
    const findings = [
      finding({source: 'rubygems', package: 'rack', version: '3.1.0', direct: true, scope: 'runtime', dependencyPaths: ['rack@3.1.0']}),
      finding({source: 'rubygems', package: 'rack-session', version: '2.1.0', direct: false, scope: 'runtime', dependencyPaths: ['rack@3.1.0 > rack-session@2.1.0']}),
    ];

    const document = scanner.generateSBOM(findings, 'cyclonedx', 'fixture');
    const root = document.metadata.component['bom-ref'];
    const parent = document.components.find(component => component.name === 'rack')!['bom-ref'];
    const child = document.components.find(component => component.name === 'rack-session')!['bom-ref'];

    expect(document.dependencies).toEqual(expect.arrayContaining([
      {ref: root, dependsOn: [parent]},
      {ref: parent, dependsOn: [child]},
    ]));
  });

  it('retains RubyGems graph edges for non-semver version forms', () => {
    const scanner = new LicenseScanner();
    const findings = [
      finding({source: 'rubygems', package: 'parent', version: '1.0.0.1', direct: true, scope: 'runtime', dependencyPaths: ['parent@1.0.0.1']}),
      finding({source: 'rubygems', package: 'child', version: '2.0.0.pre', direct: false, scope: 'runtime', dependencyPaths: ['parent@1.0.0.1 > child@2.0.0.pre']}),
    ];

    const document = scanner.generateSBOM(findings, 'cyclonedx', 'fixture');
    const parent = document.components.find(component => component.name === 'parent')!['bom-ref'];
    const child = document.components.find(component => component.name === 'child')!['bom-ref'];

    expect(document.dependencies).toEqual(expect.arrayContaining([
      {ref: parent, dependsOn: [child]},
    ]));
  });

  it('emits SPDX project, direct, and transitive dependency relationships', () => {
    const document = new LicenseScanner().generateSBOM([
      finding({source: 'npm', package: 'parent', version: '1.0.0', direct: true, dependencyPaths: ['parent@1.0.0']}),
      finding({source: 'npm', package: 'child', version: '2.0.0', direct: false, dependencyPaths: ['parent@1.0.0 > child@2.0.0']}),
    ], 'spdx', 'fixture');
    const root = document.packages.find(value => value.name === 'fixture')!;
    const parent = document.packages.find(value => value.name === 'parent')!;
    const child = document.packages.find(value => value.name === 'child')!;

    expect(document.relationships).toEqual(expect.arrayContaining([
      {spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: root.SPDXID},
      {spdxElementId: root.SPDXID, relationshipType: 'DEPENDS_ON', relatedSpdxElement: parent.SPDXID},
      {spdxElementId: parent.SPDXID, relationshipType: 'DEPENDS_ON', relatedSpdxElement: child.SPDXID},
    ]));
  });

  it('omits development packages from SPDX root edges while retaining packages and transitive edges', () => {
    const document = new LicenseScanner().generateSBOM([
      finding({source: 'npm', package: 'runtime-parent', version: '1.0.0', direct: true, scope: 'runtime', dependencyPaths: ['runtime-parent@1.0.0']}),
      finding({source: 'npm', package: 'optional-parent', version: '1.0.0', direct: true, scope: 'optional', dependencyPaths: ['optional-parent@1.0.0']}),
      finding({source: 'npm', package: 'development-parent', version: '1.0.0', direct: true, scope: 'development', dependencyPaths: ['development-parent@1.0.0']}),
      finding({source: 'npm', package: 'development-child', version: '2.0.0', direct: false, dependencyPaths: ['development-parent@1.0.0 > development-child@2.0.0']}),
    ], 'spdx', 'fixture');
    const root = document.packages.find(value => value.name === 'fixture')!;
    const runtimeParent = document.packages.find(value => value.name === 'runtime-parent')!;
    const optionalParent = document.packages.find(value => value.name === 'optional-parent')!;
    const developmentParent = document.packages.find(value => value.name === 'development-parent')!;
    const developmentChild = document.packages.find(value => value.name === 'development-child')!;

    expect(document.packages.map(value => value.name)).toEqual(expect.arrayContaining([
      'development-parent',
      'development-child',
    ]));
    expect(document.relationships).toEqual(expect.arrayContaining([
      {spdxElementId: root.SPDXID, relationshipType: 'DEPENDS_ON', relatedSpdxElement: runtimeParent.SPDXID},
      {spdxElementId: root.SPDXID, relationshipType: 'DEPENDS_ON', relatedSpdxElement: optionalParent.SPDXID},
      {spdxElementId: developmentParent.SPDXID, relationshipType: 'DEPENDS_ON', relatedSpdxElement: developmentChild.SPDXID},
    ]));
    expect(document.relationships).not.toContainEqual({
      spdxElementId: root.SPDXID,
      relationshipType: 'DEPENDS_ON',
      relatedSpdxElement: developmentParent.SPDXID,
    });
  });

  it('emits every retained parent edge when dependency display paths are capped', () => {
    const parents = Array.from({length: 65}, (_, index) => `parent-${index.toString().padStart(2, '0')}@1.0.0`);
    const findings = [
      ...parents.map(parent => finding({
        package: parent.slice(0, parent.lastIndexOf('@')),
        version: '1.0.0',
        direct: true,
        dependencyPaths: [parent],
      })),
      finding({
        package: 'shared',
        version: '2.0.0',
        direct: false,
        dependencyPaths: parents.slice(0, 64).map(parent => `${parent} > shared@2.0.0`),
        dependencyParents: parents,
      }),
    ];

    const cycloneDx = new LicenseScanner().generateSBOM(findings, 'cyclonedx', 'fixture');
    const spdx = new LicenseScanner().generateSBOM(findings, 'spdx', 'fixture');
    const sharedRef = cycloneDx.components.find(component => component.name === 'shared')!['bom-ref'];
    const cycloneDxParentEdges = cycloneDx.dependencies.filter(dependency => dependency.dependsOn.includes(sharedRef));
    const sharedPackage = spdx.packages.find(value => value.name === 'shared')!;
    const spdxParentEdges = spdx.relationships.filter(relationship =>
      relationship.relationshipType === 'DEPENDS_ON' && relationship.relatedSpdxElement === sharedPackage.SPDXID
    );

    expect(cycloneDxParentEdges).toHaveLength(65);
    expect(spdxParentEdges).toHaveLength(65);
  });

  it('emits Maven package URLs with namespace and artifact segments', () => {
    const scanner = new LicenseScanner();
    const document = scanner.generateSBOM([
      finding({ source: 'maven', package: 'org.example:fixture-lib' }),
    ], 'cyclonedx', 'fixture');

    expect(document.components[0].purl).toBe('pkg:maven/org.example/fixture-lib@1.0.0');
    expect(document.components[0]['bom-ref']).toBe(document.components[0].purl);
  });

  it('uses registered PURL types for pip and Go components', () => {
    const findings = [
      finding({ source: 'pip', package: 'requests' }),
      finding({ source: 'go', package: 'example.com/module' }),
    ];
    const document = new LicenseScanner().generateSBOM(findings, 'cyclonedx', 'fixture');
    const spdx = new LicenseScanner().generateSBOM(findings, 'spdx', 'fixture');

    expect(document.components.map(component => component.purl)).toEqual([
      'pkg:golang/example.com/module@1.0.0',
      'pkg:pypi/requests@1.0.0',
    ]);
    expect(spdx.packages.filter(pkg => pkg.name !== 'fixture').map(pkg => pkg.externalRefs[0].referenceLocator)).toEqual([
      'pkg:golang/example.com/module@1.0.0',
      'pkg:pypi/requests@1.0.0',
    ]);
  });

  it('represents compound SPDX expressions as CycloneDX expressions', () => {
    const document = new LicenseScanner().generateSBOM([
      finding({ package: 'compound', license: '(MIT OR Apache-2.0)' }),
      finding({ package: 'custom', license: 'Custom License' }),
      finding({ package: 'simple', license: 'MIT' }),
    ], 'cyclonedx', 'fixture');

    const compound = document.components.find(component => component.name === 'compound')!;
    const custom = document.components.find(component => component.name === 'custom')!;
    const simple = document.components.find(component => component.name === 'simple')!;
    expect(compound.licenses).toEqual([{ expression: '(MIT OR Apache-2.0)' }]);
    expect(custom.licenses).toEqual([{ license: { name: 'Custom License' } }]);
    expect(simple.licenses).toEqual([{ license: { id: 'MIT' } }]);
  });

  it('uses a named CycloneDX license for non-SPDX simple identifiers', () => {
    const document = new LicenseScanner().generateSBOM([
      finding({ package: 'npm-pseudo-license', license: 'UNLICENSED' }),
      finding({ package: 'invalid-expression', license: 'UNLICENSED OR MIT' }),
      finding({ package: 'invalid-exception', license: 'MIT WITH Apache-2.0' }),
    ], 'cyclonedx', 'fixture');

    expect(document.components.find(component => component.name === 'npm-pseudo-license')?.licenses)
      .toEqual([{ license: { name: 'UNLICENSED' } }]);
    expect(document.components.find(component => component.name === 'invalid-expression')?.licenses)
      .toEqual([{ license: { name: 'UNLICENSED OR MIT' } }]);
    expect(document.components.find(component => component.name === 'invalid-exception')?.licenses)
      .toEqual([{ license: { name: 'MIT WITH Apache-2.0' } }]);
  });

  it('generates a unique SPDX document namespace for each document', () => {
    const scanner = new LicenseScanner();
    const findings = [finding({ package: 'namespace-fixture' })];

    const first = scanner.generateSBOM(findings, 'spdx', 'fixture');
    const second = scanner.generateSBOM(findings, 'spdx', 'fixture');

    expect(first.documentNamespace).not.toBe(second.documentNamespace);
  });

  it('generates a unique CycloneDX serial number for each BOM document', () => {
    const scanner = new LicenseScanner();
    const findings = [finding({ package: 'serial-fixture' })];

    const first = scanner.generateSBOM(findings, 'cyclonedx', 'fixture');
    const second = scanner.generateSBOM(findings, 'cyclonedx', 'fixture');

    expect(first.serialNumber).not.toBe(second.serialNumber);
  });

  it.each([
    '(MIT OR Apache-2.0)',
    'GPL-2.0-only WITH Classpath-exception-2.0',
  ])('preserves valid SPDX expression %s', expression => {
    const document = new LicenseScanner().generateSBOM([
      finding({ license: expression }),
    ], 'spdx', 'fixture');

    expect(document.packages[0].licenseDeclared).toBe(expression);
    expect(document.packages[0].licenseConcluded).toBe(expression);
  });

  it.each([
    'MIT OR',
    '(MIT OR Apache-2.0',
    'MIT WITH',
    'MIT / Apache-2.0',
    'UNLICENSED OR MIT',
    'MIT WITH Apache-2.0',
  ])('rejects malformed SPDX expression %s', expression => {
    const document = new LicenseScanner().generateSBOM([
      finding({ license: expression }),
    ], 'spdx', 'fixture');

    expect(document.packages[0].licenseDeclared).toBe('NOASSERTION');
    expect(document.packages[0].licenseConcluded).toBe('NOASSERTION');
  });

  it('marks license scanner coverage incomplete when package inventory has errors', async () => {
    const scanner = new LicenseScanner();
    const packageInventory = inventory(repository, []);
    packageInventory.errors.push({
      file: 'requirements.txt',
      code: 'UNRESOLVED_VERSION',
      message: 'dependency is not pinned: pkg @ https://ci:placeholder-pass@example.test/pkg.whl https://placeholder-token@example.test/x',
    });
    const report = await scanner.scan(repository, 'proprietary', {
      offline: true,
      inventory: packageInventory,
    });
    type BuiltInTaskFactory = {
      createBuiltInTasks(
        options: ScanEngineOptions,
        repoPath: string,
        files: Array<{path: string}>,
        offline: boolean
      ): ScannerTask[];
    };
    const tasks = (new ScanEngine() as unknown as BuiltInTaskFactory).createBuiltInTasks(
      {
        includeLicenses: true,
        includeVulnerabilities: false,
        licenseReport: report,
      },
      repository,
      [],
      true
    );

    const output = await tasks.find(task => task.scanner === 'licenses')!.run() as ScannerTaskOutput;

    expect(output.error).toMatchObject({ code: 'LICENSE_INVENTORY_PARTIAL' });
    // The reason is reported, not just the error code (a lockless manifest is not an "unsupported format").
    expect(output.error?.message).toContain('dependency is not pinned');
    // URL credentials in the inventory message are redacted like thrown scanner errors.
    expect(output.error?.message).not.toContain('placeholder-pass');
    expect(output.error?.message).not.toContain('placeholder-token');
  });
});
