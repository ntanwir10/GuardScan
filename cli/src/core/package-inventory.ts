// Reads manifests and lockfiles across ecosystems to list a project's dependencies.
// Shared by the vulnerability, license and SBOM features.
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import yaml from 'js-yaml';
import semver from 'semver';
import {expandGlobPattern, normalizeGlobPatternForPlatform} from './glob-pattern';
import {walkScope} from './scan-ignored-directories';
import {decodeBunLock, inventoryFromBun, inventoryFromUv, UnsupportedLockfile} from './resolved-lockfiles';

export type PackageEcosystem = 'npm' | 'pip' | 'go' | 'ruby' | 'cargo' | 'maven';
export type DependencyScope = 'runtime' | 'development' | 'optional' | 'unknown';

export interface DependencyCoordinate {
  ecosystem: PackageEcosystem;
  osvEcosystem: 'npm' | 'PyPI' | 'Go' | 'RubyGems' | 'crates.io' | 'Maven';
  name: string;
  exactVersion: string;
  scope: DependencyScope;
  direct: boolean;
  manifestPath: string;
  lockfilePath: string;
  dependencyPaths: string[];
  /** Complete immediate-parent identities for graph-capable lockfiles. */
  dependencyParents?: string[];
  /** npm lockfile v2/v3 `hasInstallScript` or pnpm `requiresBuild`; set only when true. */
  installScript?: true;
  /**
   * Every manifest that directly declares this package, set only when the merged `manifestPath`/`scope`
   * alone would hide one (a workspace declaration merged with a transitive or another workspace's record).
   */
  directDeclarations?: Array<{manifestPath: string; scope: DependencyScope}>;
}

export interface PackageInventoryError {
  file: string;
  code: 'INVALID_MANIFEST' | 'UNRESOLVED_VERSION' | 'UNSUPPORTED_FORMAT';
  message: string;
  ecosystem?: PackageEcosystem;
  /** Narrowest dependency scope affected by this error, when it is provable. */
  scope?: DependencyScope;
}

export interface PackageInventory {
  repository: string;
  coordinates: DependencyCoordinate[];
  manifests: string[];
  errors: PackageInventoryError[];
  digest: string;
}

export interface PackageInventoryFilter {
  ecosystems?: PackageEcosystem[];
  scope?: 'all' | 'runtime';
}

interface PackageInventoryCache {
  parsedLockData: Map<string, {data?: Record<string, unknown>; error?: unknown}>;
  yarnWorkspaceDirectories: Map<string, Set<string>>;
}

const MAX_INVENTORY_FILE_BYTES = 32 * 1024 * 1024;
const INVENTORY_READ_CHUNK_BYTES = 64 * 1024;

export function readInventoryText(file: string, options: {maxBytes?: number; noFollow?: boolean} = {}): string {
  const {maxBytes = MAX_INVENTORY_FILE_BYTES, noFollow = false} = options;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) |
    (noFollow ? fs.constants.O_NOFOLLOW || 0 : 0);
  const descriptor = fs.openSync(file, flags);
  try {
    const metadata = fs.fstatSync(descriptor);
    if (!metadata.isFile()) {
      throw new Error(`${path.basename(file)} is not a regular inventory file`);
    }
    if (metadata.size > maxBytes) {
      throw new RangeError(`${path.basename(file)} exceeds the maximum input size of ${maxBytes / 1024 / 1024} MiB`);
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes <= maxBytes) {
      const remaining = maxBytes + 1 - totalBytes;
      const buffer = Buffer.allocUnsafe(Math.min(INVENTORY_READ_CHUNK_BYTES, remaining));
      const bytesRead = fs.readSync(descriptor, buffer, {
        offset: 0,
        length: buffer.length,
        position: totalBytes,
      });
      if (bytesRead === 0) {break;}
      chunks.push(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new RangeError(`${path.basename(file)} exceeds the maximum input size of ${maxBytes / 1024 / 1024} MiB`);
      }
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

function readParsedLockData(file: string, cache: PackageInventoryCache): Record<string, unknown> {
  const cached = cache.parsedLockData.get(file);
  if (cached) {
    if (cached.error !== undefined) {
      throw cached.error instanceof Error ? cached.error : new Error(errorMessage(cached.error));
    }
    return cached.data!;
  }
  try {
    const name = path.basename(file);
    const parsed = name === 'pnpm-lock.yaml' ? asRecord(yaml.load(readInventoryText(file))) : name === 'bun.lock'
      ? decodeBunLock(file, readInventoryText(file, {noFollow: true})) : asRecord(readJson(file));
    if (!parsed) {throw new Error(`${path.basename(file)} root must be an object`);}
    cache.parsedLockData.set(file, {data: parsed});
    return parsed;
  } catch (error: unknown) {
    cache.parsedLockData.set(file, {error});
    throw error;
  }
}

const TARGET_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'package.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'requirements.txt',
  'pyproject.toml',
  'uv.lock',
  'poetry.lock',
  'Pipfile',
  'Pipfile.lock',
  'setup.py',
  'setup.cfg',
  'go.mod',
  'go.work',
  'Cargo.lock',
  'Cargo.toml',
  'Gemfile',
  'Gemfile.lock',
  'pom.xml',
]);

export const IGNORED_DIRS = new Set([
  '.git', '.guardscan', 'node_modules', 'vendor', 'dist', 'build', 'coverage',
  '.venv', 'venv', 'target',
]);

const MAX_DEPENDENCY_PATHS_PER_COORDINATE = 64;

export function isRequirementsInventoryFile(file: string): boolean {
  const basename = path.basename(file).toLowerCase();
  if (/^constraints?(?:[-_.][a-z0-9_.-]+)?\.txt$/.test(basename)) {return false;}
  return /^requirements(?:[-_.][a-z0-9_.-]+)?\.txt$/.test(basename) ||
    (path.basename(path.dirname(file)).toLowerCase() === 'requirements' && basename.endsWith('.txt'));
}

export function isTargetInventoryFile(file: string): boolean {
  return TARGET_FILES.has(path.basename(file)) || isRequirementsInventoryFile(file);
}

function recordDependencyPath<Key>(
  pathsByKey: Map<Key, Set<string>>,
  key: Key,
  dependencyPath: string
): boolean {
  const paths = pathsByKey.get(key) || new Set<string>();
  if (paths.has(dependencyPath) || paths.size >= MAX_DEPENDENCY_PATHS_PER_COORDINATE) {return false;}
  paths.add(dependencyPath);
  pathsByKey.set(key, paths);
  return true;
}

function recordDependencyParent<Key>(
  parentsByKey: Map<Key, Set<string>>,
  key: Key,
  parent: string
): void {
  const parents = parentsByKey.get(key) || new Set<string>();
  parents.add(parent);
  parentsByKey.set(key, parents);
}

function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/') || '.';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function isWithinRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/** `scoped: false` keeps nested repositories and ignored directories, for workspace discovery only. */
function findInventoryFiles(root: string, errors: PackageInventoryError[], scoped = true): string[] {
  const scope = scoped ? walkScope(root) : undefined;
  const files: string[] = [];
  const visit = (directory: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error: unknown) {
      errors.push({
        file: relative(root, directory),
        code: 'INVALID_MANIFEST',
        message: `Unable to read inventory directory: ${errorMessage(error)}`,
      });
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) {continue;}
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        if (!isTargetInventoryFile(absolute)) {continue;}
        try {
          const target = fs.realpathSync(absolute);
          if (!isWithinRoot(root, target)) {
            throw new Error('resolved target is outside the repository');
          }
          if (!fs.statSync(target).isFile()) {
            throw new Error('resolved target is not a file');
          }
          files.push(absolute);
        } catch (error: unknown) {
          errors.push({
            file: relative(root, absolute),
            code: 'INVALID_MANIFEST',
            message: `Unable to resolve symlinked inventory file safely: ${errorMessage(error)}`,
          });
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (!scope?.skipsDirectory(absolute)) {visit(absolute);}
      } else if (entry.isFile() && isTargetInventoryFile(absolute)) {
        files.push(absolute);
      }
    }
  };
  visit(root);
  return files.sort();
}

function addCoordinate(target: DependencyCoordinate[], coordinate: DependencyCoordinate): void {
  if (!coordinate.name || !coordinate.exactVersion) {return;}
  target.push({
    ...coordinate,
    name: coordinate.ecosystem === 'pip' ? coordinate.name.toLowerCase().replace(/[-_.]+/g, '-') : coordinate.name,
    dependencyPaths: [...new Set(coordinate.dependencyPaths)].sort().slice(0, MAX_DEPENDENCY_PATHS_PER_COORDINATE),
    ...(coordinate.dependencyParents !== undefined
      ? {dependencyParents: [...new Set(coordinate.dependencyParents)].sort()}
      : {}),
  });
}

function readJson(file: string): unknown {
  return JSON.parse(readInventoryText(file)) as unknown;
}

function setNpmDirectRequirement<T extends {scope: DependencyScope}>(
  target: Map<string, T>,
  name: string,
  value: T
): void {
  const existing = target.get(name);
  // npm treats optionalDependencies as an override. Runtime declarations take
  // precedence over duplicate devDependencies, regardless of traversal order.
  if (!existing || value.scope === 'optional' ||
      (value.scope === 'runtime' && existing.scope === 'development')) {
    target.set(name, value);
  }
}

function npmDirectDependencyRequirements(
  directory: string
): Map<string, {scope: DependencyScope; requested: string}> {
  const result = new Map<string, {scope: DependencyScope; requested: string}>();
  const manifest = path.join(directory, 'package.json');
  if (!fs.existsSync(manifest)) {return result;}
  try {
    const data = asRecord(readJson(manifest));
    if (!data) {return result;}
    for (const [name, value] of npmManifestDirectRequirements(data)) {
      if (value.requested !== '') {setNpmDirectRequirement(result, name, value);}
    }
  } catch {
    // The lockfile parser reports the actionable error when it is malformed.
  }
  return result;
}

function npmManifestDirectRequirements(
  data: Record<string, unknown>
): Map<string, {scope: DependencyScope; requested: string}> {
  const result = new Map<string, {scope: DependencyScope; requested: string}>();
  const groups: Array<[Record<string, unknown>, DependencyScope]> = [
    [asRecord(data.dependencies) || {}, 'runtime'],
    [asRecord(data.devDependencies) || {}, 'development'],
    [asRecord(data.optionalDependencies) || {}, 'optional'],
  ];
  for (const [dependencies, scope] of groups) {
    for (const [name, requested] of Object.entries(dependencies)) {
      setNpmDirectRequirement(result, name, {scope, requested: typeof requested === 'string' ? requested : ''});
    }
  }
  return result;
}

function npmAliasTarget(requested: string): {name: string; range: string} | undefined {
  const match = requested.match(/^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/);
  return match ? {name: match[1], range: match[2]} : undefined;
}

function npmRequestMatchesVersion(requested: string, exactVersion: string): boolean {
  const registryRange = npmAliasTarget(requested)?.range || requested.replace(/^npm:/, '');
  const range = semver.validRange(registryRange, { loose: true });
  return range !== null && semver.satisfies(exactVersion, range, { loose: true });
}

function npmRequestedPackageName(installName: string, requested: string): string {
  return npmAliasTarget(requested)?.name || installName;
}

function yarnDescriptorMatchesRequest(
  descriptor: string,
  packageName: string,
  requested: string
): boolean {
  if (!descriptor.startsWith(`${packageName}@`)) {return false;}
  const selector = descriptor.slice(packageName.length + 1);
  return selector === requested || selector === `npm:${requested}`;
}

function unsupportedYarnDescriptor(descriptors: string[], packageName: string): string | undefined {
  const unsupportedProtocol = /^(?:git(?:\+[^:]+)?|github|gitlab|bitbucket|https?|file|link|portal|patch):/i;
  for (const descriptor of descriptors) {
    if (!descriptor.startsWith(`${packageName}@`)) {continue;}
    const selector = descriptor.slice(packageName.length + 1);
    if (unsupportedProtocol.test(selector)) {return selector;}
  }
  return undefined;
}

function isYarnWorkspaceDescriptor(descriptor: string, packageName: string): boolean {
  return descriptor.startsWith(`${packageName}@`) &&
    /^workspace:/i.test(descriptor.slice(packageName.length + 1));
}

function isYarnWorkspaceResolution(value: string): boolean {
  return /^(?:@[^/\s]+\/[^@\s]+|[^@\s]+)@workspace:/i.test(value.trim());
}

function unsupportedYarnResolution(value: string): string | undefined {
  const resolution = value.trim();
  const registryLocator = /^(?:@[^/\s]+\/[^@\s]+|[^@\s]+)@(?:npm:|virtual:[^#\s]+#npm:)/i;
  if (registryLocator.test(resolution) || /^npm:/i.test(resolution)) {return undefined;}
  return unsupportedNpmSource({resolved: resolution});
}

function yarnWorkspacePatterns(data: Record<string, unknown>): string[] {
  const workspaces = Array.isArray(data.workspaces)
    ? data.workspaces
    : asRecord(data.workspaces)?.packages;
  return Array.isArray(workspaces) ? workspaces.filter((value): value is string => typeof value === 'string') : [];
}

function yarnWorkspacePatternMatches(pattern: string, directory: string): boolean {
  const normalizedPattern = normalizeGlobPatternForPlatform(pattern)
    .replace(/^\.\//, '').replace(/\/$/, '');
  const normalizedDirectory = directory.replace(/\\/g, '/').replace(/\/$/, '');
  return expandGlobPattern(normalizedPattern).some(expanded => {
    let expression = '';
    for (let index = 0; index < expanded.length; index++) {
      const character = expanded[index];
      if (character === '\\' && index + 1 < expanded.length) {
        expression += expanded[++index].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      } else if (character === '*') {
        if (expanded[index + 1] === '*') {
          if ((index === 0 || expanded[index - 1] === '/') && expanded[index + 2] === '/') {
            expression += '(?:[^/]+/)*';
            index += 2;
          } else {expression += '.*'; index++;}
        }
        else {expression += '[^/]*';}
      } else {
        expression += character.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      }
    }
    return new RegExp(`^${expression}$`).test(normalizedDirectory);
  });
}

function yarnWorkspaceManifestDirectories(
  root: string,
  lockDirectory: string,
  cache?: PackageInventoryCache
): Set<string> {
  const lockPath = path.join(lockDirectory, 'yarn.lock');
  const cached = cache?.yarnWorkspaceDirectories.get(lockPath);
  if (cached) {return cached;}
  const remember = (directories: Set<string>): Set<string> => {
    cache?.yarnWorkspaceDirectories.set(lockPath, directories);
    return directories;
  };
  const manifest = path.join(lockDirectory, 'package.json');
  if (!fs.existsSync(manifest)) {return remember(new Set());}
  try {
    const data = asRecord(readJson(manifest));
    if (!data) {return remember(new Set());}
    const patterns = yarnWorkspacePatterns(data);
    const directories = new Set<string>();
    // A workspace member is part of this lockfile's install even when it is a submodule or ignored checkout.
    for (const file of findInventoryFiles(root, [], false).filter(candidate => path.basename(candidate) === 'package.json')) {
      const directory = path.relative(lockDirectory, path.dirname(file)).split(path.sep).join('/');
      if (directory && !directory.startsWith('../') && patterns.some(pattern => yarnWorkspacePatternMatches(pattern, directory))) {
        directories.add(directory);
      }
    }
    return remember(directories);
  } catch {
    return remember(new Set());
  }
}

function yarnWorkspaceDirectDependencies(
  root: string,
  lockDirectory: string,
  cache?: PackageInventoryCache
): Array<{name: string; scope: DependencyScope; requested: string; manifestPath: string}> {
  const workspaceDirectories = yarnWorkspaceManifestDirectories(root, lockDirectory, cache);
  const result: Array<{name: string; scope: DependencyScope; requested: string; manifestPath: string}> = [];
  for (const directory of workspaceDirectories) {
    const manifest = path.join(lockDirectory, directory, 'package.json');
    const direct = npmDirectDependencyRequirements(path.dirname(manifest));
    for (const [name, value] of direct) {
      result.push({name, ...value, manifestPath: relative(root, manifest)});
    }
  }
  return result;
}

function splitYarnDescriptors(header: string): string[] {
  const descriptors: string[] = [];
  let start = 0;
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let index = 0; index <= header.length; index++) {
    const character = header[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\' && quote) {
      escaped = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = quote === character ? undefined : quote || character;
      continue;
    }
    if ((character === ',' && !quote) || index === header.length) {
      descriptors.push(header.slice(start, index).trim().replace(/^['"]|['"]$/g, ''));
      start = index + 1;
    }
  }
  return descriptors.filter(Boolean);
}

function packageNameFromNodeModulesPath(packagePath: string): string | undefined {
  const match = packagePath.replace(/\\/g, '/').match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/);
  return match?.[1];
}

function isRootNpmInstallPath(packagePath: string, name: string): boolean {
  return packagePath.replace(/\\/g, '/') === `node_modules/${name}`;
}

function unsupportedNpmSource(value: Record<string, unknown>): string | undefined {
  if (value.link === true) {return 'link';}
  if (typeof value.resolved !== 'string' || !value.resolved.trim()) {return undefined;}
  const resolved = value.resolved.trim();
  if (/^npm:/i.test(resolved)) {return undefined;}
  if (/^https?:\/\//i.test(resolved)) {
    try {
      const url = new URL(resolved);
      if (/\/-\/[^/]+\.tgz$/i.test(url.pathname)) {return undefined;}
    } catch {
      // The unsupported source is reported below.
    }
  }
  return resolved;
}

function npmWorkspacePackagePaths(
  lockDirectory: string,
  lockPackages: Record<string, unknown>
): Set<string> {
  let patterns = yarnWorkspacePatterns(asRecord(lockPackages['']) || {});
  if (patterns.length === 0) {
    try {
      patterns = yarnWorkspacePatterns(asRecord(readJson(path.join(lockDirectory, 'package.json'))) || {});
    } catch {
      return new Set();
    }
  }
  return new Set(Object.keys(lockPackages).filter(packagePath =>
    packagePath !== '' &&
    !packagePath.startsWith('node_modules/') &&
    !packagePath.includes('/node_modules/') &&
    patterns.some(pattern => yarnWorkspacePatternMatches(pattern, packagePath.replace(/\\/g, '/')))
  ));
}

function isNpmWorkspaceLink(
  value: Record<string, unknown>,
  workspacePackagePaths: ReadonlySet<string>,
  lockPackages: Record<string, unknown>
): boolean {
  if (value.link !== true || typeof value.resolved !== 'string') {return false;}
  const target = path.posix.normalize(value.resolved.trim().replace(/\\/g, '/').replace(/^\.\//, ''));
  return target !== '' && target !== '.' && !target.startsWith('../') && !path.posix.isAbsolute(target) &&
    workspacePackagePaths.has(target) && asRecord(lockPackages[target]) !== undefined;
}

function parseNpmLock(
  root: string,
  file: string,
  coordinates: DependencyCoordinate[],
  errors: PackageInventoryError[],
  cache: PackageInventoryCache
): void {
  const rel = relative(root, file);
  const manifest = relative(root, path.join(path.dirname(file), 'package.json'));
  try {
    const data = readParsedLockData(file, cache);
    const direct = npmDirectDependencyRequirements(path.dirname(file));
    const rootManifest = relative(root, path.join(path.dirname(file), 'package.json'));
    type DirectDependency = {scope: DependencyScope; manifestPath: string; requested: string};
    const directByWorkspace = new Map<string, Map<string, DirectDependency>>();
    const workspaceDirect: Array<DirectDependency & {name: string}> = [];
    const scopeGroups: Array<[string, DependencyScope]> = [
      ['dependencies', 'runtime'],
      ['devDependencies', 'development'],
      ['optionalDependencies', 'optional'],
    ];
    const lockPackages = asRecord(data.packages);
    const workspacePackagePaths = lockPackages
      ? npmWorkspacePackagePaths(path.dirname(file), lockPackages)
      : new Set<string>();
    for (const [packagePath, packageValue] of Object.entries(lockPackages || {})) {
      if (!packagePath || packagePath.startsWith('node_modules/') || packagePath.includes('/node_modules/')) {continue;}
      const packageRecord = asRecord(packageValue);
      if (!packageRecord) {continue;}
      const manifestPath = relative(root, path.join(path.dirname(file), packagePath, 'package.json'));
      const workspace = new Map<string, DirectDependency>();
      for (const [group, scope] of scopeGroups) {
        const dependencies = asRecord(packageRecord[group]);
        for (const [name, requested] of Object.entries(dependencies || {})) {
          if (typeof requested !== 'string') {continue;}
          const value = {scope, manifestPath, requested};
          setNpmDirectRequirement(workspace, name, value);
        }
      }
      if (workspace.size > 0) {
        directByWorkspace.set(packagePath, workspace);
        for (const [name, value] of workspace) {workspaceDirect.push({name, ...value});}
      }
    }
    const scopeRank: Record<DependencyScope, number> = {unknown: 0, development: 1, optional: 2, runtime: 3};
    const workspaceDirectFor = (
      packagePath: string,
      installName: string,
      resolvedName: string,
      version: string
    ): DirectDependency[] => {
      const normalizedPath = packagePath.replace(/\\/g, '/');
      const candidates = [...directByWorkspace.entries()]
        .filter(([workspacePath]) => normalizedPath === `${workspacePath}/node_modules/${installName}`)
        .map(([, values]) => values.get(installName))
        .filter((value): value is DirectDependency =>
          value !== undefined &&
          npmRequestedPackageName(installName, value.requested) === resolvedName &&
          npmRequestMatchesVersion(value.requested, version)
        );
      return candidates.sort((left, right) =>
        scopeRank[right.scope] - scopeRank[left.scope] || left.manifestPath.localeCompare(right.manifestPath)
      );
    };
    const rootDirectFor = (installName: string, resolvedName: string, version: string): DirectDependency[] => {
      const rootDependency = direct.get(installName);
      const candidates: DirectDependency[] = workspaceDirect.filter(value =>
        value.name === installName &&
        npmRequestedPackageName(installName, value.requested) === resolvedName &&
        npmRequestMatchesVersion(value.requested, version)
      );
      if (rootDependency &&
        npmRequestedPackageName(installName, rootDependency.requested) === resolvedName &&
        npmRequestMatchesVersion(rootDependency.requested, version)) {
        candidates.push({...rootDependency, manifestPath: rootManifest});
      }
      return candidates.sort((left, right) =>
        scopeRank[right.scope] - scopeRank[left.scope] || left.manifestPath.localeCompare(right.manifestPath)
      );
    };
    if (lockPackages) {
      type NpmNode = {
        packagePath: string;
        installName: string;
        name: string;
        version: string;
        value: Record<string, unknown>;
        directInfos: DirectDependency[];
      };
      const nodes = new Map<string, NpmNode>();
      for (const [packagePath, packageValue] of Object.entries(lockPackages)) {
        if (!packagePath) {continue;}
        const normalizedPackagePath = packagePath.replace(/\\/g, '/');
        if (!/(?:^|\/)node_modules\//.test(normalizedPackagePath)) {continue;}
        const value = asRecord(packageValue);
        if (!value) {continue;}
        if (isNpmWorkspaceLink(value, workspacePackagePaths, lockPackages)) {continue;}
        const unsupportedSource = unsupportedNpmSource(value);
        if (unsupportedSource) {
          errors.push({
            file: rel,
            code: 'UNSUPPORTED_FORMAT',
            message: `npm package ${packagePath} uses unsupported source: ${excerpt(unsupportedSource)}`,
          });
          continue;
        }
        const installName = packageNameFromNodeModulesPath(packagePath);
        const rawName = value.name;
        const name = typeof rawName === 'string' ? rawName : installName;
        const version = typeof value.version === 'string' ? value.version : '';
        if (!name || !installName) {
          errors.push({
            file: rel,
            code: 'UNSUPPORTED_FORMAT',
            message: `npm package ${packagePath} has no resolvable package name`,
          });
          continue;
        }
        if (!semver.valid(version, { loose: true })) {
          errors.push({
            file: rel,
            code: 'UNRESOLVED_VERSION',
            message: `npm package ${packagePath} has no valid exact version${version ? `: ${excerpt(version)}` : ''}`,
          });
          continue;
        }
        const directInfos = isRootNpmInstallPath(packagePath, installName)
          ? rootDirectFor(installName, name, version)
          : workspaceDirectFor(packagePath, installName, name, version);
        nodes.set(normalizedPackagePath, {
          packagePath: normalizedPackagePath,
          installName,
          name,
          version,
          value,
          directInfos,
        });
      }

      const resolveInstalledNode = (parentPath: string, installName: string): NpmNode | 'workspace' | undefined => {
        let directory: string | undefined = parentPath;
        while (directory !== undefined) {
          const candidate = directory
            ? `${directory}/node_modules/${installName}`
            : `node_modules/${installName}`;
          const resolved = nodes.get(path.posix.normalize(candidate));
          if (resolved) {return resolved;}
          const record = asRecord(lockPackages[path.posix.normalize(candidate)]);
          if (record && isNpmWorkspaceLink(record, workspacePackagePaths, lockPackages)) {return 'workspace';}
          if (!directory) {return undefined;}
          const parent = path.posix.dirname(directory);
          directory = parent === '.' || parent === directory ? '' : parent;
        }
        return undefined;
      };
      const pathsByNode = new Map<string, Set<string>>();
      const parentsByNode = new Map<string, Set<string>>();
      const scopeByNode = new Map<string, DependencyScope>();
      const missingEdges = new Set<string>();
      const identity = (node: NpmNode): string => `${node.name}@${node.version}`;
      const visit = (node: NpmNode, currentPath: string, stack: Set<string>, rootScope: DependencyScope): void => {
        const existingScope = scopeByNode.get(node.packagePath) || 'unknown';
        const scopeIncreased = scopeRank[rootScope] > scopeRank[existingScope];
        if (scopeIncreased) {scopeByNode.set(node.packagePath, rootScope);}
        if (!recordDependencyPath(pathsByNode, node.packagePath, currentPath) && !scopeIncreased) {return;}
        if (stack.has(node.packagePath)) {return;}
        const nextStack = new Set(stack).add(node.packagePath);
        const requiredDependencies = new Set(Object.keys(asRecord(node.value.dependencies) || {}));
        const optionalDependencies = new Set(Object.keys(asRecord(node.value.optionalDependencies) || {}));
        const peerDependencies = new Set(Object.keys(asRecord(node.value.peerDependencies) || {}));
        const peerMetadata = asRecord(node.value.peerDependenciesMeta) || {};
        for (const dependencyName of [
          ...new Set([...requiredDependencies, ...optionalDependencies, ...peerDependencies]),
        ].sort()) {
          const peerOnly = peerDependencies.has(dependencyName) &&
            !requiredDependencies.has(dependencyName) && !optionalDependencies.has(dependencyName);
          const optionalPeer = asRecord(peerMetadata[dependencyName])?.optional === true;
          const edgeScope = optionalDependencies.has(dependencyName) || (peerOnly && optionalPeer)
            ? 'optional'
            : rootScope;
          const child = resolveInstalledNode(node.packagePath, dependencyName);
          if (child === 'workspace') {
            // Each workspace's registry dependencies are independently seeded
            // from its dependency declarations above.
            continue;
          } else if (child) {
            recordDependencyParent(parentsByNode, child.packagePath, identity(node));
            visit(child, `${currentPath} > ${identity(child)}`, nextStack, edgeScope);
          } else if (peerOnly) {
            // Peers can legitimately be supplied outside this lockfile. Traverse
            // resolvable peers, but do not turn an absent peer into lock corruption.
            continue;
          } else {
            const missingKey = `${node.packagePath}\0${dependencyName}\0${edgeScope}`;
            if (!missingEdges.has(missingKey)) {
              missingEdges.add(missingKey);
              errors.push({
                file: rel,
                code: 'INVALID_MANIFEST',
                message: `npm lockfile is missing a reachable package record for ${dependencyName} referenced by ${identity(node)}`,
                scope: edgeScope,
              });
            }
          }
        }
      };
      for (const node of nodes.values()) {
        for (const direct of node.directInfos) {
          visit(node, identity(node), new Set(), direct.scope);
        }
      }
      for (const node of nodes.values()) {
        const directInfos: Array<DirectDependency | undefined> = node.directInfos.length > 0
          ? node.directInfos
          : [undefined];
        for (const directInfo of directInfos) {
          addCoordinate(coordinates, {
            ecosystem: 'npm', osvEcosystem: 'npm', name: node.name, exactVersion: node.version,
            scope: directInfo?.scope || scopeByNode.get(node.packagePath) ||
              (node.value.optional === true ? 'optional' : node.value.dev === true ? 'development' : 'runtime'),
            direct: directInfo !== undefined,
            manifestPath: directInfo?.manifestPath || manifest,
            lockfilePath: rel,
            dependencyPaths: pathsByNode.get(node.packagePath)
              ? [...pathsByNode.get(node.packagePath)!].sort()
              : [node.packagePath],
            dependencyParents: [...(parentsByNode.get(node.packagePath) || [])].sort(),
            ...(node.value.hasInstallScript === true ? {installScript: true as const} : {}),
          });
        }
      }
      return;
    }

    const rootDependencies = asRecord(data.dependencies);
    if (!rootDependencies) {
      errors.push({ file: rel, code: 'UNSUPPORTED_FORMAT', message: 'npm lockfile does not contain packages or dependencies' });
      return;
    }
    type LegacyNpmNode = {
      packagePath: string;
      name: string;
      version: string;
      value: Record<string, unknown>;
      directDependency?: {scope: DependencyScope; requested: string};
    };
    const nodes = new Map<string, LegacyNpmNode>();
    const packageRecordPaths = new Set<string>();
    const collectNodes = (
      dependencies: Record<string, unknown>,
      parentPackagePath: string,
      nameChain: string[]
    ): void => {
      for (const [installName, dependencyValue] of Object.entries(dependencies)) {
        const value = asRecord(dependencyValue);
        if (!value) {continue;}
        const displayPath = [...nameChain, installName];
        const packagePath = parentPackagePath
          ? `${parentPackagePath}/node_modules/${installName}`
          : `node_modules/${installName}`;
        packageRecordPaths.add(packagePath);
        const unsupportedSource = unsupportedNpmSource(value);
        if (unsupportedSource) {
          errors.push({
            file: rel,
            code: 'UNSUPPORTED_FORMAT',
            message: `npm package ${displayPath.join(' > ')} uses unsupported source: ${excerpt(unsupportedSource)}`,
          });
        }
        const version = typeof value.version === 'string' ? value.version : '';
        const directRequirement = parentPackagePath === '' ? direct.get(installName) : undefined;
        const directDependency = directRequirement && npmRequestMatchesVersion(directRequirement.requested, version)
          ? directRequirement
          : undefined;
        if (!unsupportedSource && !semver.valid(version, {loose: true})) {
          errors.push({
            file: rel,
            code: 'UNRESOLVED_VERSION',
            message: `npm package ${displayPath.join(' > ')} has no valid exact version${version ? `: ${excerpt(version)}` : ''}`,
          });
        }
        if (!unsupportedSource && semver.valid(version, {loose: true})) {
          nodes.set(packagePath, {
            packagePath,
            name: typeof value.name === 'string' ? value.name : installName,
            version,
            value,
            ...(directDependency ? {directDependency} : {}),
          });
        }
        const nestedDependencies = asRecord(value.dependencies);
        if (nestedDependencies) {collectNodes(nestedDependencies, packagePath, displayPath);}
      }
    };
    collectNodes(rootDependencies, '', []);

    const resolveReachablePackageRecord = (
      parent: LegacyNpmNode,
      installName: string
    ): {exists: boolean; node?: LegacyNpmNode} => {
      let directory = parent.packagePath;
      for (;;) {
        const candidatePath = path.posix.normalize(
          directory ? `${directory}/node_modules/${installName}` : `node_modules/${installName}`
        );
        if (packageRecordPaths.has(candidatePath)) {
          const node = nodes.get(candidatePath);
          return node ? {exists: true, node} : {exists: true};
        }
        if (!directory) {return {exists: false};}
        const marker = directory.lastIndexOf('/node_modules/');
        directory = marker >= 0 ? directory.slice(0, marker) : '';
      }
    };
    const pathsByNode = new Map<string, Set<string>>();
    const parentsByNode = new Map<string, Set<string>>();
    const scopeByNode = new Map<string, DependencyScope>();
    const missingEdges = new Set<string>();
    const identity = (node: LegacyNpmNode): string => `${node.name}@${node.version}`;
    const visit = (
      node: LegacyNpmNode,
      currentPath: string,
      stack: Set<string>,
      rootScope: DependencyScope
    ): void => {
      const existingScope = scopeByNode.get(node.packagePath) || 'unknown';
      const scopeIncreased = scopeRank[rootScope] > scopeRank[existingScope];
      if (scopeIncreased) {scopeByNode.set(node.packagePath, rootScope);}
      if (!recordDependencyPath(pathsByNode, node.packagePath, currentPath) && !scopeIncreased) {return;}
      if (stack.has(node.packagePath)) {return;}
      const nextStack = new Set(stack).add(node.packagePath);
      const requires = asRecord(node.value.requires) || {};
      const nested = asRecord(node.value.dependencies) || {};
      for (const dependencyName of [...new Set([...Object.keys(requires), ...Object.keys(nested)])].sort()) {
        const requestedValue = requires[dependencyName];
        const nestedRecord = asRecord(nested[dependencyName]);
        const requested = typeof requestedValue === 'string'
          ? requestedValue
          : typeof nestedRecord?.version === 'string' ? nestedRecord.version : '*';
        const resolution = resolveReachablePackageRecord(node, dependencyName);
        const child = resolution.node && npmRequestMatchesVersion(requested, resolution.node.version)
          ? resolution.node
          : undefined;
        const edgeScope: DependencyScope = nestedRecord?.optional === true || child?.value.optional === true
          ? 'optional'
          : rootScope;
        if (child) {
          recordDependencyParent(parentsByNode, child.packagePath, identity(node));
          visit(child, `${currentPath} > ${identity(child)}`, nextStack, edgeScope);
        } else if (resolution.exists && !resolution.node) {
          // A malformed or unsupported reachable record already emitted the
          // more precise fail-closed diagnostic while the tree was collected.
        } else {
          const edge = `${node.packagePath}\0${dependencyName}\0${requested}\0${edgeScope}`;
          if (missingEdges.has(edge)) {continue;}
          missingEdges.add(edge);
          errors.push({
            file: rel,
            code: 'INVALID_MANIFEST',
            message: `npm v1 requires ${dependencyName} ${requested} from ${identity(node)} but no matching package record is reachable`,
            scope: edgeScope,
          });
        }
      }
    };
    for (const node of nodes.values()) {
      if (node.directDependency) {visit(node, identity(node), new Set(), node.directDependency.scope);}
    }
    for (const node of nodes.values()) {
      addCoordinate(coordinates, {
        ecosystem: 'npm', osvEcosystem: 'npm', name: node.name, exactVersion: node.version,
        scope: node.directDependency?.scope || scopeByNode.get(node.packagePath) ||
          (node.value.optional === true ? 'optional' : node.value.dev === true ? 'development' : 'runtime'),
        direct: node.directDependency !== undefined,
        manifestPath: manifest,
        lockfilePath: rel,
        dependencyPaths: [...(pathsByNode.get(node.packagePath) || [node.packagePath])].sort(),
        dependencyParents: [...(parentsByNode.get(node.packagePath) || [])].sort(),
      });
    }
  } catch (error: unknown) {
    errors.push({ file: rel, code: 'INVALID_MANIFEST', message: `Unable to parse npm lockfile: ${errorMessage(error)}` });
  }
}

function firstPartyWorkspacePackages(
  root: string,
  lockPath: string,
  cache: PackageInventoryCache
): Map<string, string | undefined> {
  const lockDirectory = path.dirname(lockPath);
  const lockName = path.basename(lockPath);
  const manifestDirectories = new Set<string>();
  try {
    if (lockName === 'yarn.lock') {
      for (const directory of yarnWorkspaceManifestDirectories(root, lockDirectory, cache)) {
        manifestDirectories.add(directory);
      }
    } else {
      const data = readParsedLockData(lockPath, cache);
      if (lockName === 'pnpm-lock.yaml') {
        for (const importer of Object.keys(asRecord(data?.importers) || {})) {
          manifestDirectories.add(importer === '.' ? '' : importer);
        }
      } else {
        for (const packagePath of Object.keys(asRecord(data?.packages) || {})) {
          if (!packagePath.includes('node_modules')) {manifestDirectories.add(packagePath);}
        }
      }
    }
  } catch {
    return new Map();
  }
  const packages = new Map<string, string | undefined>();
  for (const directory of manifestDirectories) {
    const manifest = path.resolve(lockDirectory, directory, 'package.json');
    if (!isWithinRoot(root, manifest) || !fs.existsSync(manifest)) {continue;}
    try {
      const data = asRecord(readJson(manifest));
      const name = data?.name;
      const version = data?.version;
      if (typeof name === 'string' && name) {
        packages.set(name, typeof version === 'string' ? version : undefined);
      }
    } catch {
      // The package manifest validation path reports malformed JSON.
    }
  }
  return packages;
}

function parseExactPackageJson(
  root: string,
  file: string,
  coordinates: DependencyCoordinate[],
  errors: PackageInventoryError[],
  workspacePackagesByLock: Map<string, Map<string, string | undefined>>,
  cache: PackageInventoryCache
): void {
  const directory = path.dirname(file);
  let lockDirectory = directory;
  let coveringLock: string | undefined;
  while (isWithinRoot(root, lockDirectory)) {
    const lockNames = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
    const lockName = lockNames.find(name => isManifestCoveredByLock(directory, lockDirectory, name, cache));
    if (lockName) {
      coveringLock = path.join(lockDirectory, lockName);
      break;
    }
    if (lockDirectory === root) {break;}
    lockDirectory = path.dirname(lockDirectory);
  }
  const rel = relative(root, file);
  try {
    const data = asRecord(readJson(file));
    if (!data) {throw new Error('package.json root must be a JSON object');}
    const directRequirements = npmManifestDirectRequirements(data);
    if (coveringLock) {
      const lockfilePath = relative(root, coveringLock);
      if (path.basename(coveringLock) === 'bun.lockb') {return;}
      if (path.basename(coveringLock) === 'bun.lock') {
        let lock: Record<string, unknown>;
        try {lock = readParsedLockData(coveringLock, cache);} catch {return;}
        if (typeof lock.lockfileVersion !== 'number' || ![0, 1, 2].includes(lock.lockfileVersion)) {return;}
        const workspaceDirectory = path.relative(path.dirname(coveringLock), directory).split(path.sep).join('/');
        const workspace = asRecord(asRecord(lock.workspaces)?.[workspaceDirectory]);
        const locked = npmManifestDirectRequirements(workspace ?? {});
        for (const [name, declaration] of directRequirements) {
          const existing = locked.get(name);
          if (!declaration.requested || declaration.requested !== existing?.requested || declaration.scope !== existing.scope) {
            errors.push({file: rel, code: 'UNRESOLVED_VERSION', scope: declaration.scope,
              message: `A package.json dependency declaration is missing or differs in ${lockfilePath}`});
          }
        }
        return;
      }
      let workspacePackages = workspacePackagesByLock.get(coveringLock);
      if (!workspacePackages) {
        workspacePackages = firstPartyWorkspacePackages(root, coveringLock, cache);
        workspacePackagesByLock.set(coveringLock, workspacePackages);
      }
      for (const [installName, {scope, requested}] of directRequirements) {
        const packageName = npmRequestedPackageName(installName, requested);
        const workspaceVersion = workspacePackages.get(installName);
        const firstPartyWorkspace = !npmAliasTarget(requested) && workspacePackages.has(installName) &&
          (requested.startsWith('workspace:') ||
            (workspaceVersion !== undefined && npmRequestMatchesVersion(requested, workspaceVersion)));
        const covered = requested !== '' && (
          firstPartyWorkspace ||
          coordinates.some(coordinate =>
            coordinate.ecosystem === 'npm' &&
            coordinate.lockfilePath === lockfilePath &&
            coordinate.manifestPath === rel &&
            coordinate.direct &&
            coordinate.name === packageName &&
            npmRequestMatchesVersion(requested, coordinate.exactVersion)
          )
        );
        const lockAlreadyReported = errors.some(error =>
          error.file === lockfilePath && error.message.includes(installName)
        );
        if (!covered && !lockAlreadyReported) {
          errors.push({
            file: rel,
            code: 'UNRESOLVED_VERSION',
            message: `${installName} requirement ${requested || '<invalid>'} is not satisfied by ${path.basename(coveringLock)}`,
            scope,
          });
        }
      }
      return;
    }
    let hasDependencies = false;
    let locklessCoverageScope: DependencyScope = 'development';
    for (const [name, {scope, requested}] of directRequirements) {
      hasDependencies = true;
      if (scope === 'runtime' || (scope === 'optional' && locklessCoverageScope === 'development')) {
        locklessCoverageScope = scope;
      }
      const version = semver.valid(requested.replace(/^=/, ''), { loose: true });
      if (!version) {
        errors.push({
          file: rel,
          code: 'UNRESOLVED_VERSION',
          message: `${name} is not pinned to an exact npm version`,
          scope,
        });
        continue;
      }
      addCoordinate(coordinates, {
        ecosystem: 'npm', osvEcosystem: 'npm', name, exactVersion: version,
        scope, direct: true, manifestPath: rel, lockfilePath: rel, dependencyPaths: [name],
      });
    }
    if (hasDependencies) {
      errors.push({
        file: rel,
        code: 'UNSUPPORTED_FORMAT',
        message: 'npm dependency inventory is lockless; transitive coverage is incomplete',
        scope: locklessCoverageScope,
      });
    }
  } catch (error: unknown) {
    errors.push({ file: rel, code: 'INVALID_MANIFEST', message: `Unable to parse package.json: ${errorMessage(error)}` });
  }
}

function isManifestCoveredByLock(
  manifestDirectory: string,
  lockDirectory: string,
  lockName: string,
  cache: PackageInventoryCache
): boolean {
  const lockPath = path.join(lockDirectory, lockName);
  if (!fs.existsSync(lockPath)) {return false;}
  if (manifestDirectory === lockDirectory) {return true;}
  const relativeDirectory = relative(lockDirectory, manifestDirectory);
  if (!relativeDirectory || relativeDirectory === '..' || relativeDirectory.startsWith('../')) {return false;}
  if (lockName === 'bun.lockb') {return false;}
  if (lockName === 'yarn.lock') {
    return yarnWorkspaceManifestDirectories(lockDirectory, lockDirectory, cache).has(relativeDirectory);
  }
  try {
    const data = readParsedLockData(lockPath, cache);
    if (lockName === 'bun.lock') {
      return Object.prototype.hasOwnProperty.call(asRecord(data.workspaces) ?? {}, relativeDirectory);
    }
    const importers = asRecord(data?.importers);
    if (importers && Object.prototype.hasOwnProperty.call(importers, relativeDirectory)) {return true;}
    const packages = asRecord(data?.packages);
    return packages !== undefined && Object.prototype.hasOwnProperty.call(packages, relativeDirectory);
  } catch {
    return false;
  }
}

function parsePnpmLock(
  root: string,
  file: string,
  coordinates: DependencyCoordinate[],
  errors: PackageInventoryError[],
  cache: PackageInventoryCache
): void {
  const rel = relative(root, file);
  try {
    const data = readParsedLockData(file, cache);
    const parsedImporters = asRecord(data?.importers);
    const legacyRootImporter = Object.fromEntries(
      ['dependencies', 'devDependencies', 'optionalDependencies']
        .map(group => [group, asRecord(data?.[group])] as const)
        .filter((entry): entry is readonly [string, Record<string, unknown>] => entry[1] !== undefined)
    );
    const importers = parsedImporters && Object.keys(parsedImporters).length > 0
      ? parsedImporters
      : Object.keys(legacyRootImporter).length > 0
        ? {'.': legacyRootImporter}
        : {};
    const validatedWorkspaceTarget = (
      baseDirectory: string,
      dependencyName: string,
      resolution: string
    ): boolean => {
      if (!/^link:/i.test(resolution)) {return false;}
      const targetDirectory = path.resolve(baseDirectory, resolution.slice('link:'.length));
      if (!isWithinRoot(root, targetDirectory)) {return false;}
      const targetImporter = relative(path.dirname(file), targetDirectory) || '.';
      if (!Object.prototype.hasOwnProperty.call(importers, targetImporter)) {return false;}
      const targetManifest = path.join(targetDirectory, 'package.json');
      if (!fs.existsSync(targetManifest)) {return false;}
      try {
        return asRecord(readJson(targetManifest))?.name === dependencyName;
      } catch {
        return false;
      }
    };
    const validatedWorkspaceLink = (
      importerPath: string,
      dependencyName: string,
      specifier: string,
      resolution: string
    ): boolean => {
      if (!/^workspace:/i.test(specifier)) {return false;}
      const importerDirectory = path.resolve(path.dirname(file), importerPath === '.' ? '' : importerPath);
      return validatedWorkspaceTarget(importerDirectory, dependencyName, resolution);
    };
    const parseVersion = (rawLocator: string): string | undefined => {
      const withoutPeerGroup = rawLocator.replace(/^\//, '').split('(')[0];
      const legacyPeerSeparator = withoutPeerGroup.indexOf('_');
      const candidate = legacyPeerSeparator < 0
        ? withoutPeerGroup
        : withoutPeerGroup.slice(0, legacyPeerSeparator);
      return semver.valid(candidate, {loose: true}) || undefined;
    };
    const parseNodeKey = (rawKey: string): {name: string; version: string} | undefined => {
      const key = rawKey.replace(/^\//, '').split('(')[0];
      const match = key.match(/^(@[^/]+\/[^@/]+)@([^/]+)$/) || key.match(/^(@[^/]+\/[^/]+)\/([^/]+)$/)
        || key.match(/^([^@/][^/]*)\/([^/]+)$/) || key.match(/^([^@/][^@]*?)@([^/]+)$/);
      const version = match ? parseVersion(match[2]) : undefined;
      return match && version ? {name: match[1], version} : undefined;
    };
    const peerContext = (locator: string, version: string): string => {
      const versionStart = locator.lastIndexOf(version);
      if (versionStart < 0) {return '';}
      const suffix = locator.slice(versionStart + version.length);
      return suffix.startsWith('(') || suffix.startsWith('_') ? suffix : '';
    };
    const nodeIdentity = (name: string, version: string, locator: string): string =>
      `${name}\0${version}\0${peerContext(locator, version)}`;
    type PnpmDirectDependency = {
      scope: DependencyScope;
      manifestPath: string;
      dependencyPaths: string[];
    };
    const directDependencies = new Map<string, PnpmDirectDependency[]>();
    const scopeRank: Record<DependencyScope, number> = {
      unknown: 0,
      development: 1,
      optional: 2,
      runtime: 3,
    };
    const dependencyGroups: Array<[string, DependencyScope]> = [
      ['dependencies', 'runtime'],
      ['devDependencies', 'development'],
      ['optionalDependencies', 'optional'],
    ];
    for (const [rawImporterPath, importer] of Object.entries(importers)) {
      const importerPath = rawImporterPath === '.' ? '' : rawImporterPath;
      const manifest = path.resolve(path.dirname(file), importerPath, 'package.json');
      if (!isWithinRoot(root, manifest)) {continue;}
      const importerRecord = asRecord(importer);
      for (const [group, scope] of dependencyGroups) {
        const dependencies = asRecord(importerRecord?.[group]);
        if (!dependencies) {continue;}
        for (const [name, resolution] of Object.entries(dependencies)) {
          const resolutionRecord = asRecord(resolution);
          const specifier = typeof resolutionRecord?.specifier === 'string' ? resolutionRecord.specifier : '';
          const aliasTarget = npmAliasTarget(specifier);
          const rawVersion = typeof resolution === 'string'
            ? resolution
            : typeof resolutionRecord?.version === 'string'
              ? resolutionRecord.version
              : '';
          const parsedLocator = parseNodeKey(rawVersion);
          const dependencyName = aliasTarget?.name || name;
          if (validatedWorkspaceLink(rawImporterPath, dependencyName, specifier, rawVersion)) {continue;}
          const version = aliasTarget
            ? parsedLocator?.name === dependencyName
              ? parsedLocator.version
              : parseVersion(rawVersion)
            : parseVersion(rawVersion) ||
              (parsedLocator?.name === dependencyName ? parsedLocator.version : undefined);
          if (!version || (aliasTarget && parsedLocator && parsedLocator.name !== dependencyName)) {
            if (rawVersion) {
              errors.push({
                file: rel,
                code: 'UNSUPPORTED_FORMAT',
                message: `pnpm direct dependency ${name} uses unsupported resolution: ${excerpt(rawVersion)}`,
                scope,
              });
            }
            continue;
          }
          const key = nodeIdentity(dependencyName, version, rawVersion);
          const values = directDependencies.get(key) || [];
          const manifestPath = relative(root, manifest);
          const existing = values.find(value => value.manifestPath === manifestPath);
          const dependencyPath = rawImporterPath === '.' ? dependencyName : `${rawImporterPath}:${dependencyName}`;
          if (!existing) {
            values.push({
              scope,
              manifestPath,
              dependencyPaths: [dependencyPath],
            });
            directDependencies.set(key, values);
          } else {
            if (scopeRank[scope] > scopeRank[existing.scope]) {existing.scope = scope;}
            existing.dependencyPaths = [...new Set([...existing.dependencyPaths, dependencyPath])].sort();
          }
        }
      }
    }
    const records = {
      ...(asRecord(data?.packages) || {}),
      ...(asRecord(data?.snapshots) || {}),
    };
    type PnpmNode = {
      name: string;
      version: string;
      rawKey: string;
      dependencies: Array<{name: string; version: string; peerContext: string; optional: boolean}>;
      unresolvedDependencies: Array<{name: string; resolution: string; optional: boolean}>;
    };
    const nodes = new Map<string, PnpmNode>();
    const parseDependency = (name: string, value: unknown): {name: string; version: string; peerContext: string} | undefined => {
      const record = asRecord(value);
      const raw = typeof value === 'string' ? value : typeof record?.version === 'string' ? record.version : undefined;
      if (!raw) {return undefined;}
      const version = parseVersion(raw);
      if (version) {return {name, version, peerContext: peerContext(raw, version)};}
      const parsed = parseNodeKey(raw);
      return parsed ? {...parsed, peerContext: peerContext(raw, parsed.version)} : undefined;
    };
    for (const [rawKey, rawValue] of Object.entries(records)) {
      const parsed = parseNodeKey(rawKey);
      const record = asRecord(rawValue);
      if (!parsed || !record) {continue;}
      const dependencies: PnpmNode['dependencies'] = [];
      const unresolvedDependencies: PnpmNode['unresolvedDependencies'] = [];
      for (const group of ['dependencies', 'optionalDependencies']) {
        for (const [name, value] of Object.entries(asRecord(record[group]) || {})) {
          const dependency = parseDependency(name, value);
          const optional = group === 'optionalDependencies';
          if (dependency) {
            dependencies.push({...dependency, optional});
            continue;
          }
          const valueRecord = asRecord(value);
          const resolution = typeof value === 'string'
            ? value
            : typeof valueRecord?.version === 'string' ? valueRecord.version : '<missing>';
          if (!validatedWorkspaceTarget(path.dirname(file), name, resolution)) {
            unresolvedDependencies.push({name, resolution, optional});
          }
        }
      }
      nodes.set(nodeIdentity(parsed.name, parsed.version, rawKey), {
        ...parsed,
        rawKey,
        dependencies,
        unresolvedDependencies,
      });
    }
    const pathsByNode = new Map<string, Set<string>>();
    const parentsByNode = new Map<string, Set<string>>();
    const scopeByNode = new Map<string, DependencyScope>();
    const missingNodes = new Set<string>();
    const versionedIdentity = (name: string, version: string): string => `${name}@${version}`;
    const visit = (
      nodeKey: string,
      currentPath: string,
      stack: Set<string>,
      rootScope: DependencyScope
    ): void => {
      const existingScope = scopeByNode.get(nodeKey) || 'unknown';
      const scopeIncreased = scopeRank[rootScope] > scopeRank[existingScope];
      if (scopeIncreased) {scopeByNode.set(nodeKey, rootScope);}
      if (!recordDependencyPath(pathsByNode, nodeKey, currentPath) && !scopeIncreased) {return;}
      if (stack.has(nodeKey)) {return;}
      const node = nodes.get(nodeKey);
      if (!node) {
        const missingKey = `${nodeKey}\0${rootScope}`;
        if (!missingNodes.has(missingKey)) {
          missingNodes.add(missingKey);
          const [name, version] = nodeKey.split('\0');
          errors.push({
            file: rel,
            code: 'INVALID_MANIFEST',
            message: `pnpm lockfile is missing a reachable package record for ${versionedIdentity(name, version)}`,
            scope: rootScope,
          });
        }
        return;
      }
      const nextStack = new Set(stack).add(nodeKey);
      for (const dependency of node.unresolvedDependencies) {
        const unresolvedScope = dependency.optional ? 'optional' : rootScope;
        const missingKey = `${nodeKey}\0${dependency.name}\0${dependency.resolution}\0${unresolvedScope}`;
        if (missingNodes.has(missingKey)) {continue;}
        missingNodes.add(missingKey);
        errors.push({
          file: rel,
          code: 'INVALID_MANIFEST',
          message: `pnpm dependency ${dependency.name} has an unresolved reachable resolution: ${excerpt(dependency.resolution)}`,
          scope: unresolvedScope,
        });
      }
      for (const dependency of [...node.dependencies].sort((left, right) =>
        `${left.name}\0${left.version}`.localeCompare(`${right.name}\0${right.version}`)
      )) {
        const childKey = `${dependency.name}\0${dependency.version}\0${dependency.peerContext}`;
        recordDependencyParent(parentsByNode, childKey, versionedIdentity(node.name, node.version));
        visit(
          childKey,
          `${currentPath} > ${versionedIdentity(dependency.name, dependency.version)}`,
          nextStack,
          dependency.optional ? 'optional' : rootScope
        );
      }
    };
    for (const [nodeKey, directValues] of directDependencies) {
      const [name, version] = nodeKey.split('\0');
      for (const direct of directValues) {
        visit(nodeKey, versionedIdentity(name, version), new Set(), direct.scope);
      }
    }
    for (const rawKey of Object.keys(records)) {
      const parsed = parseNodeKey(rawKey);
      if (!parsed) {continue;}
      const nodeKey = nodeIdentity(parsed.name, parsed.version, rawKey);
      const directValues = directDependencies.get(nodeKey) || [];
      const dependencyPaths = pathsByNode.get(nodeKey);
      const requiresBuild = asRecord(records[rawKey])?.requiresBuild === true ||
        asRecord(asRecord(data?.packages)?.[rawKey])?.requiresBuild === true;
      const outputs: Array<PnpmDirectDependency | undefined> = directValues.length > 0 ? directValues : [undefined];
      for (const direct of outputs) {
        addCoordinate(coordinates, {
          ecosystem: 'npm', osvEcosystem: 'npm', name: parsed.name, exactVersion: parsed.version,
          scope: direct?.scope || scopeByNode.get(nodeKey) || 'unknown', direct: direct !== undefined,
          manifestPath: direct?.manifestPath || relative(root, path.join(path.dirname(file), 'package.json')),
          lockfilePath: rel,
          dependencyPaths: dependencyPaths
            ? [...dependencyPaths].sort()
            : [versionedIdentity(parsed.name, parsed.version)],
          dependencyParents: [...(parentsByNode.get(nodeKey) || [])].sort(),
          ...(requiresBuild ? {installScript: true as const} : {}),
        });
      }
    }
  } catch (error: unknown) {
    errors.push({ file: rel, code: 'INVALID_MANIFEST', message: `Unable to parse pnpm lockfile: ${errorMessage(error)}` });
  }
}

function parseYarnLock(
  root: string,
  file: string,
  coordinates: DependencyCoordinate[],
  errors: PackageInventoryError[],
  cache: PackageInventoryCache
): void {
  const rel = relative(root, file);
  try {
    const directDependencies = npmDirectDependencyRequirements(path.dirname(file));
    const workspaceDependencies = yarnWorkspaceDirectDependencies(root, path.dirname(file), cache);
    const scopeRank: Record<DependencyScope, number> = {unknown: 0, development: 1, optional: 2, runtime: 3};
    const lines = readInventoryText(file).split(/\r?\n/);
    let descriptor: string | undefined;
    let descriptors: string[] = [];
    let packageName: string | undefined;
    let resolved = false;
    let unsupportedSource: string | undefined;
    let exactVersion: string | undefined;
    let localWorkspace = false;
    let dependencySection: 'required' | 'optional' | undefined;
    let dependencies: Array<{name: string; requested: string; optional: boolean}> = [];
    const records: Array<{
      name: string;
      version: string;
      descriptors: string[];
      lookupNames: string[];
      dependencies: Array<{name: string; requested: string; optional: boolean}>;
    }> = [];
    const finishRecord = (): void => {
      if (localWorkspace) {
        // Workspace packages are first-party project code, not registry dependencies.
      } else if (descriptor && descriptor !== '__metadata' && exactVersion && packageName) {
        if (unsupportedSource) {
          errors.push({file: rel, code: 'UNSUPPORTED_FORMAT', message: `Yarn package ${packageName} uses unsupported source: ${excerpt(unsupportedSource)}`});
        } else {
          const descriptorPackageName = packageName;
          const registryName = descriptors
            .map(candidate => candidate.startsWith(`${descriptorPackageName}@`) ? candidate.slice(descriptorPackageName.length + 1) : '')
            .map(npmAliasTarget)
            .find((candidate): candidate is {name: string; range: string} => candidate !== undefined)
            ?.name;
          const lookupNames = descriptors.map(candidate => {
            const scoped = candidate.match(/^(@[^/]+\/[^@]+)@/);
            const plain = candidate.match(/^([^@]+)@/);
            return scoped?.[1] || plain?.[1];
          }).filter((candidate): candidate is string => candidate !== undefined);
          records.push({
            name: registryName || packageName,
            version: exactVersion,
            descriptors: [...descriptors],
            lookupNames,
            dependencies: [...dependencies],
          });
        }
      } else if (descriptor && descriptor !== '__metadata' && !resolved) {
        errors.push({
          file: rel,
          code: 'UNSUPPORTED_FORMAT',
          message: `Yarn record is missing a supported exact version: ${excerpt(descriptor)}`,
        });
      }
      descriptor = undefined;
      descriptors = [];
      packageName = undefined;
      resolved = false;
      unsupportedSource = undefined;
      exactVersion = undefined;
      localWorkspace = false;
      dependencySection = undefined;
      dependencies = [];
    };
    for (const line of lines) {
      if (line && !/^\s/.test(line) && line.endsWith(':')) {
        finishRecord();
        descriptors = splitYarnDescriptors(line.slice(0, -1));
        descriptor = descriptors[0];
        if (!descriptor) {continue;}
        const scoped = descriptor.match(/^(@[^/]+\/[^@]+)@/);
        const plain = descriptor.match(/^([^@]+)@/);
        packageName = scoped?.[1] || plain?.[1];
        if (packageName) {
          localWorkspace = descriptors.some(candidate => isYarnWorkspaceDescriptor(candidate, packageName!));
          unsupportedSource = unsupportedYarnDescriptor(descriptors, packageName);
        }
      } else if (packageName) {
        const dependencySectionMatch = line.match(/^\s{2}(dependencies|optionalDependencies)\s*:\s*$/);
        if (dependencySectionMatch) {
          dependencySection = dependencySectionMatch[1] === 'optionalDependencies' ? 'optional' : 'required';
          continue;
        }
        if (/^\s{2}\S/.test(line)) {dependencySection = undefined;}
        if (dependencySection) {
          const dependencyMatch = line.match(/^\s{4}(?:"([^"]+)"|'([^']+)'|([^:\s]+))(?::|\s+)\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/);
          if (dependencyMatch) {
            dependencies.push({
              name: dependencyMatch[1] || dependencyMatch[2] || dependencyMatch[3],
              requested: dependencyMatch[4] || dependencyMatch[5] || dependencyMatch[6],
              optional: dependencySection === 'optional',
            });
          }
        }
        const resolutionMatch = line.match(/^\s+(?:resolved|resolution)(?::\s*|\s+)["']?([^"'\s]+)["']?/);
        if (resolutionMatch) {
          if (isYarnWorkspaceResolution(resolutionMatch[1])) {
            localWorkspace = true;
            unsupportedSource = undefined;
          } else {
            const source = unsupportedYarnResolution(resolutionMatch[1]);
            if (source) {unsupportedSource = source;}
          }
        }
        const versionMatch = line.match(/^\s+version(?::\s*|\s+)["']?([^"'\s]+)["']?/);
        if (versionMatch && semver.valid(versionMatch[1], { loose: true })) {
          exactVersion = versionMatch[1];
          resolved = true;
        }
      }
    }
    finishRecord();
    const recordsByLookupName = new Map<string, typeof records>();
    for (const record of records) {
      for (const name of new Set(record.lookupNames)) {
        const candidates = recordsByLookupName.get(name) || [];
        candidates.push(record);
        recordsByLookupName.set(name, candidates);
      }
    }
    const directsForRecord = (record: typeof records[number]): Array<{scope: DependencyScope; manifestPath: string}> => {
      const candidates = workspaceDependencies.filter(candidate =>
        npmRequestMatchesVersion(candidate.requested, record.version) && record.descriptors.some(candidateDescriptor =>
          yarnDescriptorMatchesRequest(candidateDescriptor, candidate.name, candidate.requested)
        )
      );
      for (const [name, direct] of directDependencies) {
        if (npmRequestMatchesVersion(direct.requested, record.version) &&
          record.descriptors.some(candidate => yarnDescriptorMatchesRequest(candidate, name, direct.requested))) {
          candidates.push({...direct, name, manifestPath: relative(root, path.join(path.dirname(file), 'package.json'))});
        }
      }
      return candidates.sort((left, right) =>
        scopeRank[right.scope] - scopeRank[left.scope] || left.manifestPath.localeCompare(right.manifestPath)
      );
    };
    const pathsByRecord = new Map<typeof records[number], Set<string>>();
    const parentsByRecord = new Map<typeof records[number], Set<string>>();
    const scopeByRecord = new Map<typeof records[number], DependencyScope>();
    const unresolvedEdges = new Set<string>();
    const versionedIdentity = (record: typeof records[number]): string => `${record.name}@${record.version}`;
    const visit = (
      record: typeof records[number],
      currentPath: string,
      stack: Set<typeof records[number]>,
      rootScope: DependencyScope
    ): void => {
      const existingScope = scopeByRecord.get(record) || 'unknown';
      const scopeIncreased = scopeRank[rootScope] > scopeRank[existingScope];
      if (scopeIncreased) {scopeByRecord.set(record, rootScope);}
      if (!recordDependencyPath(pathsByRecord, record, currentPath) && !scopeIncreased) {return;}
      if (stack.has(record)) {return;}
      const nextStack = new Set(stack).add(record);
      for (const dependency of [...record.dependencies].sort((left, right) => `${left.name}\0${left.requested}`.localeCompare(`${right.name}\0${right.requested}`))) {
        const child = (recordsByLookupName.get(dependency.name) || []).find(candidate =>
          npmRequestMatchesVersion(dependency.requested, candidate.version) &&
          candidate.descriptors.some(descriptor => yarnDescriptorMatchesRequest(descriptor, dependency.name, dependency.requested))
        );
        if (child) {
          recordDependencyParent(parentsByRecord, child, versionedIdentity(record));
          visit(
            child,
            `${currentPath} > ${versionedIdentity(child)}`,
            nextStack,
            dependency.optional ? 'optional' : rootScope
          );
        } else {
          const dependencyScope = dependency.optional ? 'optional' : rootScope;
          const edge = `${versionedIdentity(record)}\0${dependency.name}\0${dependency.requested}\0${dependencyScope}`;
          if (!unresolvedEdges.has(edge)) {
            unresolvedEdges.add(edge);
            errors.push({
              file: rel,
              code: 'INVALID_MANIFEST',
              message: `Yarn lockfile cannot resolve reachable dependency ${dependency.name} ${dependency.requested} from ${versionedIdentity(record)}`,
              scope: dependencyScope,
            });
          }
        }
      }
    };
    for (const record of records) {
      for (const direct of directsForRecord(record)) {
        visit(record, versionedIdentity(record), new Set(), direct.scope);
      }
    }
    for (const record of records) {
      const directValues = directsForRecord(record);
      const outputs: Array<{scope: DependencyScope; manifestPath: string} | undefined> = directValues.length > 0
        ? directValues
        : [undefined];
      for (const direct of outputs) {
        addCoordinate(coordinates, {
          ecosystem: 'npm', osvEcosystem: 'npm', name: record.name, exactVersion: record.version,
          scope: direct?.scope || scopeByRecord.get(record) || 'unknown', direct: direct !== undefined,
          manifestPath: direct?.manifestPath || relative(root, path.join(path.dirname(file), 'package.json')),
          lockfilePath: rel,
          dependencyPaths: pathsByRecord.get(record) ? [...pathsByRecord.get(record)!].sort() : [versionedIdentity(record)],
          dependencyParents: [...(parentsByRecord.get(record) || [])].sort(),
        });
      }
    }
  } catch (error: unknown) {
    errors.push({ file: rel, code: 'INVALID_MANIFEST', message: `Unable to parse yarn lockfile: ${errorMessage(error)}` });
  }
}

function parseRequirements(
  root: string,
  file: string,
  coordinates: DependencyCoordinate[],
  errors: PackageInventoryError[],
  visited: Set<string> = new Set()
): void {
  const rel = relative(root, file);
  const rootRequirementsFile = visited.size === 0;
  let canonicalFile: string;
  try {
    canonicalFile = fs.realpathSync(file);
  } catch (error: unknown) {
    errors.push({
      file: rel,
      code: 'INVALID_MANIFEST',
      message: `Unable to resolve requirements file: ${errorMessage(error)}`,
      ecosystem: 'pip',
    });
    return;
  }
  if (!isWithinRoot(root, canonicalFile)) {
    errors.push({
      file: rel,
      code: 'UNSUPPORTED_FORMAT',
      message: 'Python requirement include resolves outside the repository',
      ecosystem: 'pip',
    });
    return;
  }
  if (visited.has(canonicalFile)) {return;}
  visited.add(canonicalFile);
  try {
    for (const raw of readInventoryText(file).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) {continue;}
      const include = line.match(/^(?:-r|--requirement)(?:=|\s+)(.+)$/);
      if (include) {
        const requested = include[1].trim();
        const included = path.resolve(path.dirname(canonicalFile), requested);
        let resolved: string | undefined;
        try {
          resolved = fs.realpathSync(included);
        } catch {
          // Report the same incomplete-coverage error as an out-of-root include.
        }
        if (!resolved || !isWithinRoot(root, resolved)) {
          errors.push({
            file: rel,
            code: 'UNSUPPORTED_FORMAT',
            message: `Python requirement include cannot be resolved within the repository: ${requested}`,
            ecosystem: 'pip',
          });
        } else {
          parseRequirements(root, resolved, coordinates, errors, visited);
        }
        continue;
      }
      const constraint = line.match(/^(?:-c|--constraint)(?:=|\s+)(.+)$/);
      if (constraint) {
        const requested = constraint[1].trim();
        const candidate = path.resolve(path.dirname(canonicalFile), requested);
        let resolved: string | undefined;
        try {resolved = fs.realpathSync(candidate);} catch { /* Report incomplete coverage below. */ }
        errors.push({
          file: rel,
          code: 'UNSUPPORTED_FORMAT',
          message: resolved && isWithinRoot(root, resolved)
            ? `Python constraint directives are not applied automatically: ${requested}`
            : `Python constraint file cannot be resolved within the repository: ${requested}`,
          ecosystem: 'pip',
        });
        continue;
      }
      if (/^(?:-e(?:\s|$)|--editable(?:=|\s))/.test(line)) {
        errors.push({
          file: rel,
          code: 'UNSUPPORTED_FORMAT',
          message: `Python requirement directive is not followed automatically: ${excerpt(line)}`,
          ecosystem: 'pip',
        });
        continue;
      }
      if (line.startsWith('-')) {continue;}
      const match = line.match(
        /^([A-Za-z0-9_.-]+)(?:\s*\[\s*[A-Za-z0-9_.-]+(?:\s*,\s*[A-Za-z0-9_.-]+)*\s*\])?\s*===?\s*([A-Za-z0-9][A-Za-z0-9._!+-]*)(?:\s|;|$)/
      );
      if (!match) {
        errors.push({
          file: rel,
          code: 'UNRESOLVED_VERSION',
          message: `Python requirement is not pinned: ${excerpt(line)}`,
          ecosystem: 'pip',
        });
        continue;
      }
      addCoordinate(coordinates, {
        ecosystem: 'pip', osvEcosystem: 'PyPI', name: match[1], exactVersion: match[2],
        scope: 'runtime', direct: true, manifestPath: rel, lockfilePath: rel, dependencyPaths: [match[1]],
      });
    }
  } catch (error: unknown) {
    errors.push({
      file: rel,
      code: 'INVALID_MANIFEST',
      message: `Unable to parse requirements.txt: ${errorMessage(error)}`,
      ecosystem: 'pip',
    });
  }
  if (rootRequirementsFile) {
    errors.push({
      file: rel,
      code: 'UNSUPPORTED_FORMAT',
      message: 'requirements.txt inventory is direct-only; transitive coverage is incomplete without a lock export',
      ecosystem: 'pip',
    });
  }
}

function parseGoMod(
  root: string,
  file: string,
  coordinates: DependencyCoordinate[],
  errors: PackageInventoryError[]
): void {
  const rel = relative(root, file);
  try {
    type GoRequirement = {
      name: string;
      version: string;
      direct: boolean;
    };
    type GoReplacement = {
      oldName: string;
      oldVersion?: string;
      newName?: string;
      newVersion?: string;
      localPath?: string;
    };

    const requirements: GoRequirement[] = [];
    const replacements: GoReplacement[] = [];
    const exclusions: Array<{name: string; version: string}> = [];
    let declaredGoVersion: string | undefined;
    let inRequire = false;
    let inReplace = false;
    let inExclude = false;
    for (const raw of readInventoryText(file).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('//')) {continue;}
      const goDirective = line.match(/^go\s+(\d+)\.(\d+)(?:\.\d+)?$/);
      if (goDirective) {
        declaredGoVersion = `${goDirective[1]}.${goDirective[2]}`;
        continue;
      }
      if (line === 'require (') {inRequire = true; continue;}
      if (inRequire && line === ')') {inRequire = false; continue;}
      if (line === 'replace (') {inReplace = true; continue;}
      if (inReplace && line === ')') {inReplace = false; continue;}
      if (line === 'exclude (') {inExclude = true; continue;}
      if (inExclude && line === ')') {inExclude = false; continue;}

      const isExcludeLine = inExclude || /^exclude\s+/.test(line);
      if (isExcludeLine) {
        const content = line.replace(/^exclude\s+/, '').replace(/\s+\/\/.*$/, '').trim();
        const parts = content.split(/\s+/).filter(Boolean);
        if (parts.length !== 2 || !/^v\S+$/.test(parts[1])) {
          errors.push({
            file: rel,
            code: 'UNSUPPORTED_FORMAT',
            message: `Go exclusion is not supported: ${excerpt(line)}`,
          });
        } else {
          exclusions.push({name: parts[0], version: parts[1]});
        }
        continue;
      }

      const isReplaceLine = inReplace || /^replace\s+/.test(line);
      if (isReplaceLine) {
        const content = line.replace(/^replace\s+/, '').replace(/\s+\/\/.*$/, '').trim();
        const [left, right, ...extra] = content.split(/\s*=>\s*/);
        const oldParts = left?.trim().split(/\s+/).filter(Boolean) || [];
        const newParts = right?.trim().split(/\s+/).filter(Boolean) || [];
        const validOld = oldParts.length === 1 || (oldParts.length === 2 && /^v\S+$/.test(oldParts[1]));
        const localPath = newParts.length === 1 && /^(?:\.{1,2}(?:\/|$)|\/)/.test(newParts[0]);
        const validRemote = newParts.length === 2 && /^v\S+$/.test(newParts[1]);
        if (extra.length > 0 || !validOld || (!localPath && !validRemote)) {
          errors.push({
            file: rel,
            code: 'UNSUPPORTED_FORMAT',
            message: `Go replacement is not supported: ${excerpt(line)}`,
          });
          continue;
        }
        replacements.push({
          oldName: oldParts[0],
          oldVersion: oldParts[1],
          newName: validRemote ? newParts[0] : undefined,
          newVersion: validRemote ? newParts[1] : undefined,
          localPath: localPath ? newParts[0] : undefined,
        });
        continue;
      }

      const isRequireLine = inRequire || /^require\s+/.test(line);
      if (!isRequireLine) {continue;}
      const content = line.replace(/^require\s+/, '');
      const withoutComment = content.replace(/\s+\/\/.*$/, '').trim();
      if (!withoutComment) {continue;}
      const match = withoutComment.match(/^([^\s]+)\s+(v[^\s]+)$/);
      if (!match) {
        errors.push({
          file: rel,
          code: 'UNRESOLVED_VERSION',
          message: `Go requirement is not pinned to an exact version: ${excerpt(line)}`,
        });
        continue;
      }
      requirements.push({
        name: match[1],
        version: match[2],
        direct: !line.includes('// indirect'),
      });
    }

    for (const requirement of requirements) {
      const matchingReplacements = [...replacements].reverse().filter(candidate =>
        candidate.oldName === requirement.name
      );
      const replacement = matchingReplacements.find(candidate =>
        candidate.oldVersion === requirement.version
      ) || matchingReplacements.find(candidate => candidate.oldVersion === undefined);
      if (replacement?.localPath) {
        const target = path.resolve(path.dirname(file), replacement.localPath);
        let validatedFirstParty = false;
        try {
          const realTarget = fs.realpathSync(target);
          const targetManifest = fs.realpathSync(path.join(realTarget, 'go.mod'));
          const moduleName = readInventoryText(targetManifest).split(/\r?\n/)
            .map(line => line.replace(/\s+\/\/.*$/, '').trim())
            .find(line => line.startsWith('module '))
            ?.match(/^module\s+(\S+)$/)?.[1];
          validatedFirstParty = isWithinRoot(root, realTarget) &&
            isWithinRoot(root, targetManifest) &&
            moduleName === requirement.name;
        } catch {
          validatedFirstParty = false;
        }
        if (validatedFirstParty) {continue;}
        errors.push({
          file: rel,
          code: 'UNSUPPORTED_FORMAT',
          message: `Go requirement ${requirement.name} is replaced by local path ${replacement.localPath}`,
        });
        continue;
      }
      const name = replacement?.newName || requirement.name;
      const version = replacement?.newVersion || requirement.version;
      addCoordinate(coordinates, {
        ecosystem: 'go', osvEcosystem: 'Go', name, exactVersion: version,
        scope: 'runtime', direct: requirement.direct, manifestPath: rel, lockfilePath: rel,
        dependencyPaths: [replacement ? `${requirement.name} => ${name}` : name],
      });
    }
    for (const exclusion of exclusions) {
      errors.push({
        file: rel,
        code: 'UNSUPPORTED_FORMAT',
        message: `Go exclusion ${exclusion.name} ${exclusion.version} requires effective module graph resolution; inventory is incomplete`,
      });
    }
    if (!declaredGoVersion) {
      errors.push({
        file: rel,
        code: 'UNSUPPORTED_FORMAT',
        message: 'go.mod has no Go directive and therefore defaults to Go 1.16, which does not guarantee a complete transitive build list',
      });
    } else {
      const [major, minor] = declaredGoVersion.split('.').map(Number);
      if (major < 1 || (major === 1 && minor < 17)) {
        errors.push({
          file: rel,
          code: 'UNSUPPORTED_FORMAT',
          message: `go.mod declares Go ${declaredGoVersion}; versions before 1.17 do not guarantee a complete transitive build list`,
        });
      }
    }
  } catch (error: unknown) {
    errors.push({
      file: rel,
      code: 'INVALID_MANIFEST',
      message: `Unable to parse go.mod: ${errorMessage(error)}`,
    });
  }
}

function parseCargoLock(
  root: string,
  file: string,
  coordinates: DependencyCoordinate[],
  errors: PackageInventoryError[],
  inventoryFiles: ReadonlySet<string>
): void {
  const rel = relative(root, file);
  const lockDirectory = path.dirname(file);
  type CargoDependency = {name: string; version?: string; source?: string};
  type CargoNode = {
    key: string;
    name: string;
    version: string;
    source?: string;
    dependencies: CargoDependency[];
  };
  type CargoDirect = {scope: DependencyScope; manifestPath: string; requested?: string};
  const registrySource = /^(?:registry\+https:\/\/(?:github\.com\/rust-lang\/crates\.io-index|index\.crates\.io\/?)|sparse\+https:\/\/index\.crates\.io\/?)$/;
  const scopeRank: Record<DependencyScope, number> = {unknown: 0, development: 1, optional: 2, runtime: 3};
  try {
    const blocks = readInventoryText(file).split(/\[\[package\]\]/).slice(1);
    const nodes: CargoNode[] = [];
    for (const [index, block] of blocks.entries()) {
      const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
      const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
      const source = block.match(/^\s*source\s*=\s*"([^"]+)"/m)?.[1];
      if (!name || !version) {
        const missing = [!name ? 'name' : '', !version ? 'version' : ''].filter(Boolean).join(' and ');
        errors.push({
          file: rel,
          code: 'INVALID_MANIFEST',
          message: `Cargo.lock package block ${index + 1} has no valid ${missing}`,
        });
        continue;
      }
      const dependencies = [...(block.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m)?.[1] || '')
        .matchAll(/"([^"]+)"|'([^']+)'/g)]
        .map(match => match[1] || match[2])
        .map((value): CargoDependency | undefined => {
          const parsed = value.match(/^(\S+?)(?:\s+(\S+?))?(?:\s+\((.+)\))?$/);
          return parsed ? {name: parsed[1], version: parsed[2], source: parsed[3]} : undefined;
        })
        .filter((dependency): dependency is CargoDependency => dependency !== undefined);
      nodes.push({key: `${name}\0${version}\0${source || ''}`, name, version, source, dependencies});
    }

    const rootManifest = path.join(lockDirectory, 'Cargo.toml');
    const rootManifestIsInventoried = inventoryFiles.has(rootManifest);
    const workspaceDefinitions = new Map<string, {name: string; requested?: string; local: boolean; optional: boolean}>();
    const parseDependencyValue = (installName: string, rawValue: string) => {
      const packageName = rawValue.match(/\bpackage\s*=\s*["']([^"']+)["']/)?.[1] || installName;
      const directVersion = rawValue.match(/^\s*["']([^"']+)["']\s*$/)?.[1];
      const tableVersion = rawValue.match(/\bversion\s*=\s*["']([^"']+)["']/)?.[1];
      const workspace = /\bworkspace\s*=\s*true\b/.test(rawValue);
      const inherited = workspaceDefinitions.get(installName);
      return {
        name: workspace ? inherited?.name || packageName : packageName,
        requested: workspace ? inherited?.requested : directVersion || tableVersion,
        local: workspace ? inherited?.local === true : /\b(?:path|git)\s*=/.test(rawValue),
        optional: /\boptional\s*=\s*true\b/.test(rawValue) || (workspace && inherited?.optional === true),
      };
    };
    if (rootManifestIsInventoried) {
      for (const record of cargoManifestDependencies(rootManifest).filter(record => record.section === 'workspace.dependencies')) {
        workspaceDefinitions.set(record.name, parseDependencyValue(record.name, record.value));
      }
    }

    const manifests = new Set<string>();
    if (rootManifestIsInventoried) {manifests.add(rootManifest);}
    const members = rootManifestIsInventoried ? cargoWorkspacePatterns(rootManifest, 'members') : [];
    const excluded = rootManifestIsInventoried ? cargoWorkspacePatterns(rootManifest, 'exclude') : [];
    if (members.length > 0) {
      const visitManifests = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
          if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) {continue;}
          const child = path.join(directory, entry.name);
          const candidate = path.join(child, 'Cargo.toml');
          const relativeDirectory = relative(lockDirectory, child);
          if (inventoryFiles.has(candidate) &&
            members.some(pattern => yarnWorkspacePatternMatches(pattern, relativeDirectory)) &&
            !excluded.some(pattern => yarnWorkspacePatternMatches(pattern, relativeDirectory))) {
            manifests.add(candidate);
          }
          visitManifests(child);
        }
      };
      visitManifests(lockDirectory);
    }
    for (const manifest of cargoImplicitWorkspaceManifests(rootManifest, lockDirectory, excluded, inventoryFiles)) {
      manifests.add(manifest);
    }

    const requirementMatches = (requested: string | undefined, version: string): boolean => {
      if (!requested || requested === '*') {return true;}
      const normalized = requested.replace(/,/g, ' ').trim();
      const bareVersion = /^\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(normalized);
      // Loose semver parsing also accepts "=1.2.3"; preserve its exact
      // comparison before applying Cargo's implicit caret to bare versions.
      const range = normalized.startsWith('=')
        ? normalized.slice(1)
        : bareVersion || semver.valid(normalized, {loose: true})
          ? `^${normalized}`
          : normalized;
      return semver.satisfies(version, range, {loose: true});
    };
    const directByNode = new Map<string, CargoDirect>();
    for (const manifest of manifests) {
      const records = cargoManifestLines(manifest);
      const packageName = records.find(record => record.section === 'package' && record.name === 'name')
        ?.value.match(/^["']([^"']+)["']$/)?.[1];
      const packageVersion = records.find(record => record.section === 'package' && record.name === 'version')
        ?.value.match(/^["']([^"']+)["']$/)?.[1];
      const manifestRoots = nodes.filter(node => !node.source && node.name === packageName &&
        (!packageVersion || node.version === packageVersion));
      for (const record of cargoManifestDependencies(manifest)) {
        const development = record.section === 'dev-dependencies' || record.section.endsWith('.dev-dependencies');
        const runtime = record.section === 'dependencies' || record.section === 'build-dependencies' ||
          record.section.endsWith('.dependencies') || record.section.endsWith('.build-dependencies');
        if ((!development && !runtime) || record.section.startsWith('workspace.')) {continue;}
        const parsed = parseDependencyValue(record.name, record.value);
        if (parsed.local) {continue;}
        const scope: DependencyScope = development ? 'development' : parsed.optional ? 'optional' : 'runtime';
        const lockedRoots = manifestRoots.flatMap(node => node.dependencies)
          .filter(dependency => dependency.name === parsed.name)
          .map(lockedDependency => nodes.filter(node => node.name === lockedDependency.name &&
            (!lockedDependency.version || node.version === lockedDependency.version) &&
            (!lockedDependency.source || node.source === lockedDependency.source)))
          .flat();
        const pool = manifestRoots.length > 0 ? lockedRoots : nodes;
        const candidates = pool.filter(node => node.source && registrySource.test(node.source) &&
          node.name === parsed.name && requirementMatches(parsed.requested, node.version));
        if (candidates.length === 0) {
          errors.push({
            file: relative(root, manifest),
            code: 'UNRESOLVED_VERSION',
            message: `Cargo dependency ${record.name}${parsed.requested ? ` ${parsed.requested}` : ''} is not satisfied by Cargo.lock`,
            scope,
          });
          continue;
        }
        for (const candidate of candidates) {
          const next = {scope,
            manifestPath: relative(root, manifest), requested: parsed.requested};
          const existing = directByNode.get(candidate.key);
          if (!existing || scopeRank[next.scope] > scopeRank[existing.scope]) {directByNode.set(candidate.key, next);}
        }
      }
    }

    const resolveDependency = (dependency: CargoDependency): CargoNode | undefined => {
      const candidates = nodes.filter(node => node.name === dependency.name &&
        (!dependency.version || node.version === dependency.version) &&
        (!dependency.source || node.source === dependency.source));
      return candidates.length === 1 ? candidates[0] : undefined;
    };
    const pathsByNode = new Map<string, Set<string>>();
    const parentsByNode = new Map<string, Set<string>>();
    const scopeByNode = new Map<string, DependencyScope>();
    const unresolvedEdges = new Set<string>();
    const identity = (node: CargoNode): string => `${node.name}@${node.version}`;
    const visit = (node: CargoNode, currentPath: string, stack: Set<string>, rootScope: DependencyScope): void => {
      const existingScope = scopeByNode.get(node.key) || 'unknown';
      const scopeIncreased = scopeRank[rootScope] > scopeRank[existingScope];
      if (scopeIncreased) {scopeByNode.set(node.key, rootScope);}
      if (!recordDependencyPath(pathsByNode, node.key, currentPath) && !scopeIncreased) {return;}
      if (stack.has(node.key)) {return;}
      const nextStack = new Set(stack).add(node.key);
      for (const dependency of [...node.dependencies].sort((left, right) =>
        `${left.name}\0${left.version || ''}`.localeCompare(`${right.name}\0${right.version || ''}`))) {
        const child = resolveDependency(dependency);
        if (child) {
          recordDependencyParent(parentsByNode, child.key, identity(node));
          visit(child, `${currentPath} > ${identity(child)}`, nextStack, rootScope);
        } else {
          const requested = [dependency.name, dependency.version, dependency.source ? `(${dependency.source})` : '']
            .filter(Boolean).join(' ');
          const edge = `${node.key}\0${requested}\0${rootScope}`;
          if (!unresolvedEdges.has(edge)) {
            unresolvedEdges.add(edge);
            errors.push({
              file: rel,
              code: 'INVALID_MANIFEST',
              message: `Cargo.lock cannot resolve reachable dependency ${requested} from ${identity(node)}`,
              scope: rootScope,
            });
          }
        }
      }
    };
    for (const node of nodes) {
      const direct = directByNode.get(node.key);
      if (direct) {visit(node, identity(node), new Set(), direct.scope);}
    }

    for (const node of nodes) {
      if (!node.source) {continue;}
      if (!registrySource.test(node.source)) {
        errors.push({
          file: rel,
          code: 'UNSUPPORTED_FORMAT',
          message: `Cargo package ${node.name} uses a non-crates.io source: ${excerpt(node.source)}`,
        });
        continue;
      }
      const direct = directByNode.get(node.key);
      addCoordinate(coordinates, {
        ecosystem: 'cargo', osvEcosystem: 'crates.io', name: node.name, exactVersion: node.version,
        scope: direct?.scope || scopeByNode.get(node.key) || 'unknown', direct: direct !== undefined,
        manifestPath: direct?.manifestPath || relative(root, rootManifest), lockfilePath: rel,
        dependencyPaths: pathsByNode.get(node.key) ? [...pathsByNode.get(node.key)!].sort() : [identity(node)],
        dependencyParents: [...(parentsByNode.get(node.key) || [])].sort(),
      });
    }
  } catch (error: unknown) {
    errors.push({ file: rel, code: 'INVALID_MANIFEST', message: `Unable to parse Cargo.lock: ${errorMessage(error)}` });
  }
}

function rubyVersionSegments(version: string): Array<number | string> {
  return (version.toLowerCase().replace(/-/g, '.pre.').match(/[0-9]+|[a-z]+/g) || [])
    .map(segment => /^\d+$/.test(segment) ? Number(segment) : segment);
}

function compareRubyVersions(leftVersion: string, rightVersion: string): number {
  const left = rubyVersionSegments(leftVersion);
  const right = rubyVersionSegments(rightVersion);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const leftValue = left[index];
    const rightValue = right[index];
    if (leftValue === undefined && rightValue === undefined) {return 0;}
    if (leftValue === undefined) {
      if (typeof rightValue === 'string') {return 1;}
      if (rightValue === 0) {continue;}
      return -1;
    }
    if (rightValue === undefined) {
      if (typeof leftValue === 'string') {return -1;}
      if (leftValue === 0) {continue;}
      return 1;
    }
    if (typeof leftValue === 'number' && typeof rightValue === 'string') {return 1;}
    if (typeof leftValue === 'string' && typeof rightValue === 'number') {return -1;}
    if (leftValue < rightValue) {return -1;}
    if (leftValue > rightValue) {return 1;}
  }
  return 0;
}

function rubyRequirementMatches(requested: string | undefined, version: string): boolean {
  if (!requested) {return true;}
  return requested.split(',').every(raw => {
    const match = raw.trim().match(/^(~>|>=|<=|!=|=|>|<)?\s*([^\s]+)$/);
    if (!match) {return false;}
    const operator = match[1] || '=';
    const required = match[2];
    const comparison = compareRubyVersions(version, required);
    if (operator === '=') {return comparison === 0;}
    if (operator === '!=') {return comparison !== 0;}
    if (operator === '>') {return comparison > 0;}
    if (operator === '>=') {return comparison >= 0;}
    if (operator === '<') {return comparison < 0;}
    if (operator === '<=') {return comparison <= 0;}
    const numeric = [...required.matchAll(/\d+/g)].map(value => Number(value[0]));
    if (numeric.length === 0 || comparison < 0) {return false;}
    const bumpIndex = numeric.length >= 2 ? numeric.length - 2 : 0;
    const upper = numeric.slice(0, bumpIndex + 1);
    upper[bumpIndex] += 1;
    while (upper.length < numeric.length) {upper.push(0);}
    return compareRubyVersions(version, upper.join('.')) < 0;
  });
}

function staticRubyGroups(expression: string): string[] | undefined {
  // Accept only literal names; dynamic Ruby expressions require an explicit
  // incomplete-inventory error rather than guessing their dependency scope.
  const value = expression.trim();
  const percent = value.match(/^%[iw]([[({<|/!])(.*)([\])}>|/!])$/);
  if (percent) {
    const closing: Record<string, string> = {'[': ']', '(': ')', '{': '}', '<': '>', '|': '|', '/': '/', '!': '!'};
    if (closing[percent[1]] !== percent[3] || !/^[A-Za-z0-9_\s-]*$/.test(percent[2])) {return undefined;}
    return percent[2].trim().split(/\s+/).filter(Boolean);
  }
  const contents = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  if (!contents.trim()) {return [];}
  const groups: string[] = [];
  for (const element of contents.split(',')) {
    const group = element.trim().match(/^(?::([A-Za-z0-9_]+)|'([A-Za-z0-9_-]+)'|"([A-Za-z0-9_-]+)")$/);
    if (!group) {return undefined;}
    groups.push(group[1] || group[2] || group[3]);
  }
  return groups;
}

function inlineRubyGroups(expression: string): string[] | undefined {
  const value = expression.trim();
  const percent = value.match(/^%[iw]([[({<|/!])/);
  const closing: Record<string, string> = {'[': ']', '(': ')', '{': '}', '<': '>', '|': '|', '/': '/', '!': '!'};
  let end: number;
  if (percent) {end = value.indexOf(closing[percent[1]], percent[0].length) + 1;}
  else if (value.startsWith('[')) {end = value.indexOf(']') + 1;}
  else {end = value.match(/^(?::[A-Za-z0-9_]+|'[A-Za-z0-9_-]+'|"[A-Za-z0-9_-]+")/)?.[0].length || 0;}
  if (end === 0 || !/^\s*(?:,|\)\s*$|$)/.test(value.slice(end))) {return undefined;}
  return staticRubyGroups(value.slice(0, end));
}

function parseGemfileLock(
  root: string,
  file: string,
  coordinates: DependencyCoordinate[],
  errors: PackageInventoryError[]
): void {
  const rel = relative(root, file);
  try {
    const lines = readInventoryText(file).split(/\r?\n/);
    const manifest = path.join(path.dirname(file), 'Gemfile');
    const manifestPath = relative(root, manifest);
    type GemRequirement = {name: string; requested?: string; scope: DependencyScope; local: boolean};
    type GemNode = {key: string; name: string; version: string; dependencies: Array<{name: string; requested?: string}>};
    const scopeRank: Record<DependencyScope, number> = {unknown: 0, development: 1, optional: 2, runtime: 3};
    const requirements = new Map<string, GemRequirement>();
    if (fs.existsSync(manifest)) {
      const blocks: Array<{groups: string[]; unsupported?: boolean}> = [];
      for (const rawLine of readInventoryText(manifest).split(/\r?\n/)) {
        const line = rawLine.replace(/\s+#.*$/, '').trim();
        const group = line.match(/^group\s*(.+?)\s+do(?:\s*\|[^|]*\|)?\s*$/);
        if (group) {
          const expression = group[1].replace(/^\((.*)\)$/, '$1').replace(/^\*\s*/, '');
          const groups = staticRubyGroups(expression);
          blocks.push({groups: groups || [], unsupported: groups === undefined});
          continue;
        }
        if (/^end\b/.test(line)) {blocks.pop(); continue;}
        if (/\bdo(?:\s*\|[^|]*\|)?\s*$/.test(line) ||
            /^(?:if|unless|case|begin|class|module|def|while|until|for)\b/.test(line)) {
          blocks.push({groups: []});
          continue;
        }
        const gem = line.match(/^gem\s*(?:\(\s*)?['"]([^'"]+)['"](.*)$/);
        if (!gem) {continue;}
        const tail = gem[2];
        const requested = tail.match(/^\s*,\s*['"]([^'"]+)['"]/)?.[1];
        const inlineGroups: string[] = [];
        let unsupportedGroups = blocks.some(block => block.unsupported);
        for (const option of tail.matchAll(/(?:^|,)\s*(?::groups?\s*=>|groups?\s*:)\s*/g)) {
          const groups = inlineRubyGroups(tail.slice(option.index + option[0].length));
          if (groups === undefined) {unsupportedGroups = true;}
          else {inlineGroups.push(...groups);}
        }
        if (unsupportedGroups) {
          errors.push({file: manifestPath, code: 'UNSUPPORTED_FORMAT', ecosystem: 'ruby', scope: 'unknown',
            message: `Gem dependency ${gem[1]} has a group expression that cannot be resolved statically`});
        }
        const groups = [...blocks.flatMap(block => block.groups), ...inlineGroups];
        const scope: DependencyScope = unsupportedGroups ? 'unknown' : groups.length > 0 && groups.every(value => ['development', 'test'].includes(value))
          ? 'development'
          : 'runtime';
        const next: GemRequirement = {
          name: gem[1], requested, scope,
          local: /(?:^|,)\s*(?:git|github|path)\s*(?:=>|:)/.test(tail),
        };
        const existing = requirements.get(next.name);
        if (!existing || scopeRank[next.scope] > scopeRank[existing.scope]) {requirements.set(next.name, next);}
      }
    }
    const platforms: string[] = [];
    let inPlatforms = false;
    for (const line of lines) {
      if (line === 'PLATFORMS') {inPlatforms = true; continue;}
      if (inPlatforms && line && !/^\s/.test(line)) {inPlatforms = false;}
      const platform = inPlatforms ? line.match(/^\s{2}(\S+)\s*$/)?.[1] : undefined;
      if (platform && platform !== 'ruby') {platforms.push(platform);}
    }
    let inSpecs = false;
    let source: 'GEM' | 'GIT' | 'PATH' | undefined;
    const reportedUnsupported = new Set<'GIT' | 'PATH'>();
    const nodes: GemNode[] = [];
    const nodesByKey = new Map<string, GemNode>();
    let currentNode: GemNode | undefined;
    for (const line of lines) {
      const section = line.match(/^(GEM|GIT|PATH)\s*$/)?.[1] as 'GEM' | 'GIT' | 'PATH' | undefined;
      if (section) {source = section; inSpecs = false; continue;}
      if (/^\s{2}specs:$/.test(line)) {
        inSpecs = true;
        if (source === 'GIT' || source === 'PATH') {
          if (!reportedUnsupported.has(source)) {
            errors.push({
              file: rel,
              code: 'UNSUPPORTED_FORMAT',
              message: `Gemfile.lock ${source} dependency source is not a RubyGems registry coordinate`,
            });
            reportedUnsupported.add(source);
          }
        }
        continue;
      }
      if (inSpecs && line && !/^\s/.test(line)) {inSpecs = false; currentNode = undefined;}
      if (!inSpecs || source !== 'GEM') {continue;}
      const match = line.match(/^\s{4}([A-Za-z0-9_.-]+) \(([^ )]+)\)/);
      if (match) {
        const platform = [...platforms].sort((left, right) => right.length - left.length)
          .find(candidate => match[2].endsWith(`-${candidate}`));
        const version = platform ? match[2].slice(0, -(platform.length + 1)) : match[2];
        const key = `${match[1]}\0${version}`;
        currentNode = nodesByKey.get(key);
        if (!currentNode) {
          currentNode = {key, name: match[1], version, dependencies: []};
          nodesByKey.set(key, currentNode);
          nodes.push(currentNode);
        }
        continue;
      }
      const dependency = line.match(/^\s{6}([A-Za-z0-9_.-]+)(?: \(([^)]+)\))?/);
      if (dependency && currentNode) {
        currentNode.dependencies.push({name: dependency[1], requested: dependency[2]});
      }
    }

    const dependencyRoots = new Map<string, string | undefined>();
    let inDependencies = false;
    for (const line of lines) {
      if (line === 'DEPENDENCIES') {inDependencies = true; continue;}
      if (inDependencies && line && !/^\s/.test(line)) {inDependencies = false;}
      if (!inDependencies) {continue;}
      const match = line.match(/^\s{2}([A-Za-z0-9_.-]+)(?: \(([^)]+)\))?(!)?\s*$/);
      if (match && !match[3]) {dependencyRoots.set(match[1], match[2]);}
    }
    for (const requirement of requirements.values()) {
      if (requirement.local) {continue;}
      const locked = nodes.some(node => node.name === requirement.name &&
        rubyRequirementMatches(requirement.requested, node.version));
      if (!dependencyRoots.has(requirement.name) || !locked) {
        errors.push({
          file: manifestPath,
          code: 'UNRESOLVED_VERSION',
          message: `Gem dependency ${requirement.name}${requirement.requested ? ` ${requirement.requested}` : ''} is not satisfied by Gemfile.lock`,
          scope: requirement.scope,
        });
      }
    }
    const directByNode = new Map<string, DependencyScope>();
    for (const [name, requested] of dependencyRoots) {
      for (const node of nodes.filter(candidate => candidate.name === name && rubyRequirementMatches(requested, candidate.version))) {
        directByNode.set(node.key, requirements.get(name)?.scope || 'unknown');
      }
    }
    const resolveDependency = (dependency: {name: string; requested?: string}): GemNode | undefined => {
      const candidates = nodes.filter(node => node.name === dependency.name &&
        rubyRequirementMatches(dependency.requested, node.version));
      return candidates.length === 1 ? candidates[0] : undefined;
    };
    const pathsByNode = new Map<string, Set<string>>();
    const parentsByNode = new Map<string, Set<string>>();
    const scopesByNode = new Map<string, DependencyScope>();
    const unresolvedEdges = new Set<string>();
    const identity = (node: GemNode): string => `${node.name}@${node.version}`;
    const visit = (node: GemNode, currentPath: string, stack: Set<string>, scope: DependencyScope): void => {
      const existing = scopesByNode.get(node.key) || 'unknown';
      const scopeIncreased = scopeRank[scope] > scopeRank[existing];
      if (scopeIncreased) {scopesByNode.set(node.key, scope);}
      if (!recordDependencyPath(pathsByNode, node.key, currentPath) && !scopeIncreased) {return;}
      if (stack.has(node.key)) {return;}
      const nextStack = new Set(stack).add(node.key);
      for (const dependency of node.dependencies) {
        const child = resolveDependency(dependency);
        if (child) {
          recordDependencyParent(parentsByNode, child.key, identity(node));
          visit(child, `${currentPath} > ${identity(child)}`, nextStack, scope);
        } else {
          const requested = `${dependency.name}${dependency.requested ? ` (${dependency.requested})` : ''}`;
          const edge = `${node.key}\0${requested}\0${scope}`;
          if (!unresolvedEdges.has(edge)) {
            unresolvedEdges.add(edge);
            errors.push({
              file: rel,
              code: 'INVALID_MANIFEST',
              message: `Gemfile.lock cannot resolve reachable dependency ${requested} from ${identity(node)}`,
              scope,
            });
          }
        }
      }
    };
    for (const node of nodes) {
      const directScope = directByNode.get(node.key);
      if (directScope) {visit(node, identity(node), new Set(), directScope);}
    }
    for (const node of nodes) {
      const directScope = directByNode.get(node.key);
      addCoordinate(coordinates, {
        ecosystem: 'ruby', osvEcosystem: 'RubyGems', name: node.name, exactVersion: node.version,
        scope: directScope || scopesByNode.get(node.key) || 'unknown', direct: directScope !== undefined,
        manifestPath, lockfilePath: rel,
        dependencyPaths: pathsByNode.get(node.key) ? [...pathsByNode.get(node.key)!].sort() : [identity(node)],
        dependencyParents: [...(parentsByNode.get(node.key) || [])].sort(),
      });
    }
  } catch (error: unknown) {
    errors.push({
      file: rel,
      code: 'INVALID_MANIFEST',
      message: `Unable to parse Gemfile.lock: ${errorMessage(error)}`,
    });
  }
}

function parsePom(root: string, file: string, coordinates: DependencyCoordinate[], errors: PackageInventoryError[]): void {
  const rel = relative(root, file);
  try {
    let xml = readInventoryText(file).replace(/<!--[\s\S]*?-->/g, '');
    // Dependency declarations in comments, build plugins, and inactive profiles
    // are not application dependencies of the effective project model.
    const profileSections = xml.match(/<profiles(?:\s[^>]*)?>[\s\S]*?<\/profiles>/gi) || [];
    const hasProfileDependencies = profileSections.some(section => /<dependency(?:\s[^>]*)?>/i.test(section));
    if (hasProfileDependencies) {
      errors.push({
        file: rel,
        code: 'UNSUPPORTED_FORMAT',
        message: 'Maven profile dependencies require effective-model resolution',
      });
    }
    xml = xml
      .replace(/<build(?:\s[^>]*)?>[\s\S]*?<\/build>/gi, '')
      .replace(/<profiles(?:\s[^>]*)?>[\s\S]*?<\/profiles>/gi, '')
      .replace(/<reporting(?:\s[^>]*)?>[\s\S]*?<\/reporting>/gi, '');
    if (/<parent(?:\s[^>]*)?>[\s\S]*?<\/parent>/i.test(xml)) {
      errors.push({
        file: rel,
        code: 'UNSUPPORTED_FORMAT',
        message: 'Maven parent inheritance requires effective-model resolution',
        scope: 'runtime',
      });
    }
    const properties = new Map<string, string>();
    const propertiesBlock = xml.match(/<properties(?:\s[^>]*)?>([\s\S]*?)<\/properties>/)?.[1] || '';
    const propertyPattern = /<([A-Za-z_][A-Za-z0-9_.-]*)>\s*([^<]+?)\s*<\/\1>/g;
    for (const match of propertiesBlock.matchAll(propertyPattern)) {
      properties.set(match[1], match[2].trim());
    }
    const exactVersion = (value: string): string | undefined => {
      const normalized = value.trim();
      if (!normalized || normalized.includes('${') || normalized.includes('[') || normalized.includes(']') || /[(),]/.test(normalized) || /&[^;]+;/.test(normalized)) {return undefined;}
      if (/^(?:LATEST|RELEASE)$/i.test(normalized)) {return undefined;}
      return normalized;
    };
    const resolveVersion = (raw: string | undefined): string | undefined => {
      let value = raw?.trim();
      const visited = new Set<string>();
      while (value) {
        const property = value.match(/^\$\{([A-Za-z_][A-Za-z0-9_.-]*)\}$/)?.[1];
        if (!property) {return exactVersion(value);}
        if (visited.has(property)) {return undefined;}
        visited.add(property);
        value = properties.get(property)?.trim();
      }
      return undefined;
    };
    const dependencyName = (block: string): { group?: string; artifact?: string; name?: string } => {
      const group = block.match(/<groupId>\s*([^<\s]+)\s*<\/groupId>/)?.[1];
      const artifact = block.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/)?.[1];
      return { group, artifact, name: group && artifact ? `${group}:${artifact}` : undefined };
    };
    const managedVersions = new Map<string, string | undefined>();
    const dependencyManagementPattern = /<dependencyManagement(?:\s[^>]*)?>[\s\S]*?<\/dependencyManagement>/g;
    const dependencyManagement = xml.match(dependencyManagementPattern) || [];
    for (const section of dependencyManagement) {
      for (const block of section.match(/<dependency(?:\s[^>]*)?>[\s\S]*?<\/dependency>/g) || []) {
        const { name } = dependencyName(block);
        const version = resolveVersion(block.match(/<version>\s*([^<]+?)\s*<\/version>/)?.[1]);
        if (name) {managedVersions.set(name, version);}
      }
    }
    const dependencies = xml.replace(dependencyManagementPattern, '');
    const dependencyBlocks = dependencies.match(/<dependency(?:\s[^>]*)?>[\s\S]*?<\/dependency>/g) || [];
    const dependencyScopes: DependencyScope[] = [];
    for (const block of dependencyBlocks) {
      const { group, artifact, name } = dependencyName(block);
      const declaredScope = block.match(/<scope>\s*([^<\s]+)\s*<\/scope>/)?.[1].toLowerCase();
      const optional = /<optional>\s*true\s*<\/optional>/i.test(block);
      const scope: DependencyScope = ['test', 'provided', 'system', 'import'].includes(declaredScope || '')
        ? 'development'
        : optional
          ? 'optional'
          : !declaredScope || declaredScope === 'compile' || declaredScope === 'runtime'
            ? 'runtime'
            : 'unknown';
      dependencyScopes.push(scope);
      const declaredVersion = block.match(/<version>\s*([^<]+?)\s*<\/version>/)?.[1];
      const version = declaredVersion ? resolveVersion(declaredVersion) : name ? managedVersions.get(name) : undefined;
      if (!group || !artifact || !name) {continue;}
      if (!version) {
        errors.push({
          file: rel,
          code: 'UNRESOLVED_VERSION',
          message: `Maven dependency version is unresolved for ${name}`,
          scope,
        });
        continue;
      }
      addCoordinate(coordinates, {
        ecosystem: 'maven', osvEcosystem: 'Maven', name, exactVersion: version,
        scope, direct: true,
        manifestPath: rel, lockfilePath: rel, dependencyPaths: [name],
      });
    }
    if (dependencyBlocks.length > 0) {
      errors.push({
        file: rel,
        code: 'UNSUPPORTED_FORMAT',
        message: 'Maven dependency inventory is direct-POM-only; transitive coverage requires effective-model resolution',
        scope: dependencyScopes.every(scope => scope === 'development')
          ? 'development'
          : dependencyScopes.includes('runtime')
            ? 'runtime'
            : dependencyScopes.includes('optional') ? 'optional' : 'unknown',
      });
    }
  } catch (error: any) {
    errors.push({ file: rel, code: 'INVALID_MANIFEST', message: `Unable to parse Maven POM: ${error?.message || error}` });
  }
}

function mergeCoordinates(coordinates: DependencyCoordinate[]): DependencyCoordinate[] {
  const merged = new Map<string, DependencyCoordinate>();
  const declarations = new Map<string, Map<string, DependencyScope>>();
  const scopeRank: Record<DependencyScope, number> = { unknown: 0, development: 1, optional: 2, runtime: 3 };
  for (const coordinate of coordinates) {
    const key = [
      coordinate.ecosystem,
      coordinate.name,
      coordinate.exactVersion,
      coordinate.lockfilePath,
    ].join('\0');
    if (coordinate.direct) {
      const pairs = declarations.get(key) || new Map<string, DependencyScope>();
      pairs.set(coordinate.manifestPath, coordinate.scope);
      declarations.set(key, pairs);
    }
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...coordinate });
    } else {
      existing.direct ||= coordinate.direct;
      if (scopeRank[coordinate.scope] > scopeRank[existing.scope]) {existing.scope = coordinate.scope;}
      existing.dependencyPaths = [...new Set([...existing.dependencyPaths, ...coordinate.dependencyPaths])]
        .sort()
        .slice(0, MAX_DEPENDENCY_PATHS_PER_COORDINATE);
      if (existing.dependencyParents !== undefined || coordinate.dependencyParents !== undefined) {
        existing.dependencyParents = [...new Set([
          ...(existing.dependencyParents || []),
          ...(coordinate.dependencyParents || []),
        ])].sort();
      }
      if (coordinate.installScript) {existing.installScript = true;}
      if (coordinate.manifestPath < existing.manifestPath) {existing.manifestPath = coordinate.manifestPath;}
      if (coordinate.lockfilePath < existing.lockfilePath) {existing.lockfilePath = coordinate.lockfilePath;}
    }
  }
  for (const [key, pairs] of declarations) {
    const coordinate = merged.get(key);
    if (!coordinate || (pairs.size === 1 && pairs.get(coordinate.manifestPath) === coordinate.scope)) {continue;}
    coordinate.directDeclarations = [...pairs]
      .map(([manifestPath, scope]) => ({manifestPath, scope}))
      .sort((left, right) => left.manifestPath.localeCompare(right.manifestPath));
  }
  return [...merged.values()].sort((a, b) =>
    `${a.osvEcosystem}\0${a.name}\0${a.exactVersion}\0${a.lockfilePath}\0${a.scope}`.localeCompare(
      `${b.osvEcosystem}\0${b.name}\0${b.exactVersion}\0${b.lockfilePath}\0${b.scope}`
    )
  );
}

function inventoryDigest(coordinates: DependencyCoordinate[]): string {
  return createHash('sha256').update(JSON.stringify(coordinates.map(coordinate => ({
    ecosystem: coordinate.osvEcosystem,
    name: coordinate.name,
    version: coordinate.exactVersion,
    lockfilePath: coordinate.lockfilePath,
    scope: coordinate.scope,
  })))).digest('hex');
}

function ecosystemForInventoryFile(file: string): PackageEcosystem | undefined {
  if (isRequirementsInventoryFile(file)) {return 'pip';}
  switch (path.basename(file)) {
    case 'package-lock.json':
    case 'npm-shrinkwrap.json':
    case 'package.json':
    case 'pnpm-lock.yaml':
    case 'yarn.lock':
    case 'bun.lock':
    case 'bun.lockb':
      return 'npm';
    case 'pyproject.toml':
    case 'poetry.lock':
    case 'uv.lock':
    case 'Pipfile':
    case 'Pipfile.lock':
    case 'setup.py':
    case 'setup.cfg':
      return 'pip';
    case 'go.mod':
    case 'go.work':
      return 'go';
    case 'Gemfile.lock':
    case 'Gemfile':
      return 'ruby';
    case 'Cargo.lock':
    case 'Cargo.toml':
      return 'cargo';
    case 'pom.xml':
      return 'maven';
    default:
      return undefined;
  }
}

function requirementsInventoryCoversDirectory(
  directory: string,
  inventoryFiles: ReadonlySet<string>
): boolean {
  for (const file of inventoryFiles) {
    if (!isRequirementsInventoryFile(file)) {continue;}
    const relativeFile = path.relative(directory, file);
    if (relativeFile.startsWith(`..${path.sep}`) || relativeFile === '..' || path.isAbsolute(relativeFile)) {
      continue;
    }
    const segments = relativeFile.split(path.sep);
    if (segments.length === 1 || segments[0].toLowerCase() === 'requirements') {return true;}
  }
  return false;
}

function normalizeTomlTablePath(value: string): string {
  return value.split('.').map(rawSegment => {
    const segment = rawSegment.trim();
    if (segment.startsWith("'") && segment.endsWith("'")) {
      return segment.slice(1, -1);
    }
    if (segment.startsWith('"') && segment.endsWith('"')) {
      try {
        const parsed = JSON.parse(segment) as unknown;
        return typeof parsed === 'string' ? parsed : segment;
      } catch {
        return segment;
      }
    }
    return segment;
  }).join('.').toLowerCase();
}

function pyprojectDeclaresDependencies(file: string): boolean {
  let section = '';
  for (const rawLine of readInventoryText(file).split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '').trim();
    if (!line) {continue;}
    const sectionMatch = line.match(/^\[([^\]]+)]$/);
    if (sectionMatch) {
      section = normalizeTomlTablePath(sectionMatch[1]);
      if (section === 'project.optional-dependencies' || section === 'dependency-groups' ||
        /^tool\.(?:poetry|pdm)(?:\..+)?\.dependencies$/.test(section)) {
        return true;
      }
      continue;
    }
    if (section === 'project' && /^dependencies\s*=/.test(line)) {return true;}
    if (!section && /^(?:project|"project"|'project')\s*\.\s*(?:(?:dependencies|"dependencies"|'dependencies')\s*=|(?:optional-dependencies|"optional-dependencies"|'optional-dependencies')\s*\.)/.test(line)) {
      return true;
    }
  }
  return false;
}

function setupCfgDeclaresDependencies(file: string): boolean {
  let section = '';
  for (const rawLine of readInventoryText(file).split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '').trim();
    if (!line) {continue;}
    const sectionMatch = line.match(/^\[([^\]]+)]$/);
    if (sectionMatch) {
      section = sectionMatch[1].trim().toLowerCase();
      continue;
    }
    const key = line.match(/^([a-z0-9_-]+)\s*[:=]/i)?.[1]?.toLowerCase();
    if ((section === 'options' && (key === 'install_requires' || key === 'setup_requires')) ||
      (section === 'options.extras_require' && key !== undefined)) {
      return true;
    }
  }
  return false;
}

function stripTomlComments(content: string): string {
  let result = '';
  let quote: '"' | "'" | undefined;
  let multiline = false;
  let escaped = false;
  for (let index = 0; index < content.length; index++) {
    const character = content[index];
    if (quote) {
      result += character;
      if (escaped) {
        escaped = false;
      } else if (quote === '"' && character === '\\') {
        escaped = true;
      } else if (multiline && content.slice(index, index + 3) === quote.repeat(3)) {
        result += content.slice(index + 1, index + 3);
        index += 2;
        quote = undefined;
        multiline = false;
      } else if (!multiline && character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      multiline = content.slice(index, index + 3) === character.repeat(3);
      result += multiline ? content.slice(index, index + 3) : character;
      if (multiline) {index += 2;}
      continue;
    }
    if (character === '#') {
      while (index < content.length && content[index] !== '\n') {index++;}
      if (index < content.length) {result += '\n';}
      continue;
    }
    result += character;
  }
  return result;
}

function cargoWorkspacePatterns(manifest: string, key: 'members' | 'exclude'): string[] {
  try {
    const content = stripTomlComments(readInventoryText(manifest));
    const section = content.match(/(?:^|\n)\s*\[workspace\]\s*\n([\s\S]*?)(?=\n\s*\[[^\]]+\]|$)/)?.[1];
    const array = section?.match(new RegExp(`(?:^|\\n)\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`))?.[1];
    if (!array) {return [];}
    return [...array.matchAll(/"([^"]+)"|'([^']+)'/g)].map(match => match[1] || match[2]);
  } catch {
    return [];
  }
}

function cargoManifestHasWorkspace(manifest: string): boolean {
  try {
    return /(?:^|\n)\s*\[workspace]\s*(?:\n|$)/.test(stripTomlComments(readInventoryText(manifest)));
  } catch {
    return false;
  }
}

type CargoManifestRecord = {section: string; name: string; value: string};

function cargoManifestLines(manifest: string): CargoManifestRecord[] {
  const records: CargoManifestRecord[] = [];
  let section = '';
  for (const rawLine of stripTomlComments(readInventoryText(manifest)).split(/\r?\n/)) {
    const sectionMatch = rawLine.trim().match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {section = sectionMatch[1].trim(); continue;}
    const dependency = rawLine.match(/^\s*((?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+))*)\s*=\s*(.+)$/);
    if (dependency) {
      const keys = dependency[1].match(/"[^"]+"|'[^']+'|[A-Za-z0-9_-]+/g)!
        .map(key => key.replace(/^['"]|['"]$/g, ''));
      const dottedDependency = keys.length > 1 && /(?:^|\.)(?:dependencies|dev-dependencies|build-dependencies)$/.test(section);
      records.push({
        section: dottedDependency ? `${section}.${keys[0]}` : section,
        name: dottedDependency ? keys.slice(1).join('.') : keys[0],
        value: dependency[2].trim(),
      });
    }
  }
  return records;
}

function cargoManifestDependencies(manifest: string): CargoManifestRecord[] {
  const records = cargoManifestLines(manifest);
  const dependencies = records.filter(record =>
    record.section === 'workspace.dependencies' ||
    record.section === 'dependencies' ||
    record.section === 'dev-dependencies' ||
    record.section === 'build-dependencies' ||
    record.section.endsWith('.dependencies') ||
    record.section.endsWith('.dev-dependencies') ||
    record.section.endsWith('.build-dependencies')
  );
  const tableValues = new Map<string, CargoManifestRecord[]>();
  for (const record of records) {
    const match = record.section.match(/^(?:(.*)\.)?(dependencies|dev-dependencies|build-dependencies)\.([^.]+)$/);
    if (!match) {continue;}
    const values = tableValues.get(record.section) || [];
    values.push(record);
    tableValues.set(record.section, values);
  }
  for (const [section, values] of tableValues) {
    const match = section.match(/^(?:(.*)\.)?(dependencies|dev-dependencies|build-dependencies)\.([^.]+)$/)!;
    const prefix = match[1] ? `${match[1]}.` : '';
    dependencies.push({
      section: `${prefix}${match[2]}`,
      name: match[3].replace(/^['"]|['"]$/g, ''),
      value: `{ ${values.map(value => `${value.name} = ${value.value}`).join(', ')} }`,
    });
  }
  return dependencies;
}

function cargoPathDependencies(
  manifest: string,
  workspaceManifest: string
): Array<{path: string; baseDirectory: string}> {
  const paths: Array<{path: string; baseDirectory: string}> = [];
  try {
    const records = cargoManifestDependencies(manifest);
    const workspacePaths = new Map(cargoManifestDependencies(workspaceManifest)
      .filter(record => record.section === 'workspace.dependencies')
      .flatMap(record => {
        const requestedPath = record.value.match(/\bpath\s*=\s*["']([^"']+)["']/)?.[1];
        return requestedPath ? [[record.name, requestedPath] as [string, string]] : [];
      }));
    for (const record of records) {
      if (record.section.startsWith('workspace.')) {continue;}
      const requestedPath = record.value.match(/\bpath\s*=\s*["']([^"']+)["']/)?.[1];
      if (requestedPath && !/\bworkspace\s*=\s*true\b/.test(record.value)) {
        paths.push({path: requestedPath, baseDirectory: path.dirname(manifest)});
      }
      if (/\bworkspace\s*=\s*true\b/.test(record.value)) {
        const inheritedPath = workspacePaths.get(record.name);
        if (inheritedPath) {paths.push({path: inheritedPath, baseDirectory: path.dirname(workspaceManifest)});}
      }
    }
  } catch {
    return [];
  }
  return paths;
}

function cargoImplicitWorkspaceManifests(
  workspaceManifest: string,
  workspaceDirectory: string,
  excluded: string[],
  inventoryFiles: ReadonlySet<string>
): Set<string> {
  const manifests = new Set<string>();
  if (!inventoryFiles.has(workspaceManifest) || !cargoManifestHasWorkspace(workspaceManifest)) {return manifests;}
  const pending = [workspaceManifest];
  const members = cargoWorkspacePatterns(workspaceManifest, 'members');
  for (const candidate of inventoryFiles) {
    if (path.basename(candidate) !== 'Cargo.toml' || candidate === workspaceManifest) {continue;}
    const relativeDirectory = relative(workspaceDirectory, path.dirname(candidate));
    if (members.some(pattern => yarnWorkspacePatternMatches(pattern, relativeDirectory)) &&
      !excluded.some(pattern => yarnWorkspacePatternMatches(pattern, relativeDirectory))) {
      pending.push(candidate);
    }
  }
  const visited = new Set<string>();
  while (pending.length > 0) {
    const manifest = pending.pop()!;
    if (visited.has(manifest)) {continue;}
    visited.add(manifest);
    for (const dependency of cargoPathDependencies(manifest, workspaceManifest)) {
      let candidateDirectory: string;
      try {
        candidateDirectory = fs.realpathSync(path.resolve(dependency.baseDirectory, dependency.path));
      } catch {
        continue;
      }
      if (!isWithinRoot(workspaceDirectory, candidateDirectory)) {continue;}
      const relativeDirectory = relative(workspaceDirectory, candidateDirectory);
      if (excluded.some(pattern => yarnWorkspacePatternMatches(pattern, relativeDirectory))) {continue;}
      const candidate = path.join(candidateDirectory, 'Cargo.toml');
      if (!inventoryFiles.has(candidate)) {continue;}
      manifests.add(candidate);
      pending.push(candidate);
    }
  }
  return manifests;
}

function hasCoveringCargoLock(root: string, manifest: string, inventoryFiles: ReadonlySet<string>): boolean {
  const manifestDirectory = path.dirname(manifest);
  let directory = path.dirname(manifest);
  while (isWithinRoot(root, directory)) {
    if (inventoryFiles.has(path.join(directory, 'Cargo.lock'))) {
      if (directory === manifestDirectory) {return true;}
      const workspaceManifest = path.join(directory, 'Cargo.toml');
      const relativeDirectory = relative(directory, manifestDirectory);
      const members = inventoryFiles.has(workspaceManifest) ? cargoWorkspacePatterns(workspaceManifest, 'members') : [];
      const excluded = inventoryFiles.has(workspaceManifest) ? cargoWorkspacePatterns(workspaceManifest, 'exclude') : [];
      if (members.some(pattern => yarnWorkspacePatternMatches(pattern, relativeDirectory)) &&
        !excluded.some(pattern => yarnWorkspacePatternMatches(pattern, relativeDirectory))) {
        return true;
      }
      if (cargoImplicitWorkspaceManifests(workspaceManifest, directory, excluded, inventoryFiles).has(manifest)) {
        return true;
      }
    }
    if (directory === root) {break;}
    directory = path.dirname(directory);
  }
  return false;
}

export function filterPackageInventory(inventory: PackageInventory, filter: PackageInventoryFilter): PackageInventory {
  const coordinates = inventory.coordinates.filter(coordinate =>
    (!filter.ecosystems || filter.ecosystems.includes(coordinate.ecosystem)) &&
    (filter.scope !== 'runtime' || coordinate.scope !== 'development')
  );
  const errors = inventory.errors.filter(error => {
    if (filter.scope === 'runtime' && error.scope === 'development') {return false;}
    if (!filter.ecosystems) {return true;}
    const ecosystem = error.ecosystem || ecosystemForInventoryFile(error.file);
    return ecosystem === undefined || filter.ecosystems.includes(ecosystem);
  });
  return { ...inventory, coordinates, errors, digest: inventoryDigest(coordinates) };
}

// Requirement and source text can carry URL credentials; drop the userinfo before cutting it short,
// so a cut cannot hide the '@' that marks it.
function excerpt(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1').slice(0, 120);
}

export function collectPackageInventory(repoPath: string = process.cwd()): PackageInventory {
  const root = fs.realpathSync(repoPath);
  if (!fs.statSync(root).isDirectory()) {throw new Error(`Repository path is not a directory: ${repoPath}`);}
  const coordinates: DependencyCoordinate[] = [];
  const errors: PackageInventoryError[] = [];
  const cache: PackageInventoryCache = {
    parsedLockData: new Map(),
    yarnWorkspaceDirectories: new Map(),
  };
  const files = findInventoryFiles(root, errors).filter(file => {
    try {
      if (!isWithinRoot(root, fs.realpathSync(file))) {
        throw new Error('resolved target is outside the repository');
      }
      return true;
    } catch (error: unknown) {
      errors.push({
        file: relative(root, file),
        code: 'INVALID_MANIFEST',
        message: `Unable to resolve inventory file: ${errorMessage(error)}`,
      });
      return false;
    }
  });
  const names = new Set(files.map(file => relative(root, file)));
  const inventoryFiles = new Set(files);
  const requirementFiles = files.filter(isRequirementsInventoryFile);
  const requirementFileSet = new Set(requirementFiles);
  const requirementIncludes = new Map<string, Set<string>>();
  const includedRequirementFiles = new Set<string>();
  for (const file of requirementFiles) {
    try {
      for (const rawLine of readInventoryText(file).split(/\r?\n/)) {
        const include = rawLine.trim().match(/^(?:-r|--requirement)(?:=|\s+)(.+)$/);
        if (!include) {continue;}
        const included = fs.realpathSync(path.resolve(path.dirname(file), include[1].trim()));
        if (!isWithinRoot(root, included) || !requirementFileSet.has(included)) {continue;}
        includedRequirementFiles.add(included);
        const includes = requirementIncludes.get(file) || new Set<string>();
        includes.add(included);
        requirementIncludes.set(file, includes);
      }
    } catch {
      // parseRequirements reports unreadable or unresolved includes with context.
    }
  }
  const requirementRoots = new Set(requirementFiles.filter(file => !includedRequirementFiles.has(file)));
  const coveredRequirements = new Set<string>();
  const markRequirementTree = (file: string): void => {
    if (coveredRequirements.has(file)) {return;}
    coveredRequirements.add(file);
    for (const included of requirementIncludes.get(file) || []) {markRequirementTree(included);}
  };
  for (const file of requirementRoots) {markRequirementTree(file);}
  for (const file of requirementFiles) {
    if (coveredRequirements.has(file)) {continue;}
    requirementRoots.add(file);
    markRequirementTree(file);
  }
  const workspacePackagesByLock = new Map<string, Map<string, string | undefined>>();
  const uvCoveredProjects = new Set<string>();
  // uv records workspace ownership in the lockfile, so read it before checking pyproject coverage.
  for (const file of files.filter(candidate => path.basename(candidate) === 'uv.lock')) {
    const lockfile = relative(root, file);
    const adjacentProject = path.posix.join(path.posix.dirname(lockfile), 'pyproject.toml');
    try {
      const inventory = inventoryFromUv(readInventoryText(file, {noFollow: true}), lockfile, names,
        project => readInventoryText(path.join(root, project), {noFollow: true}));
      for (const coordinate of inventory.coordinates) {addCoordinate(coordinates, coordinate);}
      for (const error of inventory.errors) {errors.push(error);}
      for (const project of inventory.coveredManifests ?? []) {uvCoveredProjects.add(project);}
    } catch (error) {
      errors.push({file: lockfile, ecosystem: 'pip', code: error instanceof UnsupportedLockfile ? 'UNSUPPORTED_FORMAT' : 'INVALID_MANIFEST',
        message: error instanceof UnsupportedLockfile ? error.message : 'Unable to parse uv.lock'});
    }
    uvCoveredProjects.add(adjacentProject);
  }

  for (const file of files) {
    const name = path.basename(file);
    if (name === 'package-lock.json' || name === 'npm-shrinkwrap.json') {parseNpmLock(root, file, coordinates, errors, cache);}
    else if (name === 'bun.lock') {
      const lockfile = relative(root, file);
      try {
        const inventory = inventoryFromBun(readParsedLockData(file, cache), lockfile);
        for (const coordinate of inventory.coordinates) {addCoordinate(coordinates, coordinate);}
        for (const error of inventory.errors) {errors.push(error);}
      } catch (error) {
        errors.push({file: lockfile, ecosystem: 'npm', code: error instanceof UnsupportedLockfile ? 'UNSUPPORTED_FORMAT' : 'INVALID_MANIFEST',
          message: error instanceof UnsupportedLockfile ? error.message : 'Unable to parse bun.lock'});
      }
    }
    else if (name === 'bun.lockb' && !inventoryFiles.has(path.join(path.dirname(file), 'bun.lock'))) {
      errors.push({file: relative(root, file), ecosystem: 'npm', code: 'UNSUPPORTED_FORMAT',
        message: 'Binary bun.lockb is unsupported; convert it to a text bun.lock to scan resolved dependencies'});
    }
    else if (name === 'pnpm-lock.yaml') {parsePnpmLock(root, file, coordinates, errors, cache);}
    else if (name === 'yarn.lock') {parseYarnLock(root, file, coordinates, errors, cache);}
    else if (requirementRoots.has(file)) {parseRequirements(root, file, coordinates, errors);}
    else if (name === 'pyproject.toml') {
      const directory = path.dirname(file);
      const covered = uvCoveredProjects.has(relative(root, file)) || requirementsInventoryCoversDirectory(directory, inventoryFiles) ||
        inventoryFiles.has(path.join(directory, 'poetry.lock'));
      if (!covered) {
        try {
          if (pyprojectDeclaresDependencies(file)) {
            errors.push({
              file: relative(root, file), ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
              message: 'pyproject.toml dependency inventory is unsupported without an adjacent requirements.txt; Python dependency coverage is incomplete',
            });
          }
        } catch (error: unknown) {
          errors.push({
            file: relative(root, file), ecosystem: 'pip', code: 'INVALID_MANIFEST',
            message: `Unable to inspect pyproject.toml dependency declarations: ${errorMessage(error)}`,
          });
        }
      }
    }
    else if (name === 'poetry.lock') {
      errors.push({
        file: relative(root, file), ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
        message: 'Poetry lockfile inventory is unsupported; Python dependency coverage is incomplete',
      });
    }
    else if (name === 'Pipfile.lock') {
      errors.push({
        file: relative(root, file), ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
        message: 'Pipenv lockfile inventory is unsupported; Python dependency coverage is incomplete',
      });
    }
    else if (name === 'Pipfile' &&
      !inventoryFiles.has(path.join(path.dirname(file), 'Pipfile.lock')) &&
      !requirementsInventoryCoversDirectory(path.dirname(file), inventoryFiles)) {
      errors.push({
        file: relative(root, file), ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
        message: 'Pipfile has no supported adjacent dependency inventory; Python dependency coverage is incomplete',
      });
    }
    else if (name === 'setup.py') {
      errors.push({
        file: relative(root, file), ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
        message: `${name} dependency inventory is not inspected or executed; Python dependency coverage is incomplete`,
      });
    }
    else if (name === 'setup.cfg') {
      try {
        if (setupCfgDeclaresDependencies(file)) {
          errors.push({
            file: relative(root, file), ecosystem: 'pip', code: 'UNSUPPORTED_FORMAT',
            message: 'setup.cfg dependency declarations are unsupported; Python dependency coverage is incomplete',
          });
        }
      } catch (error: unknown) {
        errors.push({
          file: relative(root, file), ecosystem: 'pip', code: 'INVALID_MANIFEST',
          message: `Unable to inspect setup.cfg dependency declarations: ${errorMessage(error)}`,
        });
      }
    }
    else if (name === 'go.mod') {parseGoMod(root, file, coordinates, errors);}
    else if (name === 'go.work') {
      errors.push({
        file: relative(root, file), ecosystem: 'go', code: 'UNSUPPORTED_FORMAT',
        message: 'Go workspace resolution is unsupported; go.work use and replace directives make dependency coverage incomplete',
      });
    }
    else if (name === 'Cargo.lock') {parseCargoLock(root, file, coordinates, errors, inventoryFiles);}
    else if (name === 'Gemfile.lock') {parseGemfileLock(root, file, coordinates, errors);}
    else if (name === 'Cargo.toml' && !hasCoveringCargoLock(root, file, inventoryFiles)) {
      errors.push({file: relative(root, file), code: 'UNSUPPORTED_FORMAT', message: 'Cargo.toml has no adjacent Cargo.lock or ancestor workspace lock; dependency coverage is incomplete'});
    }
    else if (name === 'Gemfile' && !inventoryFiles.has(path.join(path.dirname(file), 'Gemfile.lock'))) {
      errors.push({file: relative(root, file), code: 'UNSUPPORTED_FORMAT', message: 'Gemfile has no adjacent Gemfile.lock; dependency coverage is incomplete'});
    }
    else if (name === 'pom.xml') {parsePom(root, file, coordinates, errors);}
  }
  for (const file of files.filter(file => path.basename(file) === 'package.json')) {
    parseExactPackageJson(root, file, coordinates, errors, workspacePackagesByLock, cache);
  }

  const normalized = mergeCoordinates(coordinates);
  const digest = inventoryDigest(normalized);

  return {
    repository: root,
    coordinates: normalized,
    manifests: [...names].sort(),
    errors: errors.map(error => ({
      ...error,
      ecosystem: error.ecosystem || ecosystemForInventoryFile(error.file),
    })),
    digest,
  };
}
