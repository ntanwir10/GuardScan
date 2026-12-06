// Works out the project's own license and whether it is proprietary or open source.
import * as fs from 'fs';
import * as path from 'path';
import { parse as parseToml } from 'smol-toml';
import { readInventoryText } from './package-inventory';

export type ProjectType = 'proprietary' | 'open-source';

export interface ProjectLicense {
  /** SPDX identifier or expression as declared, or `proprietary` when none is. */
  license: string;
  projectType: ProjectType;
  source: 'config' | 'package.json' | 'pyproject.toml' | 'Cargo.toml' | 'composer.json' | 'pom.xml' | 'gemspec' | 'assumed';
  /** True when no license was declared and `proprietary` is only a default. */
  assumed: boolean;
}

const MAX_MANIFEST_BYTES = 1024 * 1024;
const NOT_OPEN_SOURCE = /^(?:unlicensed|proprietary|commercial|see license in .{1,200})$/i;

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readManifest(repoPath: string, name: string): string | undefined {
  try {
    return readInventoryText(path.join(repoPath, name), {maxBytes: MAX_MANIFEST_BYTES, noFollow: true});
  } catch {
    return undefined; // Missing or unreadable: the next manifest, then the assumption, decides.
  }
}

function json(repoPath: string, name: string): Record<string, unknown> | undefined {
  const raw = readManifest(repoPath, name);
  try {return raw === undefined ? undefined : record(JSON.parse(raw));} catch {return undefined;}
}

function toml(repoPath: string, name: string): Record<string, unknown> | undefined {
  const raw = readManifest(repoPath, name);
  try {return raw === undefined ? undefined : parseToml(raw);} catch {return undefined;}
}

/** package.json: `license` string, the legacy `{type}` object, or the legacy `licenses` array. */
function fromPackageJson(data: Record<string, unknown>): string | undefined {
  const license = data.license;
  if (Array.isArray(data.licenses) && license === undefined) {
    const types = data.licenses.map(item => text(record(item)?.type)).filter((item): item is string => !!item);
    return types.length ? (types.length === 1 ? types[0] : `(${types.join(' OR ')})`) : undefined;
  }
  return text(license) ?? text(record(license)?.type);
}

/** pyproject.toml: PEP 639 `project.license` string, PEP 621 `{text}`, or Poetry's `tool.poetry.license`. */
function fromPyproject(data: Record<string, unknown>): string | undefined {
  const declared = record(data.project)?.license;
  return text(declared) ?? text(record(declared)?.text) ?? text(record(record(data.tool)?.poetry)?.license);
}

/** composer.json: a string, or an array of alternatives. */
function fromComposer(data: Record<string, unknown>): string | undefined {
  const license = data.license;
  if (Array.isArray(license)) {
    const ids = license.map(text).filter((item): item is string => !!item);
    return ids.length ? (ids.length === 1 ? ids[0] : `(${ids.join(' OR ')})`) : undefined;
  }
  return text(license);
}

/** Drops XML comments in one pass; an unterminated comment drops the rest. */
function stripXmlComments(raw: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = raw.indexOf('<!--', from);
    if (open < 0) {return out + raw.slice(from);}
    out += raw.slice(from, open);
    const close = raw.indexOf('-->', open + 4);
    if (close < 0) {return out;}
    from = close + 3;
  }
}

/** pom.xml: `<licenses><license><name>`; SPDX-looking names win, else the first name. Bounded text scan, no XML parser. */
function fromPom(source: string): string | undefined {
  const raw = stripXmlComments(source);
  const start = raw.indexOf('<licenses>');
  const end = start < 0 ? -1 : raw.indexOf('</licenses>', start);
  if (end < 0) {return undefined;}
  const names: string[] = [];
  // One bounded capture, trimmed in code: no overlapping quantifiers to backtrack on.
  for (const match of raw.slice(start, end).replace(/<!\[CDATA\[([^\]]{0,300})\]\]>/g, '$1').matchAll(/<name>([^<]{0,300})<\/name>/g)) {
    const name = match[1].trim();
    if (name) {names.push(name);}
    if (names.length >= 10) {break;}
  }
  const spdx = names.filter(name => /^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(name));
  return spdx.length ? (spdx.length === 1 ? spdx[0] : `(${spdx.join(' OR ')})`) : names[0];
}

/** *.gemspec: `spec.license = 'MIT'` or `spec.licenses = ['MIT', 'Apache-2.0']`. */
function fromGemspec(source: string): string | undefined {
  // Ruby comments run to end of line; a `#` inside a license string is not a real case.
  const raw = source.replace(/^[ \t]*#.*$/gm, '').replace(/[ \t]#[^\n'"]*$/gm, '');
  const list = /\.licenses\s*=\s*\[([^\]]{0,500})\]/.exec(raw)?.[1];
  const ids = list
    ? [...list.matchAll(/(['"])([^'"\n]{1,100})\1/g)].map(match => match[2].trim()).filter(Boolean)
    : [/\.license\s*=\s*(['"])([^'"\n]{1,100})\1/.exec(raw)?.[2]?.trim() ?? ''].filter(Boolean);
  return ids.length ? (ids.length === 1 ? ids[0] : `(${ids.join(' OR ')})`) : undefined;
}

function gemspecName(repoPath: string): string | undefined {
  try {
    return fs.readdirSync(repoPath).filter(name => name.endsWith('.gemspec')).sort()[0];
  } catch {
    return undefined;
  }
}

// Only a GPL-family project license can absorb strong-copyleft dependencies; permissive and other licenses
// keep the proprietary risk rules, so a GPL dependency in an MIT project is still reported.
const ABSORBS_COPYLEFT = /(?:^|[^A-Za-z0-9])(?:AGPL|GPL)(?=$|[^A-Za-z0-9])/i;

function classified(license: string, source: ProjectLicense['source']): ProjectLicense {
  const projectType = !NOT_OPEN_SOURCE.test(license) && ABSORBS_COPYLEFT.test(license) ? 'open-source' : 'proprietary';
  return {license, projectType, source, assumed: false};
}

/**
 * The project's own license. An explicit `override` (configuration `projectLicense`) wins, then the
 * first manifest that declares one. With none declared it is `proprietary`, flagged `assumed` so callers report it.
 */
export function resolveProjectLicense(repoPath: string, override?: string): ProjectLicense {
  const configured = text(override);
  if (configured) {return classified(configured, 'config');}
  const candidates: Array<[ProjectLicense['source'], () => string | undefined]> = [
    ['package.json', () => { const data = json(repoPath, 'package.json'); return data && fromPackageJson(data); }],
    ['pyproject.toml', () => { const data = toml(repoPath, 'pyproject.toml'); return data && fromPyproject(data); }],
    ['Cargo.toml', () => text(record(toml(repoPath, 'Cargo.toml')?.package)?.license)],
    ['composer.json', () => { const data = json(repoPath, 'composer.json'); return data && fromComposer(data); }],
    ['pom.xml', () => { const raw = readManifest(repoPath, 'pom.xml'); return raw === undefined ? undefined : fromPom(raw); }],
    ['gemspec', () => {
      const name = gemspecName(repoPath);
      const raw = name && readManifest(repoPath, name);
      return raw ? fromGemspec(raw) : undefined;
    }],
  ];
  for (const [source, read] of candidates) {
    const license = read();
    if (license) {return classified(license, source);}
  }
  return {license: 'proprietary', projectType: 'proprietary', source: 'assumed', assumed: true};
}

/** One-line notice for a defaulted license; undefined when the license was declared. */
export function projectLicenseNotice(resolved: ProjectLicense): string | undefined {
  return resolved.assumed
    ? 'No project license declared (package.json, pyproject.toml, Cargo.toml, composer.json, pom.xml, *.gemspec or the projectLicense setting); assuming proprietary for license checks.'
    : undefined;
}
