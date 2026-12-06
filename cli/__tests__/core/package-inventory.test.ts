import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { collectPackageInventory, filterPackageInventory } from '../../src/core/package-inventory';

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  return {...actual, readSync: jest.fn(actual.readSync)};
});

describe('collectPackageInventory', () => {
  let repository: string;

  beforeEach(() => {
    repository = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-inventory-'));
  });

  afterEach(() => fs.rmSync(repository, {recursive: true, force: true}));

  it('drops URL credentials from requirement excerpts even when the line is cut short', () => {
    const token = 'placeholdertoken'.repeat(10);
    fs.writeFileSync(path.join(repository, 'requirements.txt'), [
      `--extra-index-url https://${token}@example.test/simple`,
      `example-pkg @ https://ci:${token}@example.test/pkg.whl`,
    ].join('\n') + '\n');

    const messages = collectPackageInventory(repository).errors.map(error => error.message).join('\n');

    expect(messages).toContain('example.test');
    expect(messages).not.toContain('placeholdertoken');
  });

  it('follows relative Python requirement includes', () => {
    fs.writeFileSync(path.join(repository, 'requirements.txt'), '-r requirements/base.txt\n');
    fs.mkdirSync(path.join(repository, 'requirements'));
    fs.writeFileSync(path.join(repository, 'requirements/base.txt'), 'requests==2.31.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({ecosystem: 'pip', name: 'requests', exactVersion: '2.31.0'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/transitive|direct-only/i)}),
    ]);
  });

  it('discovers conventional non-default Python requirement files', () => {
    fs.writeFileSync(path.join(repository, 'requirements-prod.txt'), 'requests==2.32.0\n');
    fs.mkdirSync(path.join(repository, 'requirements'));
    fs.writeFileSync(path.join(repository, 'requirements/base.txt'), 'flask==3.1.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({ecosystem: 'pip', name: 'requests', exactVersion: '2.32.0'}),
      expect.objectContaining({ecosystem: 'pip', name: 'flask', exactVersion: '3.1.0'}),
    ]));
    expect(inventory.manifests).toEqual(expect.arrayContaining([
      'requirements-prod.txt',
      'requirements/base.txt',
    ]));
  });

  it('does not treat standalone constraint files as installed requirements', () => {
    fs.mkdirSync(path.join(repository, 'requirements'));
    fs.writeFileSync(path.join(repository, 'requirements/base.txt'), 'flask==3.1.0\n');
    fs.writeFileSync(path.join(repository, 'requirements/constraints.txt'), 'urllib3==2.5.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({ecosystem: 'pip', name: 'flask', exactVersion: '3.1.0'}),
    ]);
    expect(inventory.manifests).not.toContain('requirements/constraints.txt');
  });

  it('fails closed when a requirements root relies on unapplied constraints', () => {
    fs.writeFileSync(path.join(repository, 'requirements.txt'), [
      '-c requirements/constraints.txt',
      'flask==3.1.0',
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'requirements'));
    fs.writeFileSync(path.join(repository, 'requirements/constraints.txt'), 'urllib3==2.5.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({ecosystem: 'pip', name: 'flask', exactVersion: '3.1.0'}),
    ]);
    expect(inventory.coordinates).not.toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'urllib3'}),
    ]));
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/constraint directives are not applied/i),
      }),
    ]));
  });

  it('handles cycles between Python requirement includes once', () => {
    fs.writeFileSync(path.join(repository, 'requirements.txt'), '-r requirements/base.txt\nroot==1.0.0\n');
    fs.mkdirSync(path.join(repository, 'requirements'));
    fs.writeFileSync(path.join(repository, 'requirements/base.txt'), '-r ../requirements.txt\nbase==2.0.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.map(coordinate => coordinate.name)).toEqual(['base', 'root']);
    expect(inventory.errors).toEqual([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/transitive|direct-only/i)}),
    ]);
  });

  (process.platform === 'win32' ? it.skip : it)('rejects Python requirement symlinks that escape the repository', () => {
    fs.writeFileSync(path.join(repository, 'requirements.txt'), '-r requirements/external.txt\n');
    fs.mkdirSync(path.join(repository, 'requirements'));
    fs.symlinkSync('/etc/hosts', path.join(repository, 'requirements/external.txt'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: 'requirements.txt',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/cannot be resolved within the repository/i),
      }),
      expect.objectContaining({message: expect.stringMatching(/direct-only|transitive/i)}),
    ]));
  });

  (process.platform === 'win32' ? it.skip : it)('follows an in-repository symlinked package lock', () => {
    fs.mkdirSync(path.join(repository, 'locks'));
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'fixture', dependencies: {demo: '^1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'locks', 'npm.lock'), JSON.stringify({
      name: 'fixture', lockfileVersion: 3,
      packages: {
        '': {name: 'fixture', dependencies: {demo: '^1.0.0'}},
        'node_modules/demo': {name: 'demo', version: '1.2.3'},
      },
    }));
    fs.symlinkSync('locks/npm.lock', path.join(repository, 'package-lock.json'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.manifests).toContain('package-lock.json');
    expect(inventory.coordinates).toEqual([
      expect.objectContaining({ecosystem: 'npm', name: 'demo', exactVersion: '1.2.3'}),
    ]);
    expect(inventory.errors).toEqual([]);
  });

  (process.platform === 'win32' ? it.skip : it)('reports a package lock symlink that escapes the repository', () => {
    fs.symlinkSync('/etc/hosts', path.join(repository, 'package-lock.json'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'package-lock.json',
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/symlinked inventory file|outside the repository/i),
      }),
    ]);
  });

  it('does not mark nested npm lock entries as direct', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {foo: '^1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'fixture', lockfileVersion: 3,
      packages: {
        '': {dependencies: {foo: '^1.0.0'}},
        'node_modules/foo': {name: 'foo', version: '1.0.0'},
        'node_modules/bar': {name: 'bar', version: '1.0.0'},
        'node_modules/bar/node_modules/foo': {name: 'foo', version: '2.0.0'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'foo', exactVersion: '1.0.0', direct: true}),
      expect.objectContaining({name: 'foo', exactVersion: '2.0.0', direct: false, scope: 'runtime'}),
    ]));
  });

  it('resolves npm aliases by install name while retaining the registry identity', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {foo: 'npm:lodash@^4.17.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'fixture', lockfileVersion: 3,
      packages: {
        '': {dependencies: {foo: 'npm:lodash@^4.17.0'}},
        'node_modules/foo': {name: 'lodash', version: '4.17.21'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({
        name: 'lodash', exactVersion: '4.17.21', direct: true, scope: 'runtime',
        dependencyPaths: ['lodash@4.17.21'],
      }),
    ]);
    expect(inventory.errors).toEqual([]);
  });

  it('reconstructs hoisted npm dependency paths from package-lock dependency edges', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'fixture', lockfileVersion: 3,
      packages: {
        '': {dependencies: {parent: '1.0.0'}},
        'node_modules/parent': {name: 'parent', version: '1.0.0', dependencies: {child: '^2.0.0'}},
        'node_modules/child': {name: 'child', version: '2.1.0'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(coordinate => coordinate.name === 'child')).toMatchObject({
      direct: false,
      scope: 'runtime',
      dependencyPaths: ['parent@1.0.0 > child@2.1.0'],
    });
    expect(inventory.errors).toEqual([]);
  });

  it('traverses resolvable npm peer dependencies with peer scope semantics', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'fixture', lockfileVersion: 3,
      packages: {
        '': {dependencies: {parent: '1.0.0'}},
        'node_modules/parent': {
          name: 'parent', version: '1.0.0',
          peerDependencies: {peer: '^2.0.0', 'optional-peer': '^3.0.0', missing: '^4.0.0'},
          peerDependenciesMeta: {'optional-peer': {optional: true}},
        },
        'node_modules/peer': {name: 'peer', version: '2.1.0'},
        'node_modules/optional-peer': {name: 'optional-peer', version: '3.1.0'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(coordinate => coordinate.name === 'peer')).toMatchObject({
      scope: 'runtime',
      dependencyPaths: ['parent@1.0.0 > peer@2.1.0'],
      dependencyParents: ['parent@1.0.0'],
    });
    expect(inventory.coordinates.find(coordinate => coordinate.name === 'optional-peer')).toMatchObject({
      scope: 'optional',
      dependencyPaths: ['parent@1.0.0 > optional-peer@3.1.0'],
      dependencyParents: ['parent@1.0.0'],
    });
    expect(inventory.errors).toEqual([]);
  });

  it('keeps runtime direct scope while honoring optional dependency overrides', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {'runtime-dev': '1.0.0', 'optional-override': '2.0.0'},
      devDependencies: {'runtime-dev': '1.0.0', 'optional-override': '2.0.0'},
      optionalDependencies: {'optional-override': '2.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'fixture', lockfileVersion: 3,
      packages: {
        '': {
          dependencies: {'runtime-dev': '1.0.0', 'optional-override': '2.0.0'},
          devDependencies: {'runtime-dev': '1.0.0', 'optional-override': '2.0.0'},
          optionalDependencies: {'optional-override': '2.0.0'},
        },
        'node_modules/runtime-dev': {name: 'runtime-dev', version: '1.0.0'},
        'node_modules/optional-override': {name: 'optional-override', version: '2.0.0', optional: true},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(coordinate => coordinate.name === 'runtime-dev')).toMatchObject({
      direct: true, scope: 'runtime',
    });
    expect(inventory.coordinates.find(coordinate => coordinate.name === 'optional-override')).toMatchObject({
      direct: true, scope: 'optional',
    });
    expect(inventory.errors).toEqual([]);
  });

  it.each([
    ['same exact version', '1.0.0', '1.0.0'],
    ['different exact versions', '1.0.0', '2.0.0'],
    ['range overridden by an exact optional version', '^1.0.0', '2.0.0'],
  ])('applies npm optional overrides to lockless declarations (%s)', (_description, runtime, optional) => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {demo: runtime},
      devDependencies: {demo: 'not-a-version'},
      optionalDependencies: {demo: optional},
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'demo', exactVersion: optional, direct: true, scope: 'optional'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/lockless/i)}),
    ]);
  });

  it('validates only the effective npm declaration when a lock covers an overridden manifest entry', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {demo: '^1.0.0'},
      optionalDependencies: {demo: '^2.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {dependencies: {demo: '^1.0.0'}, optionalDependencies: {demo: '^2.0.0'}},
        'node_modules/demo': {name: 'demo', version: '2.1.0', optional: true},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'demo', exactVersion: '2.1.0', direct: true, scope: 'optional'}),
    ]);
    expect(inventory.errors).toEqual([]);
  });

  it.each(['setup.py', 'setup.cfg'])('fails closed for classic Python dependency manifest %s', manifest => {
    fs.writeFileSync(path.join(repository, manifest), manifest === 'setup.cfg'
      ? '[metadata]\nname = fixture\n[options]\ninstall_requires =\n    requests>=2\n'
      : 'from setuptools import setup\nsetup(install_requires=["requests>=2"])\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.manifests).toContain(manifest);
    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: manifest,
        ecosystem: 'pip',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/Python dependency coverage is incomplete/i),
      }),
    ]));
  });

  it('does not treat tooling-only setup.cfg files as dependency manifests', () => {
    fs.writeFileSync(path.join(repository, 'setup.cfg'), '[tool:pytest]\naddopts = -q\n[flake8]\nmax-line-length = 100\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.manifests).toContain('setup.cfg');
    expect(inventory.errors).toEqual([]);
  });

  it.each([
    '[options]\ninstall_requires: requests>=2\n',
    '[options]\nsetup_requires: setuptools\n',
    '[options.extras_require]\ntest: pytest\n',
  ])('recognizes colon-delimited classic Python dependency declarations: %s', content => {
    fs.writeFileSync(path.join(repository, 'setup.cfg'), content);
    expect(collectPackageInventory(repository).errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'setup.cfg', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT'}),
    ]));
  });

  it('keeps recognized Python requirements when a setup.py manifest is also present', () => {
    fs.writeFileSync(path.join(repository, 'setup.py'), 'from setuptools import setup\nsetup()\n');
    fs.writeFileSync(path.join(repository, 'requirements.txt'), 'requests==2.32.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({ecosystem: 'pip', name: 'requests', exactVersion: '2.32.0'}),
    ]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'setup.py', code: 'UNSUPPORTED_FORMAT'}),
    ]));
  });

  (process.platform === 'win32' ? it.skip : it)('reports classic Python manifest symlinks safely', () => {
    fs.mkdirSync(path.join(repository, 'manifests'));
    fs.writeFileSync(path.join(repository, 'manifests', 'setup.cfg'), '[options]\nsetup_requires = setuptools\n');
    fs.symlinkSync('manifests/setup.cfg', path.join(repository, 'setup.cfg'));
    fs.symlinkSync('/etc/hosts', path.join(repository, 'setup.py'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.manifests).toContain('setup.cfg');
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'setup.cfg', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT'}),
      expect.objectContaining({
        file: 'setup.py', code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/symlinked inventory file|outside the repository/i),
      }),
    ]));
  });

  it.each(['package-lock.json', 'pnpm-lock.yaml'])('rejects oversized %s before parsing its contents', lockfile => {
    const file = path.join(repository, lockfile);
    fs.writeFileSync(file, '{');
    fs.truncateSync(file, 32 * 1024 * 1024 + 1);

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: lockfile,
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/32 MiB|32 megabytes|maximum size/i),
      }),
    ]));
    expect(inventory.errors.some(error => /Unexpected end|unexpected end|bad indentation/i.test(error.message))).toBe(false);
  });

  it('reads ordinary inventory files below the bounded reader limit', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {demo: '1.2.3'}}));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'demo', exactVersion: '1.2.3', scope: 'runtime'}),
    ]);
  });

  it('stops reading a growing inventory file at the bounded byte limit', () => {
    fs.writeFileSync(path.join(repository, 'package-lock.json'), '{}');
    const read = fs.readSync as jest.MockedFunction<typeof fs.readSync>;
    const originalRead = (jest.requireActual('fs') as typeof fs).readSync;
    const lockInode = fs.statSync(path.join(repository, 'package-lock.json')).ino;
    let lockBytesRead = 0;
    read.mockImplementation((_fd, view, options) => {
      if (fs.fstatSync(_fd).ino !== lockInode) {
        return originalRead(_fd, view, options);
      }
      const buffer = view as Buffer;
      const offset = options?.offset || 0;
      const length = options?.length || 0;
      buffer.fill(0x20, offset, offset + length);
      lockBytesRead += length;
      return length;
    });

    try {
      const inventory = collectPackageInventory(repository);

      expect(lockBytesRead).toBeLessThanOrEqual(32 * 1024 * 1024 + 1);
      expect(inventory.errors).toEqual(expect.arrayContaining([
        expect.objectContaining({file: 'package-lock.json', message: expect.stringMatching(/32 MiB|maximum size/i)}),
      ]));
    } finally {
      read.mockImplementation(originalRead);
    }
  });

  it('keeps runtime direct scope for duplicate npm workspace declarations', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces: ['packages/app'],
    }));
    fs.mkdirSync(path.join(repository, 'packages/app'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/app/package.json'), JSON.stringify({
      name: 'app',
      dependencies: {shared: '1.0.0'},
      devDependencies: {shared: '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 3,
      packages: {
        '': {name: 'root', workspaces: ['packages/app']},
        'packages/app': {
          name: 'app', version: '1.0.0',
          dependencies: {shared: '1.0.0'},
          devDependencies: {shared: '1.0.0'},
        },
        'node_modules/shared': {name: 'shared', version: '1.0.0'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(coordinate => coordinate.name === 'shared')).toMatchObject({
      direct: true, scope: 'runtime', manifestPath: 'packages/app/package.json',
    });
    expect(inventory.errors).toEqual([]);
  });

  it('rejects non-registry npm lock sources while retaining registry tarballs', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {registry: '1.0.0', tarball: '1.0.0', gitdep: '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'fixture', lockfileVersion: 3,
      packages: {
        '': {dependencies: {registry: '1.0.0', tarball: '1.0.0', gitdep: '1.0.0'}},
        'node_modules/registry': {name: 'registry', version: '1.0.0', resolved: 'https://registry.npmjs.org/registry/-/registry-1.0.0.tgz'},
        'node_modules/tarball': {name: 'tarball', version: '1.0.0', resolved: 'https://downloads.example.test/tarball-1.0.0.tgz'},
        'node_modules/gitdep': {name: 'gitdep', version: '1.0.0', resolved: 'git+https://github.com/example/gitdep.git#abc'},
        'node_modules/filedep': {name: 'filedep', version: '1.0.0', resolved: 'file:../filedep'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.map(coordinate => coordinate.name)).toEqual(['registry']);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'package-lock.json', code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/tarball|non-registry|unsupported source/i)}),
      expect.objectContaining({file: 'package-lock.json', code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/gitdep|non-registry/i)}),
      expect.objectContaining({file: 'package-lock.json', code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/filedep|non-registry/i)}),
    ]));
  });

  it('rejects non-registry sources in npm lockfile v1 dependencies', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {gitdep: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'fixture', lockfileVersion: 1,
      dependencies: {
        gitdep: {version: '1.0.0', resolved: 'git+https://github.com/example/gitdep.git#abc'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/gitdep|non-registry/i)}),
    ]);
  });

  it('retains exact lockless package coordinates but marks transitive coverage incomplete', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {exact: '1.2.3'}, devDependencies: {devexact: '=2.3.4'},
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'exact', exactVersion: '1.2.3', direct: true, scope: 'runtime'}),
      expect.objectContaining({name: 'devexact', exactVersion: '2.3.4', direct: true, scope: 'development'}),
    ]));
    expect(inventory.errors).toEqual([
      expect.objectContaining({file: 'package.json', code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/transitive|lock/i)}),
    ]);
  });

  it('marks npm workspace dependencies direct whether hoisted or workspace-nested', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({name: 'root'}));
    fs.mkdirSync(path.join(repository, 'packages/app'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/app/package.json'), JSON.stringify({
      name: 'app', dependencies: {foo: '^1.0.0', hoisted: '^3.0.0'}, devDependencies: {devtool: '^2.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 3,
      packages: {
        '': {name: 'root', workspaces: ['packages/app']},
        'packages/app': {name: 'app', version: '1.0.0', dependencies: {foo: '^1.0.0', hoisted: '^3.0.0'}, devDependencies: {devtool: '^2.0.0'}},
        'node_modules/foo': {name: 'foo', version: '2.0.0'},
        'node_modules/hoisted': {name: 'hoisted', version: '3.0.0'},
        'packages/app/node_modules/foo': {name: 'foo', version: '1.0.0'},
        'packages/app/node_modules/devtool': {name: 'devtool', version: '2.0.0', dev: true},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'foo', exactVersion: '1.0.0', direct: true, scope: 'runtime', manifestPath: 'packages/app/package.json'}),
      expect.objectContaining({name: 'foo', exactVersion: '2.0.0', direct: false}),
      expect.objectContaining({name: 'hoisted', exactVersion: '3.0.0', direct: true, scope: 'runtime', manifestPath: 'packages/app/package.json'}),
      expect.objectContaining({name: 'devtool', exactVersion: '2.0.0', direct: true, scope: 'development', manifestPath: 'packages/app/package.json'}),
    ]));
    expect(inventory.coordinates).not.toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'app'}),
    ]));
    expect(inventory.errors).toEqual([]);
  });

  it('reports unresolved reachable npm package records', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '^1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 3,
      packages: {
        '': {dependencies: {parent: '^1.0.0'}},
        'node_modules/parent': {version: '1.0.0', dependencies: {'missing-child': '^2.0.0'}},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'package-lock.json',
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/missing-child|unresolved|record/i),
        scope: 'runtime',
      }),
    ]);
  });

  it('skips first-party npm workspace links without accepting external links', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces: ['packages/*'],
    }));
    fs.mkdirSync(path.join(repository, 'packages/app'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/app/package.json'), JSON.stringify({
      name: '@fixture/app', dependencies: {registry: '^1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 3,
      packages: {
        '': {name: 'root', workspaces: ['packages/*']},
        'packages/app': {name: '@fixture/app', version: '1.0.0', dependencies: {registry: '^1.0.0'}},
        'node_modules/@fixture/app': {resolved: 'packages/app', link: true},
        'node_modules/registry': {name: 'registry', version: '1.2.0'},
        'node_modules/external': {resolved: '../external', link: true},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'registry', exactVersion: '1.2.0', direct: true}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'package-lock.json',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/external|link/i),
      }),
    ]);
  });

  it('keeps every directly declaring manifest when workspace and transitive records merge', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces: ['packages/*'], dependencies: {rootdep: '1.0.0'},
    }));
    for (const member of ['api', 'web']) {
      fs.mkdirSync(path.join(repository, `packages/${member}`), {recursive: true});
      fs.writeFileSync(path.join(repository, `packages/${member}/package.json`), JSON.stringify({
        name: `@fixture/${member}`, version: '1.0.0', dependencies: {stripe: '14.0.0'},
      }));
    }
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({lockfileVersion: 3, packages: {
      '': {name: 'root', workspaces: ['packages/*'], dependencies: {rootdep: '1.0.0'}},
      'packages/api': {name: '@fixture/api', version: '1.0.0', dependencies: {stripe: '14.0.0'}},
      'packages/web': {name: '@fixture/web', version: '1.0.0', dependencies: {stripe: '14.0.0'}},
      'node_modules/@fixture/api': {resolved: 'packages/api', link: true},
      'node_modules/@fixture/web': {resolved: 'packages/web', link: true},
      'node_modules/rootdep': {version: '1.0.0', dependencies: {stripe: '14.0.0'}},
      'node_modules/stripe': {version: '14.0.0'},
    }}));

    const stripe = collectPackageInventory(repository).coordinates.filter(coordinate => coordinate.name === 'stripe');

    expect(stripe).toHaveLength(1);
    expect(stripe[0].directDeclarations?.map(declaration => declaration.manifestPath))
      .toEqual(['packages/api/package.json', 'packages/web/package.json']);
  });

  it.each(['packages/{api,web}', 'packages/**/{api,web}'])('covers npm workspace dependencies with %s', pattern => {
    const workspaces = [pattern];
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces, dependencies: {'@fixture/api': '*', rootdep: '1.0.0'},
    }));
    for (const member of ['api', 'web']) {
      fs.mkdirSync(path.join(repository, `packages/${member}`), {recursive: true});
      fs.writeFileSync(path.join(repository, `packages/${member}/package.json`), JSON.stringify({
        name: `@fixture/${member}`, version: '1.0.0',
        dependencies: member === 'api' ? {'@fixture/web': '*', registry: '2.0.0'} : {webdep: '4.0.0'},
      }));
    }
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({lockfileVersion: 3, packages: {
      '': {name: 'root', workspaces, dependencies: {'@fixture/api': '*', rootdep: '1.0.0'}},
      'packages/api': {name: '@fixture/api', version: '1.0.0', dependencies: {'@fixture/web': '*', registry: '2.0.0'}},
      'packages/web': {name: '@fixture/web', version: '1.0.0', dependencies: {webdep: '4.0.0'}},
      'node_modules/@fixture/api': {resolved: 'packages/api', link: true},
      'node_modules/@fixture/web': {resolved: 'packages/web', link: true},
      'node_modules/rootdep': {version: '1.0.0', dependencies: {'@fixture/web': '*'}},
      'node_modules/registry': {version: '2.0.0', dependencies: {child: '3.0.0'}},
      'node_modules/child': {version: '3.0.0'},
      'node_modules/webdep': {version: '4.0.0'},
    }}));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'rootdep', direct: true, manifestPath: 'package.json'}),
      expect.objectContaining({name: 'registry', direct: true, manifestPath: 'packages/api/package.json', lockfilePath: 'package-lock.json'}),
      expect.objectContaining({name: 'child', direct: false, dependencyPaths: ['registry@2.0.0 > child@3.0.0']}),
      expect.objectContaining({name: 'webdep', direct: true, scope: 'runtime', manifestPath: 'packages/web/package.json', lockfilePath: 'package-lock.json'}),
    ]));
    expect(inventory.coordinates.map(value => value.name).sort()).toEqual(['child', 'registry', 'rootdep', 'webdep']);
    expect(inventory.errors).toEqual([]);
  });

  it.each(['packages/{api,web}', 'packages/{a{pi,pp},web}', 'packages/**/{api,web}', '**/packages/**/a*'])('covers Yarn brace workspaces (%s)', pattern => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({name: 'root', workspaces: [pattern]}));
    fs.mkdirSync(path.join(repository, 'packages/api'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/api/package.json'), JSON.stringify({name: 'api', dependencies: {registry: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), 'registry@1.0.0:\n  version "1.0.0"\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([expect.objectContaining({
      name: 'registry', direct: true, manifestPath: 'packages/api/package.json', lockfilePath: 'yarn.lock',
    })]);
    expect(inventory.errors).toEqual([]);
  });

  it('preserves escaped literal workspace braces', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({name: 'root', workspaces: ['packages/\\{api,web\\}']}));
    fs.mkdirSync(path.join(repository, 'packages/{api,web}'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/{api,web}/package.json'), JSON.stringify({name: 'literal', dependencies: {registry: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), 'registry@1.0.0:\n  version "1.0.0"\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([expect.objectContaining({
      name: 'registry', direct: true, manifestPath: 'packages/{api,web}/package.json', lockfilePath: 'yarn.lock',
    })]);
    expect(inventory.errors).toEqual([]);
  });

  it.each([
    'packages/{1..999999999999}', 'packages/{1..2..0}', `packages/${'{a,'.repeat(65)}api${'}'.repeat(65)}`,
    `packages/${'a'.repeat(16_385)}`,
  ])('fails closed for unsafe workspace glob patterns', pattern => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({name: 'root', workspaces: [pattern]}));
    fs.mkdirSync(path.join(repository, 'packages/api'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/api/package.json'), JSON.stringify({name: 'api', dependencies: {registry: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({lockfileVersion: 3, packages: {
      '': {workspaces: [pattern]}, 'packages/api': {name: 'api', version: '1.0.0'},
      'node_modules/api': {resolved: 'packages/api', link: true},
      'node_modules/registry': {version: '1.0.0'},
    }}));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'package-lock.json', code: 'INVALID_MANIFEST', message: expect.stringMatching(/glob|brace|sequence|expansion/i)}),
    ]));
  });

  it('reports npm lock entries with missing or malformed versions', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({name: 'root'}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 3,
      packages: {
        '': {name: 'root'},
        'node_modules/missing': {name: 'missing'},
        'node_modules/malformed': {name: 'malformed', version: 'not-semver'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({code: 'UNRESOLVED_VERSION', message: expect.stringMatching(/missing/)}),
      expect.objectContaining({code: 'UNRESOLVED_VERSION', message: expect.stringMatching(/malformed/)}),
    ]));
  });

  it('reports malformed versions in npm v1 dependency trees', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 1,
      dependencies: {
        parent: {
          version: '1.0.0',
          dependencies: {child: {version: 'not-semver'}},
        },
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'parent', exactVersion: '1.0.0'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({code: 'UNRESOLVED_VERSION', message: expect.stringMatching(/parent > child/)}),
    ]);
  });

  it('versions every npm v1 dependency path hop when package versions repeat', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {left: '1.0.0', right: '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 1,
      dependencies: {
        left: {version: '1.0.0', dependencies: {
          parent: {version: '1.0.0', dependencies: {child: {version: '1.0.0'}}},
        }},
        right: {version: '1.0.0', dependencies: {
          parent: {version: '2.0.0', dependencies: {child: {version: '2.0.0'}}},
        }},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(value => value.name === 'child' && value.exactVersion === '1.0.0')?.dependencyPaths)
      .toEqual(['left@1.0.0 > parent@1.0.0 > child@1.0.0']);
    expect(inventory.coordinates.find(value => value.name === 'child' && value.exactVersion === '2.0.0')?.dependencyPaths)
      .toEqual(['right@1.0.0 > parent@2.0.0 > child@2.0.0']);
    expect(inventory.errors).toEqual([]);
  });

  it('traverses hoisted npm v1 requires edges and reports missing required records', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 1,
      dependencies: {
        parent: {version: '1.0.0', requires: {child: '^2.0.0', missing: '^3.0.0'}},
        child: {version: '2.1.0'},
      },
    }));

    const inventory = collectPackageInventory(repository);
    const child = inventory.coordinates.find(value => value.name === 'child');

    expect(child).toMatchObject({
      exactVersion: '2.1.0',
      dependencyPaths: ['parent@1.0.0 > child@2.1.0'],
      dependencyParents: ['parent@1.0.0'],
    });
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'package-lock.json', code: 'INVALID_MANIFEST', scope: 'runtime',
        message: expect.stringMatching(/missing|requires|record/i),
      }),
    ]);
  });

  it('preserves optional scope for hoisted npm v1 requires edges', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 1,
      dependencies: {
        parent: {version: '1.0.0', requires: {'optional-child': '^2.0.0'}},
        'optional-child': {version: '2.1.0', optional: true},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(value => value.name === 'optional-child')).toMatchObject({
      exactVersion: '2.1.0',
      scope: 'optional',
      dependencyPaths: ['parent@1.0.0 > optional-child@2.1.0'],
    });
    expect(inventory.errors).toEqual([]);
  });

  it('rejects npm v1 requires edges whose nearest package record has the wrong version', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 1,
      dependencies: {
        parent: {version: '1.0.0', requires: {child: '^2.0.0'}},
        child: {version: '1.5.0'},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'package-lock.json', code: 'INVALID_MANIFEST', scope: 'runtime',
        message: expect.stringMatching(/child|\^2\.0\.0|matching/i),
      }),
    ]);
  });

  it('reports stale direct requirements covered by npm, Yarn, and pnpm locks', () => {
    const fixtures = ['npm', 'yarn', 'pnpm'];
    for (const fixture of fixtures) {
      const directory = path.join(repository, fixture);
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({dependencies: {stale: '^2.0.0'}}));
    }
    fs.writeFileSync(path.join(repository, 'npm/package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {'': {dependencies: {stale: '^1.0.0'}}, 'node_modules/stale': {version: '1.0.0'}},
    }));
    fs.writeFileSync(path.join(repository, 'yarn/yarn.lock'), [
      'stale@^1.0.0:',
      '  version "1.0.0"',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'pnpm/pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    dependencies:',
      '      stale:',
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
      'packages:',
      '  stale@1.0.0: {}',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual(expect.arrayContaining(fixtures.map(fixture =>
      expect.objectContaining({
        file: `${fixture}/package.json`,
        code: 'UNRESOLVED_VERSION',
        message: expect.stringMatching(/stale|lock/i),
      })
    )));
  });

  it('does not match implicit prereleases for npm and Yarn ranges, but accepts explicit prerelease ranges', () => {
    for (const fixture of ['npm', 'yarn', 'npm-explicit', 'yarn-explicit']) {
      fs.mkdirSync(path.join(repository, fixture));
    }
    for (const fixture of ['npm', 'yarn']) {
      fs.writeFileSync(path.join(repository, fixture, 'package.json'), JSON.stringify({
        dependencies: {demo: '^1.2.3'},
      }));
    }
    for (const fixture of ['npm-explicit', 'yarn-explicit']) {
      fs.writeFileSync(path.join(repository, fixture, 'package.json'), JSON.stringify({
        dependencies: {demo: '^1.3.0-beta.0'},
      }));
    }
    for (const fixture of ['npm', 'npm-explicit']) {
      const requested = fixture === 'npm' ? '^1.2.3' : '^1.3.0-beta.0';
      fs.writeFileSync(path.join(repository, fixture, 'package-lock.json'), JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': {dependencies: {demo: requested}},
          'node_modules/demo': {version: '1.3.0-beta.1'},
        },
      }));
    }
    for (const fixture of ['yarn', 'yarn-explicit']) {
      const requested = fixture === 'yarn' ? '^1.2.3' : '^1.3.0-beta.0';
      fs.writeFileSync(path.join(repository, fixture, 'yarn.lock'), [
        `demo@${requested}:`,
        '  version "1.3.0-beta.1"',
      ].join('\n'));
    }

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual(expect.arrayContaining(['npm', 'yarn'].map(fixture =>
      expect.objectContaining({
        file: `${fixture}/package.json`, code: 'UNRESOLVED_VERSION',
        message: expect.stringMatching(/demo|lock/i),
      })
    )));
    expect(inventory.errors.some(error => error.file === 'npm-explicit/package.json')).toBe(false);
    expect(inventory.errors.some(error => error.file === 'yarn-explicit/package.json')).toBe(false);
  });

  it('accepts shared hoisted resolutions referenced by multiple npm and pnpm workspaces', () => {
    for (const manager of ['npm', 'pnpm']) {
      const managerRoot = path.join(repository, manager);
      fs.mkdirSync(path.join(managerRoot, 'packages/a'), {recursive: true});
      fs.mkdirSync(path.join(managerRoot, 'packages/b'), {recursive: true});
      fs.writeFileSync(path.join(managerRoot, 'package.json'), JSON.stringify({
        name: `${manager}-root`, workspaces: ['packages/*'],
      }));
      for (const workspace of ['a', 'b']) {
        fs.writeFileSync(path.join(managerRoot, `packages/${workspace}/package.json`), JSON.stringify({
          name: `${manager}-${workspace}`, dependencies: {shared: '^1.0.0'},
        }));
      }
    }
    fs.writeFileSync(path.join(repository, 'npm/package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {workspaces: ['packages/*']},
        'packages/a': {dependencies: {shared: '^1.0.0'}},
        'packages/b': {dependencies: {shared: '^1.0.0'}},
        'node_modules/shared': {version: '1.2.0'},
      },
    }));
    fs.writeFileSync(path.join(repository, 'pnpm/pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .: {}',
      '  packages/a:',
      '    dependencies:',
      '      shared:',
      '        specifier: ^1.0.0',
      '        version: 1.2.0',
      '  packages/b:',
      '    dependencies:',
      '      shared:',
      '        specifier: ^1.0.0',
      '        version: 1.2.0',
      'packages:',
      '  shared@1.2.0: {}',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.filter(value => value.name === 'shared')).toHaveLength(2);
    expect(inventory.errors).toEqual([]);
  });

  it('uses the root Yarn lock for child workspaces without lockless errors or duplicate coordinates', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces: ['packages/*'], dependencies: {rootdep: '^1.0.0'},
    }));
    fs.mkdirSync(path.join(repository, 'packages/app'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/app/package.json'), JSON.stringify({
      name: 'app', dependencies: {workspaceDep: '^2.0.0'}, devDependencies: {workspaceTool: '^3.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      'rootdep@^1.0.0:',
      '  version "1.2.0"',
      '  resolved "https://registry.yarnpkg.com/rootdep/-/rootdep-1.2.0.tgz#abc"',
      'workspaceDep@^2.0.0:',
      '  version "2.1.0"',
      '  resolved "https://registry.yarnpkg.com/workspaceDep/-/workspaceDep-2.1.0.tgz#def"',
      'workspaceTool@^3.0.0:',
      '  version "3.1.0"',
      '  resolved "https://registry.yarnpkg.com/workspaceTool/-/workspaceTool-3.1.0.tgz#ghi"',
      '"app@workspace:packages/app":',
      '  version: 0.0.0-use.local',
      '  resolution: "app@workspace:packages/app"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'rootdep', exactVersion: '1.2.0', direct: true, scope: 'runtime', manifestPath: 'package.json'}),
      expect.objectContaining({name: 'workspaceDep', exactVersion: '2.1.0', direct: true, scope: 'runtime', manifestPath: 'packages/app/package.json'}),
      expect.objectContaining({name: 'workspaceTool', exactVersion: '3.1.0', direct: true, scope: 'development', manifestPath: 'packages/app/package.json'}),
    ]));
    expect(inventory.coordinates.some(coordinate => coordinate.name === 'app')).toBe(false);
    expect(inventory.coordinates.filter(coordinate => coordinate.name === 'workspaceDep')).toHaveLength(1);
    expect(inventory.errors).toEqual([]);
  });

  it('validates every workspace manifest sharing one Yarn resolution', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces: ['packages/*'],
    }));
    for (const workspace of ['app', 'worker']) {
      const directory = path.join(repository, 'packages', workspace);
      fs.mkdirSync(directory, {recursive: true});
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
        name: workspace,
        dependencies: {shared: '^1.0.0'},
      }));
    }
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      'shared@^1.0.0:',
      '  version "1.2.0"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'shared', exactVersion: '1.2.0', direct: true}),
    ]);
    expect(inventory.errors).toEqual([]);
  });

  it('reuses one npm lock across multiple workspace manifest coverage checks', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces: ['packages/*'],
    }));
    for (const workspace of ['app', 'worker']) {
      const directory = path.join(repository, 'packages', workspace);
      fs.mkdirSync(directory, {recursive: true});
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
        name: workspace, dependencies: {shared: '^1.0.0'},
      }));
    }
    const lockfile = path.join(repository, 'package-lock.json');
    fs.writeFileSync(lockfile, JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {name: 'root', workspaces: ['packages/*']},
        'packages/app': {name: 'app', dependencies: {shared: '^1.0.0'}},
        'packages/worker': {name: 'worker', dependencies: {shared: '^1.0.0'}},
        'node_modules/shared': {name: 'shared', version: '1.2.0'},
      },
    }));
    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([]);
    expect(inventory.coordinates.filter(coordinate => coordinate.name === 'shared')).toEqual([
      expect.objectContaining({direct: true}),
    ]);
  });

  it.each([false, true])('does not require registry coordinates for first-party workspace dependencies (library is a submodule checkout: %s)', submodule => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces: ['packages/*'],
    }));
    fs.mkdirSync(path.join(repository, 'packages/app'), {recursive: true});
    fs.mkdirSync(path.join(repository, 'packages/library'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/app/package.json'), JSON.stringify({
      name: 'app', dependencies: {'@fixture/library': 'workspace:*'},
    }));
    fs.writeFileSync(path.join(repository, 'packages/library/package.json'), JSON.stringify({
      name: '@fixture/library', version: '1.0.0',
    }));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      '"@fixture/library@workspace:packages/library":',
      '  version: 0.0.0-use.local',
      '  resolution: "@fixture/library@workspace:packages/library"',
    ].join('\n'));
    // A nested repository's own manifests are not inventoried, but workspace discovery still sees its package.
    if (submodule) {fs.writeFileSync(path.join(repository, 'packages/library/.git'), 'gitdir: ../../.git/modules/library\n');}

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual([]);
  });

  it('reports unsupported Yarn sources without emitting registry coordinates', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {
        registry: '^1.0.0',
        gitdep: '^1.0.0',
        filedep: '^1.0.0',
        archivedep: '^1.0.0',
        berrygit: 'git+https://github.com/example/berrygit.git',
      },
    }));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      'registry@^1.0.0:',
      '  version "1.2.0"',
      '  resolved "https://registry.yarnpkg.com/registry/-/registry-1.2.0.tgz#abc"',
      'gitdep@^1.0.0:',
      '  version "1.2.0"',
      '  resolved "git+https://github.com/example/gitdep.git#abc"',
      'filedep@^1.0.0:',
      '  version "1.2.0"',
      '  resolved "file:../filedep"',
      'archivedep@^1.0.0:',
      '  version "1.2.0"',
      '  resolved "https://downloads.example.test/archivedep-1.2.0.tgz"',
      '"berrygit@git+https://github.com/example/berrygit.git":',
      '  version: 1.2.0',
      '  resolution: "berrygit@git+https://github.com/example/berrygit.git#commit=abc"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.map(coordinate => coordinate.name)).toEqual(['registry']);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/gitdep|unsupported source/i)}),
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/filedep|unsupported source/i)}),
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/archivedep|unsupported source/i)}),
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/berrygit|unsupported source/i)}),
    ]));
  });

  it('reports unsupported direct pnpm importer resolutions', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({name: 'root'}));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    dependencies:',
      '      registry:',
      '        specifier: ^1.0.0',
      '        version: 1.2.0',
      '      gitdep:',
      '        specifier: git+https://github.com/example/gitdep.git',
      '        version: git+https://github.com/example/gitdep.git#abc',
      '      filedep:',
      '        specifier: file:../filedep',
      '        version: file:../filedep',
      '      urldep:',
      '        specifier: https://example.test/urldep.tgz',
      '        version: https://example.test/urldep.tgz',
      'packages:',
      '  registry@1.2.0: {}',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'registry', exactVersion: '1.2.0', direct: true}),
    ]));
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/gitdep|unsupported/i)}),
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/filedep|unsupported/i)}),
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/urldep|unsupported/i)}),
    ]));
  });

  it('skips validated first-party pnpm workspace links but rejects external links', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      name: 'root', workspaces: ['packages/*'],
    }));
    fs.mkdirSync(path.join(repository, 'packages/app'), {recursive: true});
    fs.mkdirSync(path.join(repository, 'packages/library'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'packages/app/package.json'), JSON.stringify({
      name: '@fixture/app',
      dependencies: {'@fixture/library': 'workspace:*', external: 'workspace:*'},
    }));
    fs.writeFileSync(path.join(repository, 'packages/library/package.json'), JSON.stringify({
      name: '@fixture/library', version: '1.0.0',
    }));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .: {}',
      '  packages/app:',
      '    dependencies:',
      '      "@fixture/library":',
      '        specifier: workspace:*',
      '        version: link:../library',
      '      external:',
      '        specifier: workspace:*',
      '        version: link:../../../external',
      '  packages/library: {}',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'pnpm-lock.yaml',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/external|workspace|link/i),
      }),
    ]);
  });

  it('reports reachable pnpm dependencies whose package record is missing', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    dependencies:',
      '      parent:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      'snapshots:',
      '  parent@1.0.0:',
      '    dependencies:',
      '      missing-child: 2.0.0',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'parent', exactVersion: '1.0.0'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'pnpm-lock.yaml',
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/missing-child@2\.0\.0|missing.*record/i),
        scope: 'runtime',
      }),
    ]);
  });

  it('reports malformed reachable pnpm dependency locators', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    dependencies:',
      '      parent:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      'snapshots:',
      '  parent@1.0.0:',
      '    dependencies:',
      '      malformed-child: definitely-not-a-supported-locator',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'pnpm-lock.yaml',
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/malformed-child|locator|resolution/i),
        scope: 'runtime',
      }),
    ]);
  });

  it('resolves pnpm registry aliases to their target package identity', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {foo: 'npm:lodash@^4.17.0', parent: '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    dependencies:',
      '      foo:',
      '        specifier: npm:lodash@^4.17.0',
      '        version: lodash@4.17.21',
      '      parent:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      'packages:',
      '  lodash@4.17.21: {}',
      '  parent@1.0.0: {}',
      'snapshots:',
      '  lodash@4.17.21: {}',
      '  parent@1.0.0:',
      '    dependencies:',
      '      transitiveAlias: lodash@4.17.21',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'lodash', exactVersion: '4.17.21', direct: true,
        dependencyPaths: ['lodash@4.17.21', 'parent@1.0.0 > lodash@4.17.21'],
      }),
      expect.objectContaining({name: 'parent', exactVersion: '1.0.0', direct: true}),
    ]));
    expect(inventory.errors).toEqual([]);
  });

  it('traverses distinct pnpm peer-context snapshots before merging package coordinates', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {'root-a': '1.0.0', 'root-b': '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    dependencies:',
      '      root-a:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      '      root-b:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      'snapshots:',
      '  root-a@1.0.0:',
      '    dependencies:',
      '      shared: 1.0.0(peer@1.0.0)',
      '  root-b@1.0.0:',
      '    dependencies:',
      '      shared: 1.0.0(peer@2.0.0)',
      '  shared@1.0.0(peer@1.0.0):',
      '    dependencies:',
      '      first-child: 2.0.0',
      '  shared@1.0.0(peer@2.0.0):',
      '    dependencies:',
      '      second-child: 3.0.0',
      '  first-child@2.0.0: {}',
      '  second-child@3.0.0: {}',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([]);
    expect(inventory.coordinates.filter(coordinate => coordinate.name === 'shared')).toHaveLength(1);
    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'first-child', dependencyPaths: [
        'root-a@1.0.0 > shared@1.0.0 > first-child@2.0.0',
      ]}),
      expect.objectContaining({name: 'second-child', dependencyPaths: [
        'root-b@1.0.0 > shared@1.0.0 > second-child@3.0.0',
      ]}),
    ]));
  });

  it('preserves deterministic transitive dependency paths for pnpm and Yarn cycles', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '^1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    dependencies:',
      '      parent:',
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
      'packages:',
      '  parent@1.0.0:',
      '    dependencies:',
      '      child: 2.0.0',
      '  child@2.0.0:',
      '    dependencies:',
      '      parent: 1.0.0',
      'snapshots:',
      '  parent@1.0.0:',
      '    dependencies:',
      '      child: 2.0.0',
      '  child@2.0.0:',
      '    dependencies:',
      '      parent: 1.0.0',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'parent', dependencyPaths: expect.arrayContaining([
        'parent@1.0.0',
        'parent@1.0.0 > child@2.0.0 > parent@1.0.0',
      ])}),
      expect.objectContaining({name: 'child', dependencyPaths: expect.arrayContaining([
        'parent@1.0.0 > child@2.0.0',
      ])}),
    ]));
    expect(inventory.coordinates.find(coordinate => coordinate.name === 'parent')?.dependencyPaths).toEqual([
      'parent@1.0.0', 'parent@1.0.0 > child@2.0.0 > parent@1.0.0',
    ]);
  });

  it('preserves Yarn classic dependency paths through transitive records', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '^1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      'parent@^1.0.0:',
      '  version "1.0.0"',
      '  resolved "https://registry.yarnpkg.com/parent/-/parent-1.0.0.tgz"',
      '  dependencies:',
      '    child "^2.0.0"',
      'child@^2.0.0:',
      '  version "2.0.0"',
      '  resolved "https://registry.yarnpkg.com/child/-/child-2.0.0.tgz"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'parent', dependencyPaths: ['parent@1.0.0']}),
      expect.objectContaining({name: 'child', dependencyPaths: ['parent@1.0.0 > child@2.0.0']}),
    ]));
  });

  it('parses complete quoted compound ranges in Yarn dependency entries', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      'parent@1.0.0:',
      '  version "1.0.0"',
      '  dependencies:',
      '    child ">=1.0.0 <2.0.0"',
      'child@>=1.0.0 <2.0.0:',
      '  version "1.5.0"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(coordinate => coordinate.name === 'child')).toMatchObject({
      exactVersion: '1.5.0',
      dependencyPaths: ['parent@1.0.0 > child@1.5.0'],
    });
    expect(inventory.errors).toEqual([]);
  });

  it('traverses Yarn optional dependencies and preserves their scope', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      'parent@1.0.0:',
      '  version "1.0.0"',
      '  optionalDependencies:',
      '    optional-child "2.0.0"',
      '    missing-optional "3.0.0"',
      'optional-child@2.0.0:',
      '  version "2.0.0"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(coordinate => coordinate.name === 'optional-child')).toMatchObject({
      exactVersion: '2.0.0',
      direct: false,
      scope: 'optional',
      dependencyPaths: ['parent@1.0.0 > optional-child@2.0.0'],
    });
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'yarn.lock',
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/missing-optional|unresolved|record/i),
        scope: 'optional',
      }),
    ]);
  });

  it('reports unresolved reachable Yarn dependency records', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '^1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      'parent@^1.0.0:',
      '  version "1.0.0"',
      '  resolved "https://registry.yarnpkg.com/parent/-/parent-1.0.0.tgz"',
      '  dependencies:',
      '    missing-child "^2.0.0"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'yarn.lock',
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/missing-child|unresolved|record/i),
        scope: 'runtime',
      }),
    ]);
  });

  it('preserves Yarn parent versions and propagates direct scopes through transitive records', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {runtimeRoot: '1.0.0'},
      devDependencies: {devRoot: '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      'runtimeRoot@1.0.0:',
      '  version "1.0.0"',
      '  dependencies:',
      '    parent "1.0.0"',
      'devRoot@1.0.0:',
      '  version "1.0.0"',
      '  dependencies:',
      '    parent "2.0.0"',
      'parent@1.0.0:',
      '  version "1.0.0"',
      '  dependencies:',
      '    shared "3.0.0"',
      'parent@2.0.0:',
      '  version "2.0.0"',
      '  dependencies:',
      '    shared "3.0.0"',
      'shared@3.0.0:',
      '  version "3.0.0"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);
    const coordinate = (name: string, version: string) => inventory.coordinates.find(candidate =>
      candidate.name === name && candidate.exactVersion === version
    );

    expect(coordinate('parent', '1.0.0')).toMatchObject({
      scope: 'runtime', dependencyPaths: ['runtimeRoot@1.0.0 > parent@1.0.0'],
    });
    expect(coordinate('parent', '2.0.0')).toMatchObject({
      scope: 'development', dependencyPaths: ['devRoot@1.0.0 > parent@2.0.0'],
    });
    expect(coordinate('shared', '3.0.0')).toMatchObject({
      scope: 'runtime',
      dependencyPaths: [
        'devRoot@1.0.0 > parent@2.0.0 > shared@3.0.0',
        'runtimeRoot@1.0.0 > parent@1.0.0 > shared@3.0.0',
      ],
    });
  });

  it('matches quoted scoped Yarn Berry dependencies to the requested version', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies: {parent: '^1.0.0'}}));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      '__metadata:',
      '  version: 8',
      '"parent@npm:^1.0.0":',
      '  version: 1.0.0',
      '  resolution: "parent@npm:1.0.0"',
      '  dependencies:',
      '    "@scope/child": "npm:^2.0.0"',
      '"@scope/child@npm:^1.0.0":',
      '  version: 1.5.0',
      '  resolution: "@scope/child@npm:1.5.0"',
      '"@scope/child@npm:^2.0.0":',
      '  version: 2.5.0',
      '  resolution: "@scope/child@npm:2.5.0"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(coordinate => coordinate.name === '@scope/child' && coordinate.exactVersion === '1.5.0')?.dependencyPaths)
      .toEqual(['@scope/child@1.5.0']);
    expect(inventory.coordinates.find(coordinate => coordinate.name === '@scope/child' && coordinate.exactVersion === '2.5.0')?.dependencyPaths)
      .toEqual(['parent@1.0.0 > @scope/child@2.5.0']);
  });

  it('uses the registry package identity for Yarn aliases', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {foo: 'npm:lodash@^4.17.0'},
    }));
    fs.writeFileSync(path.join(repository, 'yarn.lock'), [
      '"foo@npm:lodash@^4.17.0":',
      '  version: 4.17.21',
      '  resolution: "foo@npm:lodash@4.17.21"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'lodash', exactVersion: '4.17.21', direct: true}),
    ]);
    expect(inventory.coordinates.some(coordinate => coordinate.name === 'foo')).toBe(false);
    expect(inventory.errors).toEqual([]);
  });

  it('keeps pnpm graph versions and propagates root scopes to transitives', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {runtimeRoot: '1.0.0'},
      devDependencies: {devRoot: '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    dependencies:',
      '      runtimeRoot:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      '    devDependencies:',
      '      devRoot:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      'snapshots:',
      '  runtimeRoot@1.0.0:',
      '    dependencies:',
      '      parent: 1.0.0',
      '  devRoot@1.0.0:',
      '    dependencies:',
      '      parent: 2.0.0',
      '      devOnly: 3.0.0',
      '  parent@1.0.0:',
      '    dependencies:',
      '      shared: 4.0.0',
      '  parent@2.0.0:',
      '    dependencies:',
      '      shared: 4.0.0',
      '  devOnly@3.0.0: {}',
      '  shared@4.0.0: {}',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);
    const coordinate = (name: string, version: string) => inventory.coordinates.find(candidate =>
      candidate.name === name && candidate.exactVersion === version
    );

    expect(coordinate('parent', '1.0.0')).toMatchObject({
      scope: 'runtime', dependencyPaths: ['runtimeRoot@1.0.0 > parent@1.0.0'],
    });
    expect(coordinate('parent', '2.0.0')).toMatchObject({
      scope: 'development', dependencyPaths: ['devRoot@1.0.0 > parent@2.0.0'],
    });
    expect(coordinate('devOnly', '3.0.0')).toMatchObject({scope: 'development'});
    expect(coordinate('shared', '4.0.0')).toMatchObject({
      scope: 'runtime',
      dependencyPaths: [
        'devRoot@1.0.0 > parent@2.0.0 > shared@4.0.0',
        'runtimeRoot@1.0.0 > parent@1.0.0 > shared@4.0.0',
      ],
    });
  });

  it('reads direct dependency groups from legacy single-project pnpm lockfiles', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {runtimeRoot: '1.2.3'},
      devDependencies: {devRoot: '2.3.4'},
      optionalDependencies: {optionalRoot: '3.4.5'},
    }));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 5.4',
      'specifiers:',
      '  runtimeRoot: 1.2.3',
      '  devRoot: 2.3.4',
      '  optionalRoot: 3.4.5',
      'dependencies:',
      '  runtimeRoot: 1.2.3',
      'devDependencies:',
      '  devRoot: 2.3.4',
      'optionalDependencies:',
      '  optionalRoot: 3.4.5',
      'packages:',
      '  /runtimeRoot/1.2.3: {}',
      '  /devRoot/2.3.4: {}',
      '  /optionalRoot/3.4.5: {}',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);
    const coordinate = (name: string) => inventory.coordinates.find(candidate => candidate.name === name);

    expect(coordinate('runtimeRoot')).toMatchObject({exactVersion: '1.2.3', direct: true, scope: 'runtime'});
    expect(coordinate('devRoot')).toMatchObject({exactVersion: '2.3.4', direct: true, scope: 'development'});
    expect(coordinate('optionalRoot')).toMatchObject({exactVersion: '3.4.5', direct: true, scope: 'optional'});
    expect(inventory.errors).toEqual([]);
  });

  it('preserves legacy pnpm peer-context suffixes during graph traversal', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {parent: '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'pnpm-lock.yaml'), [
      'lockfileVersion: 5.4',
      'specifiers:',
      '  parent: 1.0.0',
      'dependencies:',
      '  parent: 1.0.0_peer@2.0.0',
      'packages:',
      '  /parent/1.0.0_peer@2.0.0:',
      '    dependencies:',
      '      child: 3.0.0_peer@2.0.0',
      '  /child/3.0.0_peer@2.0.0: {}',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'parent', exactVersion: '1.0.0', direct: true}),
      expect.objectContaining({
        name: 'child', exactVersion: '3.0.0',
        dependencyPaths: ['parent@1.0.0 > child@3.0.0'],
      }),
    ]));
    expect(inventory.errors).toEqual([]);
  });

  it('bounds dependency path enumeration for shared npm DAGs', () => {
    const packages: Record<string, unknown> = {
      '': {
        dependencies: {layer8a: '1.0.0'},
        devDependencies: {layer0a: '1.0.0'},
      },
    };
    for (let layer = 0; layer <= 8; layer++) {
      for (const suffix of ['a', 'b']) {
        packages[`node_modules/layer${layer}${suffix}`] = {
          version: '1.0.0',
          dependencies: layer < 8
            ? { [`layer${layer + 1}a`]: '1.0.0', [`layer${layer + 1}b`]: '1.0.0' }
            : {},
        };
      }
    }
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      dependencies: {layer8a: '1.0.0'},
      devDependencies: {layer0a: '1.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages,
    }));

    const inventory = collectPackageInventory(repository);
    const pathCounts = inventory.coordinates.map(coordinate => coordinate.dependencyPaths.length);

    expect(Math.max(...pathCounts)).toBeLessThanOrEqual(64);
    expect(inventory.coordinates.find(coordinate => coordinate.name === 'layer8a')?.dependencyPaths).toHaveLength(64);
    expect(inventory.coordinates.find(coordinate => coordinate.name === 'layer8a')?.scope).toBe('runtime');
    expect(inventory.errors).toEqual([]);
  });

  it('preserves every immediate dependency parent when display paths are capped', () => {
    const parentNames = Array.from({length: 65}, (_, index) => `parent-${index.toString().padStart(2, '0')}`);
    const dependencies = Object.fromEntries(parentNames.map(name => [name, '1.0.0']));
    const packages: Record<string, unknown> = {
      '': {dependencies},
      'node_modules/shared': {version: '2.0.0'},
    };
    for (const name of parentNames) {
      packages[`node_modules/${name}`] = {version: '1.0.0', dependencies: {shared: '2.0.0'}};
    }
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({dependencies}));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({lockfileVersion: 3, packages}));

    const inventory = collectPackageInventory(repository);
    const shared = inventory.coordinates.find(coordinate => coordinate.name === 'shared');

    expect(shared?.dependencyPaths).toHaveLength(64);
    expect(shared?.dependencyParents).toEqual(parentNames.map(name => `${name}@1.0.0`));
    expect(inventory.errors).toEqual([]);
  });

  it('accepts validated first-party Go module replacements inside the repository', () => {
    fs.mkdirSync(path.join(repository, 'app'));
    fs.mkdirSync(path.join(repository, 'library'));
    fs.writeFileSync(path.join(repository, 'app/go.mod'), [
      'module example.test/app',
      'go 1.22',
      'require example.test/library v1.2.3',
      'replace example.test/library => ../library',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'library/go.mod'), [
      'module example.test/library',
      'go 1.22',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual([]);
  });

  it('ignores standalone Go comments and blank lines in all directive blocks', () => {
    fs.writeFileSync(path.join(repository, 'go.mod'), [
      'module example.test/app', 'go 1.22',
      'require (', '  // Direct dependencies', '', '  example.test/direct v1.0.0',
      '  // Transitive dependencies', '  example.test/indirect v2.0.0 // indirect', ')',
      'replace (', '  // Registry replacement', '', '  example.test/direct => example.test/replacement v1.2.0', ')',
      'exclude (', '  // No active exclusions', '', ')',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'example.test/replacement', exactVersion: 'v1.2.0', direct: true}),
      expect.objectContaining({name: 'example.test/indirect', exactVersion: 'v2.0.0', direct: false}),
    ]));
    expect(inventory.errors).toEqual([]);
  });

  it('retains Go exclusion and malformed-entry errors alongside standalone comments', () => {
    fs.writeFileSync(path.join(repository, 'go.mod'), [
      'module example.test/app', 'go 1.22',
      'require (', '// A comment', 'invalid', ')',
      'replace (', '// A comment', 'invalid', ')',
      'exclude (', '// A comment', 'example.test/excluded v1.0.0 // known issue', 'invalid', ')',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toHaveLength(4);
    expect(inventory.errors.map(value => value.message)).toEqual(expect.arrayContaining([
      expect.stringMatching(/requirement.*invalid/), expect.stringMatching(/replacement.*invalid/),
      expect.stringMatching(/exclusion.*invalid/), expect.stringMatching(/excluded.*effective module graph/),
    ]));
  });

  it('reports unsupported Poetry and Pipenv lockfile projects', () => {
    fs.mkdirSync(path.join(repository, 'poetry'));
    fs.writeFileSync(path.join(repository, 'poetry/pyproject.toml'), '[tool.poetry]\nname = "fixture"\n');
    fs.writeFileSync(path.join(repository, 'poetry/poetry.lock'), 'package = []\n');
    fs.mkdirSync(path.join(repository, 'pipenv'));
    fs.writeFileSync(path.join(repository, 'pipenv/Pipfile'), '[packages]\nrequests = "*"\n');
    fs.writeFileSync(path.join(repository, 'pipenv/Pipfile.lock'), '{}\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: 'poetry/poetry.lock', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/Poetry|unsupported|incomplete/i),
      }),
      expect.objectContaining({
        file: 'pipenv/Pipfile.lock', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/Pipenv|unsupported|incomplete/i),
      }),
    ]));
    expect(filterPackageInventory(inventory, {ecosystems: ['npm']}).errors).toEqual([]);
  });

  it('reports dependency-bearing pyproject and unlocked Pipfile manifests without supported inventory', () => {
    fs.mkdirSync(path.join(repository, 'uv'));
    fs.writeFileSync(path.join(repository, 'uv/pyproject.toml'), [
      '[project]',
      'name = "fixture"',
      'dependencies = ["requests>=2"]',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'uv/uv.lock'), 'version = 1\n');
    fs.mkdirSync(path.join(repository, 'unlocked'));
    fs.writeFileSync(path.join(repository, 'unlocked/pyproject.toml'), [
      '[project]',
      'name = "fixture"',
      'dependencies = ["requests>=2"]',
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'pipenv'));
    fs.writeFileSync(path.join(repository, 'pipenv/Pipfile'), '[packages]\nrequests = "*"\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      // uv.lock is now read: a lock that omits a declared dependency is incomplete coverage, not an unsupported format.
      expect.objectContaining({file: 'uv/pyproject.toml', ecosystem: 'pip', code: 'UNRESOLVED_VERSION'}),
      expect.objectContaining({file: 'unlocked/pyproject.toml', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT'}),
      expect.objectContaining({file: 'pipenv/Pipfile', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT'}),
    ]));
  });

  it('reports dotted PEP 621 dependencies without a supported Python inventory', () => {
    fs.writeFileSync(path.join(repository, 'pyproject.toml'), [
      'project.name = "fixture"',
      'project.dependencies = ["requests>=2"]',
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'quoted'));
    fs.writeFileSync(path.join(repository, 'quoted/pyproject.toml'), [
      "'project'.'dependencies' = ['flask>=3']",
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'quoted-table'));
    fs.writeFileSync(path.join(repository, 'quoted-table/pyproject.toml'), [
      '["project"]',
      'dependencies = ["django>=5"]',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'pyproject.toml', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT'}),
      expect.objectContaining({file: 'quoted/pyproject.toml', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT'}),
      expect.objectContaining({file: 'quoted-table/pyproject.toml', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT'}),
    ]));
  });

  it('accepts requirements inventory beside a dependency-bearing pyproject', () => {
    fs.writeFileSync(path.join(repository, 'pyproject.toml'), '[project]\ndependencies = ["requests"]\n');
    fs.writeFileSync(path.join(repository, 'requirements.txt'), 'requests==2.32.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({ecosystem: 'pip', name: 'requests', exactVersion: '2.32.0'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'requirements.txt', ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/direct-only|transitive|incomplete/i),
      }),
    ]);
    expect(inventory.errors.some(error => error.file === 'pyproject.toml')).toBe(false);
  });

  it('rejects go.mod files without a Go directive because they default to the incomplete Go 1.16 graph', () => {
    fs.writeFileSync(path.join(repository, 'go.mod'), [
      'module example.test/fixture',
      'require example.test/dependency v1.2.3',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'go.mod',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/Go directive|1\.16|1\.17/i),
      }),
    ]);
  });

  it('propagates Cargo runtime and development roots through the locked dependency graph', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), [
      '[package]',
      'name = "fixture"',
      'version = "0.1.0"',
      '[dependencies]',
      'runtime-root = "1.0.0"',
      '[dev-dependencies]',
      'dev-root = "2.0.0"',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), [
      'version = 3',
      '[[package]]',
      'name = "fixture"',
      'version = "0.1.0"',
      'dependencies = [',
      ' "dev-root",',
      ' "runtime-root",',
      ']',
      '[[package]]',
      'name = "runtime-root"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      'dependencies = ["shared 3.0.0"]',
      '[[package]]',
      'name = "dev-root"',
      'version = "2.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      'dependencies = ["dev-only 4.0.0", "shared 3.0.0"]',
      '[[package]]',
      'name = "shared"',
      'version = "3.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      '[[package]]',
      'name = "dev-only"',
      'version = "4.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);
    const coordinate = (name: string) => inventory.coordinates.find(candidate => candidate.name === name);

    expect(coordinate('runtime-root')).toMatchObject({direct: true, scope: 'runtime'});
    expect(coordinate('dev-root')).toMatchObject({direct: true, scope: 'development'});
    expect(coordinate('dev-only')).toMatchObject({
      direct: false,
      scope: 'development',
      dependencyPaths: ['dev-root@2.0.0 > dev-only@4.0.0'],
    });
    expect(coordinate('shared')).toMatchObject({
      scope: 'runtime',
      dependencyPaths: [
        'dev-root@2.0.0 > shared@3.0.0',
        'runtime-root@1.0.0 > shared@3.0.0',
      ],
    });
    expect(filterPackageInventory(inventory, {scope: 'runtime'}).coordinates.map(value => value.name))
      .toEqual(['runtime-root', 'shared']);
    expect(inventory.errors).toEqual([]);
  });

  it.each([
    ['1', '1.49.0', true],
    ['1.28', '1.49.0', true],
    ['1.28.0', '1.49.0', true],
    ['1.28.0-alpha.1', '1.49.0', true],
    ['1.28', '1.49.0-alpha', false],
    ['1.28.0-alpha.1', '1.28.0-beta.1', true],
    ['1.28.0-alpha.1', '1.29.0-beta.1', false],
    ['0.2', '0.2.8', true],
    ['0.0.2', '0.0.3', false],
    ['1.28', '2.0.0', false],
    ['=1.28.0', '1.49.0', false],
    ['>=1.28, <1.50', '1.49.0', true],
  ])('matches Cargo requirement %s against locked %s without changing explicit operators', (requested, locked, matches) => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), [
      '[package]', 'name = "fixture"', 'version = "0.1.0"',
      '[dependencies]', `runtime-root = "${requested}"`,
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), [
      'version = 3', '[[package]]', 'name = "fixture"', 'version = "0.1.0"',
      'dependencies = ["runtime-root"]',
      '[[package]]', 'name = "runtime-root"', `version = "${locked}"`,
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
    ].join('\n'));
    const inventory = collectPackageInventory(repository);
    if (matches) {
      expect(inventory.errors).toEqual([]);
      expect(inventory.coordinates).toContainEqual(expect.objectContaining({
        name: 'runtime-root', exactVersion: locked, direct: true, scope: 'runtime',
      }));
    } else {
      expect(inventory.errors).toContainEqual(expect.objectContaining({
        file: 'Cargo.toml', code: 'UNRESOLVED_VERSION',
      }));
    }
  });

  it('preserves optional scope for feature-gated Cargo dependencies', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), [
      '[package]',
      'name = "fixture"',
      'version = "0.1.0"',
      '[dependencies]',
      'optional-crate = { version = "1.2.3", optional = true }',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), [
      'version = 3',
      '[[package]]',
      'name = "fixture"',
      'version = "0.1.0"',
      'dependencies = ["optional-crate"]',
      '[[package]]',
      'name = "optional-crate"',
      'version = "1.2.3"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.find(coordinate => coordinate.name === 'optional-crate')).toMatchObject({
      exactVersion: '1.2.3',
      direct: true,
      scope: 'optional',
    });
    expect(inventory.errors).toEqual([]);
  });

  it('filters development-only inventory errors from runtime scope', () => {
    fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
      devDependencies: {devtool: '^2.0.0'},
    }));
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {devDependencies: {devtool: '^1.0.0'}},
        'node_modules/devtool': {version: '1.0.0', dev: true},
      },
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'package.json',
        code: 'UNRESOLVED_VERSION',
        scope: 'development',
      }),
    ]);
    expect(filterPackageInventory(inventory, {scope: 'runtime'}).errors).toEqual([]);
  });

  it('tags errors from recursively included Python requirement files', () => {
    fs.writeFileSync(path.join(repository, 'requirements.txt'), '-r requirements/base.txt\n');
    fs.mkdirSync(path.join(repository, 'requirements'));
    fs.writeFileSync(path.join(repository, 'requirements/base.txt'), 'requests>=2.31.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: 'requirements/base.txt',
        code: 'UNRESOLVED_VERSION',
        ecosystem: 'pip',
      }),
    ]));
    expect(filterPackageInventory(inventory, {ecosystems: ['npm']}).errors).toEqual([]);
  });

  it('reports malformed Cargo package blocks instead of silently omitting them', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), [
      'version = 3',
      '[[package]]',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      '[[package]]',
      'name = "missing-version"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({file: 'Cargo.lock', code: 'INVALID_MANIFEST', message: expect.stringMatching(/package block 1.*name/i)}),
      expect.objectContaining({file: 'Cargo.lock', code: 'INVALID_MANIFEST', message: expect.stringMatching(/package block 2.*version/i)}),
    ]);
  });

  it('reports unresolved reachable Cargo dependency records', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), [
      '[package]',
      'name = "fixture"',
      'version = "0.1.0"',
      '[dependencies]',
      'parent = "1.0.0"',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), [
      'version = 3',
      '[[package]]',
      'name = "fixture"',
      'version = "0.1.0"',
      'dependencies = ["parent 1.0.0"]',
      '[[package]]',
      'name = "parent"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      'dependencies = ["missing-child 2.0.0"]',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'Cargo.lock',
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/missing-child|unresolved|record/i),
        scope: 'runtime',
      }),
    ]);
  });

  it('reports unresolved reachable Bundler dependency records', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), "source 'https://rubygems.org'\ngem 'parent'\n");
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), [
      'GEM',
      '  remote: https://rubygems.org/',
      '  specs:',
      '    parent (1.0.0)',
      '      missing-child (~> 2.0)',
      '',
      'DEPENDENCIES',
      '  parent',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'Gemfile.lock',
        code: 'INVALID_MANIFEST',
        message: expect.stringMatching(/missing-child|unresolved|spec/i),
        scope: 'runtime',
      }),
    ]);
  });

  it('marks plain pinned requirements as direct-only inventory', () => {
    fs.writeFileSync(path.join(repository, 'requirements.txt'), 'requests==2.31.0\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([expect.objectContaining({name: 'requests', direct: true})]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({file: 'requirements.txt', code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/transitive|direct-only/i)}),
    ]);
  });

  it('accepts PEP 440 arbitrary equality pins', () => {
    fs.writeFileSync(path.join(repository, 'requirements.txt'), 'demo===1.0-custom\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({ecosystem: 'pip', name: 'demo', exactVersion: '1.0-custom'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({file: 'requirements.txt', code: 'UNSUPPORTED_FORMAT'}),
    ]);
  });

  it('reports Cargo and Gemfile manifests without covering locks', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), '[package]\nname = "fixture"\nversion = "1.0.0"\n');
    fs.writeFileSync(path.join(repository, 'Gemfile'), "source 'https://rubygems.org'\ngem 'rack'\n");

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'Cargo.toml', code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/lock/i)}),
      expect.objectContaining({file: 'Gemfile', code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/lock/i)}),
    ]));
  });

  it('fails closed when a Go workspace can override member module resolution', () => {
    fs.writeFileSync(path.join(repository, 'go.work'), [
      'go 1.22',
      'use ./app',
      'replace example.test/library v1.0.0 => example.test/library v1.0.1',
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'app'));
    fs.writeFileSync(path.join(repository, 'app/go.mod'), [
      'module example.test/app',
      'go 1.22',
      'require example.test/library v1.0.0',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: 'go.work', ecosystem: 'go', code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/workspace|resolution|incomplete/i),
      }),
    ]));
  });

  it('fails closed when Go exclusions require effective module graph resolution', () => {
    fs.writeFileSync(path.join(repository, 'go.mod'), [
      'module example.test/app',
      'go 1.22',
      'require example.test/library v1.0.0',
      'exclude example.test/library v1.0.0',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'go.mod', ecosystem: 'go', code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/exclusion|module graph|incomplete/i),
      }),
    ]);
  });

  it('does not let unrelated ancestor locks suppress nested Cargo or Bundler manifests', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), '[package]\nname = "root"\nversion = "1.0.0"\n');
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), 'version = 3\n');
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), 'GEM\n  specs:\n');
    fs.mkdirSync(path.join(repository, 'services/worker'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'services/worker/Cargo.toml'), '[package]\nname = "worker"\nversion = "1.0.0"\n');
    fs.writeFileSync(path.join(repository, 'services/worker/Gemfile'), "source 'https://rubygems.org'\ngem 'rack'\n");

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'services/worker/Cargo.toml', message: expect.stringMatching(/lock|workspace/i)}),
      expect.objectContaining({file: 'services/worker/Gemfile', message: expect.stringMatching(/adjacent|lock/i)}),
    ]));
  });

  it('accepts an ancestor Cargo lock only for declared workspace members', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), 'version = 3\n');
    fs.mkdirSync(path.join(repository, 'crates/member'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'crates/member/Cargo.toml'), '[package]\nname = "member"\nversion = "1.0.0"\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([]);
  });

  it('accepts implicit Cargo workspace members reached through path dependencies', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), [
      '[workspace]',
      '[package]',
      'name = "root"',
      'version = "1.0.0"',
      '[dependencies]',
      'member = { path = "crates/member" }',
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'crates/member'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'crates/member/Cargo.toml'), [
      '[package]',
      'name = "member"',
      'version = "1.0.0"',
      '[dependencies]',
      'serde = "1.0.0"',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), [
      'version = 3',
      '[[package]]',
      'name = "root"',
      'version = "1.0.0"',
      'dependencies = ["member"]',
      '[[package]]',
      'name = "member"',
      'version = "1.0.0"',
      'dependencies = ["serde 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)"]',
      '[[package]]',
      'name = "serde"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({
        name: 'serde', exactVersion: '1.0.0', direct: true, scope: 'runtime',
        manifestPath: 'crates/member/Cargo.toml',
      }),
    ]);
    expect(inventory.errors).toEqual([]);
  });

  it.each(['table', 'dotted', 'quoted-dotted'])('accepts only referenced inherited Cargo workspace path dependencies as implicit members (%s)', syntax => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), [
      '[workspace]',
      'members = ["crates/app"]',
      ...(syntax === 'table' ? ['[workspace.dependencies.member]', 'path = "crates/member"'] : []),
      '[workspace.dependencies]',
      ...(syntax === 'table' ? [] :
        [`${syntax === 'dotted' ? 'member.path' : '"member" . "path"'} = "crates/member"`]),
      '"quoted-member" = { path = "crates/quoted" }',
      'unused = { path = "crates/unused" }',
      '[package]',
      'name = "root"',
      'version = "1.0.0"',
      '[dependencies]',
      '"quoted-member" = { workspace = true }',
      ...(syntax === 'table' ? ['[dependencies.member]', 'workspace = true'] :
        [`${syntax === 'dotted' ? 'member.workspace' : '"member" . "workspace"'} = true`]),
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'crates/app'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'crates/app/Cargo.toml'), [
      '[package]',
      'name = "app"',
      'version = "1.0.0"',
      '[dependencies]',
      ...(syntax === 'table' ? ['member = { workspace = true }'] :
        [`${syntax === 'dotted' ? 'member.workspace' : '"member" . "workspace"'} = true`]),
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'crates/member'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'crates/member/Cargo.toml'), [
      '[package]',
      'name = "member"',
      'version = "1.0.0"',
      '[dependencies]',
      'serde = "1.0.0"',
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'crates/quoted'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'crates/quoted/Cargo.toml'), [
      '[package]',
      'name = "quoted-member"',
      'version = "1.0.0"',
      '[dependencies]',
      'log = "0.4.0"',
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'crates/unused'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'crates/unused/Cargo.toml'), [
      '[package]',
      'name = "unused"',
      'version = "1.0.0"',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), [
      'version = 3',
      '[[package]]',
      'name = "root"',
      'version = "1.0.0"',
      'dependencies = ["member"]',
      '[[package]]',
      'name = "app"',
      'version = "1.0.0"',
      'dependencies = ["member", "quoted-member"]',
      '[[package]]',
      'name = "member"',
      'version = "1.0.0"',
      'dependencies = ["serde 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)"]',
      '[[package]]',
      'name = "serde"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      '[[package]]',
      'name = "log"',
      'version = "0.4.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'crates/unused/Cargo.toml', code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/lock|workspace/i),
      }),
    ]);
    expect(inventory.coordinates).toContainEqual(expect.objectContaining({
      name: 'serde', exactVersion: '1.0.0', direct: true, manifestPath: 'crates/member/Cargo.toml',
    }));
    expect(inventory.coordinates).toContainEqual(expect.objectContaining({
      name: 'log', exactVersion: '0.4.0', direct: true, manifestPath: 'crates/quoted/Cargo.toml',
    }));
  });

  it.each(['Cargo.toml', 'member/Cargo.toml'])('never reopens a Cargo manifest rejected by inventory boundaries: %s', unsafePath => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), [
      '[workspace]',
      '[package]',
      'name = "root"',
      'version = "1.0.0"',
      '[dependencies]',
      'member = { path = "member" }',
    ].join('\n'));
    fs.mkdirSync(path.join(repository, 'member'));
    fs.writeFileSync(path.join(repository, 'member/Cargo.toml'), '[package]\nname = "member"\nversion = "1.0.0"\n');
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), 'version = 3\n');

    // Model a manifest resolving outside the repository without requiring
    // privileged file-symlink creation on Windows.
    const fileSystem = require('fs') as typeof fs;
    const actualRealpath = fileSystem.realpathSync;
    const canonicalRepository = actualRealpath(repository);
    const unsafeManifest = path.join(canonicalRepository, unsafePath);
    const realpath = jest.spyOn(fileSystem, 'realpathSync').mockImplementation(file =>
      String(file) === unsafeManifest
        ? path.join(path.dirname(canonicalRepository), 'external-Cargo.toml')
        : actualRealpath(file)
    );
    const readFile = jest.spyOn(fileSystem, 'readFileSync');
    try {
      const inventory = collectPackageInventory(repository);

      expect(inventory.manifests).not.toContain(unsafePath);
      expect(readFile).not.toHaveBeenCalledWith(unsafeManifest, 'utf8');
      expect(inventory.errors).toContainEqual(expect.objectContaining({
        file: unsafePath, code: 'INVALID_MANIFEST',
        message: expect.stringContaining('outside the repository'),
      }));
    } finally {
      readFile.mockRestore();
      realpath.mockRestore();
    }
  });

  it('does not treat commented Cargo workspace members as active', () => {
    fs.writeFileSync(path.join(repository, 'Cargo.toml'), [
      '[workspace]',
      'members = [',
      '  "crates/member",',
      '  # "services/worker",',
      ']',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Cargo.lock'), 'version = 3\n');
    fs.mkdirSync(path.join(repository, 'crates/member'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'crates/member/Cargo.toml'), '[package]\nname = "member"\nversion = "1.0.0"\n');
    fs.mkdirSync(path.join(repository, 'services/worker'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'services/worker/Cargo.toml'), '[package]\nname = "worker"\nversion = "1.0.0"\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'services/worker/Cargo.toml',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/lock|workspace/i),
      }),
    ]);
  });

  it('keeps only GEM specs and reports GIT and PATH coverage as incomplete', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), `
GIT
  remote: https://example.test/gitgem.git
  revision: abc
  specs:
    gitgem (1.0.0)

PATH
  remote: gems/localgem
  specs:
    localgem (2.0.0)

GEM
  remote: https://rubygems.org/
  specs:
    registrygem (3.0.0)
`);

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({ecosystem: 'ruby', name: 'registrygem', exactVersion: '3.0.0'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/GIT/i)}),
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/PATH/i)}),
    ]);
  });

  it('strips a declared Bundler platform suffix from gem versions', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), [
      'GEM',
      '  remote: https://rubygems.org/',
      '  specs:',
      '    nokogiri (1.18.10-x86_64-linux-gnu)',
      '',
      'PLATFORMS',
      '  x86_64-linux-gnu',
      '',
      'DEPENDENCIES',
      '  nokogiri',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'nokogiri', exactVersion: '1.18.10'}),
    ]);
    expect(inventory.errors).toEqual([]);
  });

  it('resolves RubyGems prerelease ranges and duplicate platform variants', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), [
      "source 'https://rubygems.org'",
      "gem 'parent'",
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), [
      'GEM',
      '  remote: https://rubygems.org/',
      '  specs:',
      '    parent (1.0.0)',
      '      child (>= 1.0.0.pre)',
      '    child (1.0.0.pre-x86_64-linux)',
      '    child (1.0.0.pre-arm64-darwin)',
      '',
      'PLATFORMS',
      '  x86_64-linux',
      '  arm64-darwin',
      '',
      'DEPENDENCIES',
      '  parent',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);
    const children = inventory.coordinates.filter(value => value.name === 'child');

    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      exactVersion: '1.0.0.pre',
      dependencyPaths: ['parent@1.0.0 > child@1.0.0.pre'],
      dependencyParents: ['parent@1.0.0'],
    });
    expect(inventory.errors).toEqual([]);
  });

  it('derives Bundler direct dependencies, scopes, and transitive graph paths', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), [
      "source 'https://rubygems.org'",
      "gem 'rack', '~> 3.0'",
      'group :development, :test do',
      "  gem 'rspec'",
      'end',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), [
      'GEM',
      '  remote: https://rubygems.org/',
      '  specs:',
      '    rack (3.1.0)',
      '      rack-session (>= 2.0.0)',
      '    rack-session (2.1.0)',
      '    rspec (3.13.0)',
      '',
      'DEPENDENCIES',
      '  rack (~> 3.0)',
      '  rspec',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'rack', direct: true, scope: 'runtime', dependencyPaths: ['rack@3.1.0']}),
      expect.objectContaining({name: 'rack-session', direct: false, scope: 'runtime', dependencyPaths: ['rack@3.1.0 > rack-session@2.1.0']}),
      expect.objectContaining({name: 'rspec', direct: true, scope: 'development', dependencyPaths: ['rspec@3.13.0']}),
    ]));
    expect(inventory.errors).toEqual([]);
  });

  it('preserves a Bundler group scope across nested non-group blocks', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), [
      "source 'https://rubygems.org'",
      'group :development, :test do',
      '  platforms :ruby do',
      "    gem 'inner-dev'",
      '  end',
      "  gem 'after-inner-dev'",
      'end',
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), [
      'GEM',
      '  remote: https://rubygems.org/',
      '  specs:',
      '    after-inner-dev (1.0.0)',
      '    inner-dev (1.0.0)',
      '',
      'DEPENDENCIES',
      '  after-inner-dev',
      '  inner-dev',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'inner-dev', scope: 'development'}),
      expect.objectContaining({name: 'after-inner-dev', scope: 'development'}),
    ]));
    expect(filterPackageInventory(inventory, {scope: 'runtime'}).coordinates).toEqual([]);
    expect(inventory.errors).toEqual([]);
  });

  it.each([
    'groups: %i[test development]', 'group: %w(test development)',
    ':groups => %i{test development}', ':group => %w<test development>',
    "groups: [:test, :development]", "group: ['test', 'development']",
  ])('inherits Bundler percent-array group scope through transitive dependencies (%s)', option => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), `source 'https://rubygems.org'\ngem 'rspec', ${option}\n`);
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), [
      'GEM', '  remote: https://rubygems.org/', '  specs:',
      '    rspec (3.13.0)', '      child (>= 1.0.0)', '    child (1.0.0)', '', 'DEPENDENCIES', '  rspec',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'rspec', direct: true, scope: 'development'}),
      expect.objectContaining({name: 'child', direct: false, scope: 'development'}),
    ]));
    expect(filterPackageInventory(inventory, {scope: 'runtime'}).coordinates).toEqual([]);
    expect(inventory.errors).toEqual([]);
  });

  it('keeps mixed Bundler percent-array groups in runtime scope', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), "gem 'rack', groups: %i[test production]\n");
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), 'GEM\n  specs:\n    rack (3.1.0)\n\nDEPENDENCIES\n  rack\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([expect.objectContaining({name: 'rack', scope: 'runtime'})]);
    expect(inventory.errors).toEqual([]);
  });

  it('inherits static percent-array Bundler block groups', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), "group *%i[test development] do\n  gem 'rspec'\nend\n");
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), 'GEM\n  specs:\n    rspec (3.13.0)\n\nDEPENDENCIES\n  rspec\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([expect.objectContaining({name: 'rspec', scope: 'development'})]);
    expect(inventory.errors).toEqual([]);
  });

  it.each(['groups: configured_groups', 'groups: %W[#{configured_group}]', 'groups: %i[test] + extra_groups'])('fails closed for dynamic Bundler group expressions (%s)', option => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), `gem 'rspec', ${option}\n`);
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), 'GEM\n  specs:\n    rspec (3.13.0)\n\nDEPENDENCIES\n  rspec\n');

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([expect.objectContaining({name: 'rspec', scope: 'unknown'})]);
    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'Gemfile', code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/group/i)}),
    ]));
  });

  it('preserves Maven optional and non-runtime scopes', () => {
    const dependency = (artifact: string, extra = '') => [
      '<dependency>',
      '  <groupId>org.example</groupId>',
      `  <artifactId>${artifact}</artifactId>`,
      '  <version>1.0.0</version>',
      extra,
      '</dependency>',
    ].filter(Boolean).join('\n');
    fs.writeFileSync(path.join(repository, 'pom.xml'), [
      '<project><dependencies>',
      dependency('required'),
      dependency('optional', '<optional>true</optional>'),
      dependency('provided', '<scope>provided</scope>'),
      dependency('system', '<scope>system</scope>'),
      dependency('test-only', '<scope>test</scope>'),
      '</dependencies></project>',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);
    const scope = (artifact: string) => inventory.coordinates.find(
      coordinate => coordinate.name === `org.example:${artifact}`
    )?.scope;

    expect(scope('required')).toBe('runtime');
    expect(scope('optional')).toBe('optional');
    expect(scope('provided')).toBe('development');
    expect(scope('system')).toBe('development');
    expect(scope('test-only')).toBe('development');
  });

  it('reports Gemfile requirements that are absent or stale in the adjacent lock', () => {
    fs.writeFileSync(path.join(repository, 'Gemfile'), [
      "source 'https://rubygems.org'",
      "gem 'rack', '~> 4.0'",
      "gem 'new-gem'",
    ].join('\n'));
    fs.writeFileSync(path.join(repository, 'Gemfile.lock'), [
      'GEM',
      '  remote: https://rubygems.org/',
      '  specs:',
      '    rack (3.1.0)',
      '',
      'DEPENDENCIES',
      '  rack (~> 3.0)',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({file: 'Gemfile', code: 'UNRESOLVED_VERSION', message: expect.stringMatching(/rack.*~> 4\.0/i)}),
      expect.objectContaining({file: 'Gemfile', code: 'UNRESOLVED_VERSION', message: expect.stringMatching(/new-gem/i)}),
    ]));
  });

  it('marks Go module inventories before graph pruning as incomplete', () => {
    fs.writeFileSync(path.join(repository, 'go.mod'), [
      'module example.test/legacy',
      'go 1.16',
      'require example.test/direct v1.2.3',
    ].join('\n'));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'example.test/direct', exactVersion: 'v1.2.3'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'go.mod',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/1\.17|transitive|build list/i),
      }),
    ]);
  });

  it('ignores Maven build plugins, profiles, and comments', () => {
    fs.writeFileSync(path.join(repository, 'pom.xml'), `
      <project>
        <dependencies>
          <dependency><groupId>org.example</groupId><artifactId>runtime</artifactId><version>1.0.0</version></dependency>
        </dependencies>
        <build><plugins><plugin><dependencies>
          <dependency><groupId>org.example</groupId><artifactId>plugin-only</artifactId><version>9.0.0</version></dependency>
        </dependencies></plugin></plugins></build>
        <profiles><profile><dependencies>
          <dependency><groupId>org.example</groupId><artifactId>profile-only</artifactId><version>8.0.0</version></dependency>
        </dependencies></profile></profiles>
        <!-- <dependency><groupId>org.example</groupId><artifactId>comment-only</artifactId><version>7.0.0</version></dependency> -->
      </project>
    `);

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates.map(coordinate => coordinate.name)).toEqual(['org.example:runtime']);
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'pom.xml',
        ecosystem: 'maven',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/effective-model resolution/i),
      }),
      expect.objectContaining({
        file: 'pom.xml',
        ecosystem: 'maven',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/direct-POM-only/i),
      }),
    ]);
  });

  it('marks direct-only Maven inventory as transitively incomplete', () => {
    fs.writeFileSync(path.join(repository, 'pom.xml'), `
      <project><dependencies>
        <dependency><groupId>org.example</groupId><artifactId>runtime</artifactId><version>1.0.0</version></dependency>
      </dependencies></project>
    `);

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'org.example:runtime', exactVersion: '1.0.0'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/direct-POM-only/i)}),
    ]);
  });

  it('marks a Maven parent model incomplete even without local dependencies', () => {
    fs.writeFileSync(path.join(repository, 'pom.xml'), `
      <project>
        <parent>
          <groupId>org.example</groupId>
          <artifactId>shared-parent</artifactId>
          <version>1.0.0</version>
        </parent>
        <artifactId>child</artifactId>
      </project>
    `);

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({
        file: 'pom.xml',
        ecosystem: 'maven',
        code: 'UNSUPPORTED_FORMAT',
        message: expect.stringMatching(/parent|effective-model/i),
        scope: 'runtime',
      }),
    ]);
  });

  it('does not let an unrelated ancestor lockfile suppress a nested manifest', () => {
    fs.writeFileSync(path.join(repository, 'package-lock.json'), JSON.stringify({
      name: 'root', lockfileVersion: 3, packages: {'': {name: 'root'}},
    }));
    fs.mkdirSync(path.join(repository, 'examples/tool'), {recursive: true});
    fs.writeFileSync(path.join(repository, 'examples/tool/package.json'), JSON.stringify({
      name: 'tool', dependencies: {nested: '1.2.3'},
    }));

    const inventory = collectPackageInventory(repository);

    expect(inventory.coordinates).toEqual([
      expect.objectContaining({name: 'nested', exactVersion: '1.2.3', manifestPath: 'examples/tool/package.json'}),
    ]);
    expect(inventory.errors).toEqual([
      expect.objectContaining({code: 'UNSUPPORTED_FORMAT', message: expect.stringMatching(/transitive|lock/i)}),
    ]);
  });
});
