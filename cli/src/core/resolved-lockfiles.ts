import * as path from 'path';
import { satisfies, validRange } from '@renovatebot/pep440';
import semver from 'semver';
import { parse as parseToml } from 'smol-toml';
import type * as TypeScript from 'typescript';
import type { DependencyCoordinate, DependencyScope, PackageInventoryError } from './package-inventory';

type LockError = Pick<PackageInventoryError, 'code' | 'message'>;
type EdgeScope = 'optional' | 'development';
interface Edge {
  name: string;
  target?: LockPackage;
  scope?: EdgeScope;
  extras?: string[];
  /** uv extra or dependency-group the edge was declared under; empty for the base dependencies. */
  group?: string;
}
interface LockPackage {
  key: string;
  name: string;
  version: string;
  edges: Edge[];
  extras?: Map<string, Edge[]>;
  localManifest?: string;
  error?: LockError;
}
interface LockRoot {
  manifest: string;
  edges: Edge[];
}
interface LockInventory {
  coordinates: DependencyCoordinate[];
  errors: PackageInventoryError[];
  coveredManifests?: Set<string>;
}

const SCOPE_RANK: Record<DependencyScope, number> = {unknown: 0, development: 1, optional: 2, runtime: 3};
const NPM_NAME = /^(?:@[a-z0-9_.~-]+\/)?[a-z0-9_.~-]+$/i;
const PYPI_NAME = /^[a-z0-9](?:[a-z0-9_.-]*[a-z0-9])?$/i;
const PYTHON_VERSION = /^v?(?:\d+!)?\d+(?:\.\d+)*(?:[-_.]?(?:a|b|c|rc|alpha|beta|pre|preview)[-_.]?\d*)?(?:(?:-\d+)|(?:[-_.]?(?:post|rev|r)[-_.]?\d*))?(?:[-_.]?dev[-_.]?\d*)?(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?$/i;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function pythonName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

function workspaceDirectory(value: string): string | undefined {
  if (value === '.' || value === '') {return '';}
  if (value.includes('\\') || /^[A-Za-z]:/.test(value) || path.posix.isAbsolute(value)) {return undefined;}
  const normalized = path.posix.normalize(value);
  if (normalized === '..' || normalized.startsWith('../')) {return undefined;}
  return normalized === '.' ? '' : normalized.replace(/\/$/, '');
}

export class UnsupportedLockfile extends Error {}

function emitInventory(
  ecosystem: 'npm' | 'pip', file: string, defaultManifest: string,
  packages: Iterable<LockPackage>, roots: LockRoot[], errors: PackageInventoryError[]
): DependencyCoordinate[] {
  const scopes = new Map<LockPackage, DependencyScope>();
  const manifests = new Map<LockPackage, string>();
  const declarations = new Map<LockPackage, Map<string, DependencyScope>>();
  const parents = new Map<LockPackage, Set<string>>();
  const paths = new Map<LockPackage, Set<string>>();
  const visited = new Map<LockPackage, Set<string>>();
  const missing = new Map<string, DependencyScope>();
  const coordinates: DependencyCoordinate[] = [];
  const entries = [...packages];
  const identity = (pkg: LockPackage): string => `${pkg.name}@${pkg.version}`;

  const queue: {edge: Edge; scope: DependencyScope; manifest: string; parent?: LockPackage; direct?: boolean}[] = [];
  for (const root of roots) {
    for (const edge of root.edges) {
      queue.push({edge, scope: edge.scope ?? 'runtime', manifest: root.manifest, direct: true});
    }
  }
  let remaining = 0;
  for (let index = 0; index < queue.length || remaining < entries.length;) {
    if (index === queue.length) {
      const pkg = entries[remaining++];
      if (!visited.has(pkg)) {queue.push({edge: {name: pkg.name, target: pkg}, scope: 'unknown', manifest: defaultManifest});}
      continue;
    }
    const {edge, scope, manifest, parent, direct} = queue[index++];
    const pkg = edge.target;
    if (!pkg) {
      const key = `${edge.name}\0${parent?.key ?? manifest}`;
      const prior = missing.get(key) ?? 'unknown';
      if (SCOPE_RANK[scope] > SCOPE_RANK[prior] || !missing.has(key)) {missing.set(key, scope);}
      continue;
    }
    if (direct && !pkg.localManifest) {
      const directScopes = declarations.get(pkg) ?? new Map<string, DependencyScope>();
      const prior = directScopes.get(manifest) ?? 'unknown';
      if (SCOPE_RANK[scope] > SCOPE_RANK[prior]) {directScopes.set(manifest, scope);}
      declarations.set(pkg, directScopes);
    }
    if (SCOPE_RANK[scope] > SCOPE_RANK[scopes.get(pkg) ?? 'unknown']) {
      scopes.set(pkg, scope);
      manifests.set(pkg, manifest);
    }
    if (!pkg.localManifest && !pkg.error) {
      const representedPaths = paths.get(pkg) ?? new Set<string>();
      if (representedPaths.size < 64) {
        representedPaths.add(parent && !parent.localManifest ? `${identity(parent)} > ${identity(pkg)}` : identity(pkg));
      }
      paths.set(pkg, representedPaths);
      if (parent && !parent.localManifest && !parent.error) {
        const representedParents = parents.get(pkg) ?? new Set<string>();
        representedParents.add(identity(parent));
        parents.set(pkg, representedParents);
      }
    }

    const traversed = visited.get(pkg) ?? new Set<string>();
    visited.set(pkg, traversed);
    const enqueue = (links: Edge[]): void => {
      for (const link of links) {
        queue.push({
          edge: link, scope: scope === 'development' ? scope : link.scope ?? scope,
          manifest: pkg.localManifest ?? manifest, parent: pkg,
        });
      }
    };
    if (!traversed.has(scope)) {
      traversed.add(scope);
      enqueue(pkg.edges);
    }
    for (const extra of edge.extras ?? []) {
      const key = `${scope}\0${extra}`;
      if (!traversed.has(key)) {
        traversed.add(key);
        enqueue(pkg.extras?.get(extra) ?? []);
      }
    }
  }

  for (const [key, scope] of missing) {
    const name = key.slice(0, key.indexOf('\0'));
    errors.push({file, ecosystem, code: 'INVALID_MANIFEST', message: `Lockfile has no unambiguous package record for ${name}`, scope});
  }

  for (const pkg of entries) {
    const scope = scopes.get(pkg) ?? 'unknown';
    if (pkg.error) {
      errors.push({file, ecosystem, scope, ...pkg.error});
      continue;
    }
    if (pkg.localManifest) {continue;}
    const knownDeclarations = declarations.get(pkg);
    const data = {
      ecosystem,
      osvEcosystem: ecosystem === 'npm' ? 'npm' as const : 'PyPI' as const,
      name: pkg.name,
      exactVersion: pkg.version,
      lockfilePath: file,
      dependencyPaths: [...(paths.get(pkg) ?? [identity(pkg)])],
      dependencyParents: [...(parents.get(pkg) ?? [])],
    };
    if (knownDeclarations?.size) {
      for (const [manifestPath, directScope] of knownDeclarations) {
        coordinates.push({...data, direct: true, manifestPath, scope: directScope});
      }
      if (!Array.from(knownDeclarations.values()).includes(scope)) {
        coordinates.push({...data, direct: false, manifestPath: manifests.get(pkg) ?? defaultManifest, scope});
      }
    } else {
      coordinates.push({...data, direct: false, manifestPath: manifests.get(pkg) ?? defaultManifest, scope});
    }
  }
  return coordinates;
}

export function decodeBunLock(file: string, text: string): Record<string, unknown> {
  // Bun's text lockfile uses JSON with comments and trailing commas.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ts = require('typescript') as typeof TypeScript;
  const parsed = ts.parseConfigFileTextToJson(file, text);
  if (parsed.error) {throw new Error('Bun lockfile must contain a JSON object');}
  const data = record(parsed.config);
  if (!data) {throw new Error('Bun lockfile must contain a JSON object');}
  return data;
}

function bunPackageSegments(key: string): string[] | undefined {
  const pieces = key.split('/');
  const packages: string[] = [];
  for (let index = 0; index < pieces.length; index++) {
    const name = pieces[index].startsWith('@') ? `${pieces[index]}/${pieces[++index] ?? ''}` : pieces[index];
    if (!NPM_NAME.test(name) || name === '.' || name === '..') {return undefined;}
    packages.push(name);
  }
  return packages;
}

function bunRegistryLocation(value: unknown): boolean {
  if (value === '') {return true;}
  if (typeof value !== 'string') {return false;}
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && /\/-\/[^/]+\.tgz$/i.test(url.pathname);
  } catch {
    return false;
  }
}

export function inventoryFromBun(data: Record<string, unknown>, file: string): LockInventory {
  if (typeof data.lockfileVersion !== 'number' || ![0, 1, 2].includes(data.lockfileVersion)) {
    throw new UnsupportedLockfile('Unsupported Bun text lockfile version');
  }
  const workspaces = record(data.workspaces);
  const rows = record(data.packages);
  if (!workspaces || !rows) {throw new Error('Bun lockfile requires workspaces and packages tables');}
  const directory = path.posix.dirname(file);
  const manifest = path.posix.join(directory, 'package.json');
  const packages = new Map<string, LockPackage>();
  const info = new Map<LockPackage, Record<string, unknown>>();
  const workspaceRows = new Map<string, Record<string, unknown>>();
  const errors: PackageInventoryError[] = [];
  const reportInvalid = (message: string): void => {errors.push({file, ecosystem: 'npm', code: 'INVALID_MANIFEST', message});};

  for (const [key, row] of Object.entries(workspaces)) {
    const workspace = workspaceDirectory(key);
    const fields = record(row);
    if (workspace === undefined || !fields || workspaceRows.has(workspace)) {
      reportInvalid('Invalid Bun workspace record');
      continue;
    }
    workspaceRows.set(workspace, fields);
  }
  if (!workspaceRows.has('')) {reportInvalid('Bun lockfile is missing its root workspace record');}

  for (const [key, row] of Object.entries(rows)) {
    const parts = bunPackageSegments(key);
    const tuple: unknown[] = Array.isArray(row) ? row : [];
    const resolution = typeof tuple[0] === 'string' ? /^((?:@[^/@]+\/)?[^/@]+)@(.+)$/.exec(tuple[0]) : undefined;
    if (!parts || !resolution || !NPM_NAME.test(resolution[1])) {
      reportInvalid('Invalid Bun package record');
      continue;
    }
    const [, name, version] = resolution;
    const pkg: LockPackage = {key, name, version, edges: []};
    packages.set(key, pkg);
    if (version === 'root:' || version.startsWith('workspace:')) {
      const workspace = workspaceDirectory(version === 'root:' ? '' : version.slice('workspace:'.length));
      if (workspace !== undefined && workspaceRows.has(workspace) &&
          (workspaceRows.get(workspace)?.name ?? name) === name) {
        pkg.localManifest = path.posix.join(directory, workspace, 'package.json');
        continue;
      }
    }
    const details = record(tuple[2]);
    const exact = semver.valid(version);
    if (exact && details && bunRegistryLocation(tuple[1])) {
      info.set(pkg, details);
    } else {
      pkg.error = exact && !details
        ? {code: 'INVALID_MANIFEST', message: `Bun package ${name} has invalid registry metadata`}
        : {code: 'UNSUPPORTED_FORMAT', message: `Bun package ${name} has no supported registry or first-party workspace resolution`};
    }
  }

  for (const [workspace, fields] of workspaceRows) {
    if (!workspace || typeof fields.name !== 'string' || !NPM_NAME.test(fields.name) || packages.has(fields.name)) {continue;}
    packages.set(fields.name, {
      key: fields.name, name: fields.name, version: `workspace:${workspace}`, edges: [],
      localManifest: path.posix.join(directory, workspace, 'package.json'),
    });
  }

  const resolve = (owner: string, name: string): LockPackage | undefined => {
    const segments = owner ? bunPackageSegments(owner) ?? [] : [];
    while (segments.length > 0) {
      const child = packages.get(`${segments.join('/')}/${name}`);
      if (child) {return child;}
      segments.pop();
    }
    return packages.get(name);
  };
  const edges = (row: Record<string, unknown>, owner: string, workspace: boolean): Edge[] => {
    const byName = new Map<string, Edge>();
    for (const [group, scope] of [
      ['devDependencies', 'development'], ['dependencies', undefined],
      ['optionalDependencies', 'optional'], ['peerDependencies', undefined],
    ] as const) {
      if (!workspace && group === 'devDependencies') {continue;}
      const fields = record(row[group]);
      if (!fields && row[group] !== undefined) {reportInvalid(`Bun ${group} must contain a package table`);}
      for (const [name, version] of Object.entries(fields ?? {})) {
        if (!NPM_NAME.test(name) || typeof version !== 'string') {reportInvalid(`Invalid Bun ${group} entry`); continue;}
        const target = resolve(owner, name);
        if (group === 'peerDependencies' && (!target || byName.has(name))) {continue;}
        byName.set(name, {name, target, scope});
      }
    }
    return [...byName.values()];
  };

  const workspaceOwners = new Map<string, string>();
  for (const pkg of packages.values()) {
    if (pkg.localManifest) {
      const current = workspaceOwners.get(pkg.localManifest);
      if (current === undefined || (bunPackageSegments(pkg.key)?.length ?? 0) < (bunPackageSegments(current)?.length ?? 0)) {
        workspaceOwners.set(pkg.localManifest, pkg.key);
      }
    }
  }
  const roots = Array.from(workspaceRows, ([workspace, fields]) => {
    const ownerManifest = path.posix.join(directory, workspace, 'package.json');
    const owner = workspace ? workspaceOwners.get(ownerManifest) ?? '' : '';
    return {manifest: ownerManifest, edges: edges(fields, owner, true)};
  });
  for (const [pkg, fields] of info) {pkg.edges = edges(fields, pkg.key, false);}
  return {coordinates: emitInventory('npm', file, manifest, packages.values(), roots, errors), errors};
}

interface UvPackage extends LockPackage {
  source: string;
  fields: Record<string, unknown>;
}

function uvSource(value: unknown): string {
  return JSON.stringify(Object.entries(record(value) ?? {}).sort(([left], [right]) => left.localeCompare(right)));
}

function uvDeclaredRequirements(text: string): {name: string; scope: DependencyScope; group: string; specifier: string; conditional: boolean}[] {
  const manifest = parseToml(text);
  const project = record(manifest.project);
  const tools = record(manifest.tool);
  const tool = record(tools?.uv);
  for (const name of ['poetry', 'pdm']) {
    const settings = record(tools?.[name]);
    if (settings?.dependencies !== undefined || Object.values(record(settings?.group) ?? {}).some(
      group => record(group)?.dependencies !== undefined
    )) {throw new UnsupportedLockfile('uv does not validate legacy Poetry or PDM dependency declarations');}
  }
  const requirements: {name: string; scope: DependencyScope; group: string; specifier: string; conditional: boolean}[] = [];
  const read = (values: unknown, scope: DependencyScope, group = ''): void => {
    if (values === undefined) {return;}
    if (!Array.isArray(values)) {throw new Error('Invalid dependency list');}
    for (const value of values as unknown[]) {
      if (typeof record(value)?.['include-group'] === 'string' && scope === 'development') {continue;}
      if (typeof value !== 'string') {throw new Error('Invalid dependency declaration');}
      const [requirement, marker] = value.split(';', 2);
      const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\s*\[[^\]]*\])?\s*(.*)$/.exec(requirement.trim());
      if (!match || !PYPI_NAME.test(match[1])) {throw new Error('Invalid dependency declaration');}
      const [, name, constraint] = match;
      if (constraint.startsWith('@')) {throw new UnsupportedLockfile('uv direct URL requirements are unsupported');}
      const specifier = constraint.replace(/^\((.*)\)$/, '$1').trim();
      if (specifier.length > 512 || (specifier && !validRange(specifier))) {throw new Error('Invalid dependency constraint');}
      requirements.push({name: pythonName(name), scope, group, specifier, conditional: marker !== undefined});
    }
  };
  read(project?.dependencies, 'runtime');
  for (const [extra, list] of Object.entries(record(project?.['optional-dependencies']) ?? {})) {read(list, 'optional', extra);}
  for (const [group, list] of Object.entries(record(manifest['dependency-groups']) ?? {})) {read(list, 'development', group);}
  read(tool?.['dev-dependencies'], 'development', 'dev');
  return requirements;
}

export function inventoryFromUv(
  text: string, file: string, projectFiles: ReadonlySet<string>, readProject: (file: string) => string
): LockInventory {
  const data = parseToml(text);
  if (data.version !== 1 || (data.revision !== undefined &&
      (typeof data.revision !== 'number' || !Number.isInteger(data.revision) || data.revision < 0 || data.revision > 5))) {
    throw new UnsupportedLockfile('Unsupported uv lockfile version or revision');
  }
  if (data.package !== undefined && !Array.isArray(data.package)) {throw new Error('uv package table is invalid');}
  const directory = path.posix.dirname(file);
  const manifest = path.posix.join(directory, 'pyproject.toml');
  const found = new Map<string, UvPackage>();
  const byName = new Map<string, UvPackage[]>();
  const errors: PackageInventoryError[] = [];
  const coveredManifests = new Set<string>();
  const reportInvalid = (message: string): void => {errors.push({file, ecosystem: 'pip', code: 'INVALID_MANIFEST', message});};

  for (const row of data.package ?? []) {
    const fields = record(row);
    const source = record(fields?.source);
    if (!fields || typeof fields.name !== 'string' || !PYPI_NAME.test(fields.name) || !source || Object.keys(source).length !== 1) {
      reportInvalid('Invalid uv package record');
      continue;
    }
    const name = pythonName(fields.name);
    const version = typeof fields.version === 'string' ? fields.version : '';
    const sourceKey = uvSource(source);
    const key = `${name}\0${version}\0${sourceKey}`;
    if (found.has(key)) {reportInvalid(`Duplicate uv package record for ${name}`); continue;}
    const pkg: UvPackage = {key, name, version, source: sourceKey, fields, edges: []};
    found.set(key, pkg);
    const matches = byName.get(name) ?? [];
    matches.push(pkg);
    byName.set(name, matches);

    if (typeof source.registry === 'string' && source.registry) {
      if (version.length > 128 || !PYTHON_VERSION.test(version)) {
        pkg.error = {code: 'UNRESOLVED_VERSION', message: `uv package ${name} has no valid exact registry version`};
      }
      continue;
    }
    const local = source.editable ?? source.virtual ?? source.directory;
    const workspace = typeof local === 'string' ? workspaceDirectory(local) : undefined;
    if (workspace !== undefined) {
      const project = path.posix.join(directory, workspace, 'pyproject.toml');
      if (!workspace || projectFiles.has(project)) {
        pkg.localManifest = project;
        coveredManifests.add(project);
        continue;
      }
    }
    pkg.error = {code: 'UNSUPPORTED_FORMAT', message: `uv package ${name} has no supported registry or repository-local project source`};
  }

  const edges = (rows: unknown, scope?: EdgeScope, requirement = false): Edge[] => {
    if (rows === undefined) {return [];}
    if (!Array.isArray(rows)) {reportInvalid('uv dependency list is invalid'); return [];}
    const result: Edge[] = [];
    for (const raw of rows as unknown[]) {
      const ref = record(raw);
      if (!ref || typeof ref.name !== 'string' || !PYPI_NAME.test(ref.name)) {
        reportInvalid('Invalid uv dependency reference');
        continue;
      }
      const name = pythonName(ref.name);
      const candidates = (byName.get(name) ?? []).filter(pkg =>
        (ref.version === undefined || pkg.version === ref.version) &&
        (ref.source === undefined || pkg.source === uvSource(ref.source))
      );
      const extras = Array.isArray(ref.extra) ? ref.extra.filter((value): value is string => typeof value === 'string') : [];
      // Projectless group requirements have specifiers and markers rather than resolved references.
      // The universal lock records every candidate for those requirements.
      if (candidates.length > 1 && requirement) {
        for (const target of candidates) {result.push({name, target, scope, extras});}
      } else {
        result.push({name, target: candidates.length === 1 ? candidates[0] : undefined, scope, extras});
      }
    }
    return result;
  };

  const grouped = (rows: unknown, scope: EdgeScope, requirement = false): Edge[] =>
    Object.entries(record(rows) ?? {}).flatMap(([group, list]) => edges(list, scope, requirement).map(edge => ({...edge, group})));
  const roots: LockRoot[] = [];
  for (const pkg of found.values()) {
    pkg.edges = edges(pkg.fields.dependencies);
    const optional = record(pkg.fields['optional-dependencies']);
    if (pkg.localManifest) {
      const dev = record(pkg.fields['dev-dependencies']);
      roots.push({manifest: pkg.localManifest, edges: [
        ...pkg.edges,
        ...grouped(optional, 'optional'),
        ...grouped(dev, 'development'),
      ]});
    } else if (optional) {
      pkg.extras = new Map(Object.entries(optional).map(([name, rows]) => [name, edges(rows)]));
    }
  }

  const projectless = record(data.manifest);
  const groupRows = record(projectless?.['dependency-groups']);
  if (projectless?.requirements !== undefined || groupRows) {
    coveredManifests.add(manifest);
    roots.push({manifest, edges: [
      ...edges(projectless?.requirements, undefined, true),
      ...grouped(groupRows, 'development', true),
    ]});
  }
  coveredManifests.add(manifest);
  const directByProject = new Map<string, Map<string, Set<string>>>();
  for (const root of roots) {
    const direct = directByProject.get(root.manifest) ?? new Map<string, Set<string>>();
    for (const edge of root.edges) {
      if (!edge.target) {continue;}
      const key = `${edge.scope ?? 'runtime'}\0${edge.group ?? ''}\0${edge.name}`;
      const versions = direct.get(key) ?? new Set<string>();
      versions.add(edge.target.version);
      direct.set(key, versions);
    }
    directByProject.set(root.manifest, direct);
  }
  for (const project of coveredManifests) {
    if (!projectFiles.has(project)) {continue;}
    try {
      const locked = directByProject.get(project);
      for (const {name, scope, group, specifier, conditional} of uvDeclaredRequirements(readProject(project))) {
        const versions = [...(locked?.get(`${scope}\0${group}\0${name}`) ?? [])];
        const matches = specifier
          ? versions.map(version => satisfies(version, specifier, {prereleases: true}))
          : versions.map(() => true);
        // A conditional pin cannot be tied to a locked marker here, so a mix of satisfying and
        // non-satisfying versions is reported instead of being claimed as complete coverage.
        if (matches.length && matches.every(Boolean)) {continue;}
        errors.push({file: project, ecosystem: 'pip', code: 'UNRESOLVED_VERSION', scope,
          message: conditional && matches.some(Boolean)
            ? `uv.lock resolves ${name} to several versions and its conditional pyproject.toml constraint cannot be matched to one`
            : versions.length
            ? `uv.lock resolution for ${name} does not satisfy its pyproject.toml constraint`
            : `pyproject.toml dependency ${name} is missing from its scope in uv.lock`});
      }
    } catch (error) {
      errors.push({file: project, ecosystem: 'pip', code: error instanceof UnsupportedLockfile ? 'UNSUPPORTED_FORMAT' : 'INVALID_MANIFEST',
        message: error instanceof UnsupportedLockfile ? error.message : 'Unable to validate pyproject.toml dependency declarations against uv.lock'});
    }
  }
  return {coordinates: emitInventory('pip', file, manifest, found.values(), roots, errors), errors, coveredManifests};
}
