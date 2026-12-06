import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client as ClientV2 } from '@modelcontextprotocol/client';
import { StdioClientTransport as StdioV2 } from '@modelcontextprotocol/client/stdio';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as StdioV1 } from '@modelcontextprotocol/sdk/client/stdio.js';
import { validateRelativePaths } from '../../src/commands/mcp';

// Synthetic fixture only. Keep the marker out of the test's own source.
const credential = ['AK', 'IA', 'ZQ7M', '4X86', 'KTP2', 'VJ9N'].join('');
const cli = path.resolve(__dirname, '../../dist/index.js');
const TOOLS = ['explain_rule', 'list_rules', 'scan', 'security'];
const env = { ...process.env, GUARDSCAN_NO_TELEMETRY: 'true', GUARDSCAN_OFFLINE: 'true', NO_COLOR: '1' } as Record<string, string>;
let repository: string;

jest.setTimeout(60000);

beforeAll(() => {
  repository = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-mcp-')));
  fs.writeFileSync(path.join(repository, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(repository, 'example.js'), `const key = "${credential}";\neval(input);\n`);
});
afterAll(() => fs.rmSync(repository, { recursive: true, force: true }));

type Caller = { callTool(p: { name: string; arguments: Record<string, unknown> }): Promise<unknown> };
const textOf = (result: unknown): { text: string; isError: boolean } => {
  const r = result as { content: { text: string }[]; isError?: boolean };
  return { text: r.content[0].text, isError: r.isError === true };
};

async function exerciseTools(client: Caller & { listTools(): Promise<{ tools: { name: string }[] }> }): Promise<void> {
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(TOOLS);

  const rules = textOf(await client.callTool({ name: 'list_rules', arguments: {} }));
  expect(rules.isError).toBe(false);
  const listed = JSON.parse(rules.text).rules as { id: string }[];
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.map(rule => rule.id)).toEqual(listed.map(rule => rule.id).sort());

  const explained = textOf(await client.callTool({ name: 'explain_rule', arguments: { id: listed[0].id } }));
  expect(explained.isError).toBe(false);
  expect(textOf(await client.callTool({ name: 'explain_rule', arguments: { id: 'no-such-rule' } })).isError).toBe(true);

  for (const name of ['security', 'scan']) {
    const report = textOf(await client.callTool({ name, arguments: {} }));
    expect(report.isError).toBe(false);
    expect(JSON.parse(report.text).security.findings.some((finding: { file: string }) => finding.file === 'example.js')).toBe(true);
    expect(report.text).not.toContain(credential);
  }
  const high = textOf(await client.callTool({ name: 'security', arguments: { files: ['example.js'], minSeverity: 'high' } }));
  expect(high.isError).toBe(false);
  expect(high.text).not.toContain(credential);

  for (const files of [['../outside'], ['/etc/passwd'], ['a/../../b'], ['--output=x']]) {
    expect(textOf(await client.callTool({ name: 'security', arguments: { files } })).isError).toBe(true);
  }
  expect(textOf(await client.callTool({ name: 'security', arguments: { files: [5] } })).isError).toBe(true);
}

describe('guardscan mcp', () => {
  it('keeps the server process off the network even when config enables telemetry and online mode', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-mcp-home-'));
    const log = path.join(home, 'network.log');
    const hook = path.join(home, 'hook.js');
    // Records every socket connect and fetch attempt in the process.
    fs.writeFileSync(hook, `const fs=require('fs'),net=require('net');
const note=what=>fs.appendFileSync(${JSON.stringify(log)},what+'\\n');
const connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...a){note('connect');return connect.apply(this,a);};
const f=globalThis.fetch;globalThis.fetch=(...a)=>{note('fetch');return f(...a);};`);
    const homeEnv = { ...env, GUARDSCAN_HOME: home, NODE_OPTIONS: `--require ${hook}` } as Record<string, string>;
    delete homeEnv.GUARDSCAN_OFFLINE;
    delete homeEnv.GUARDSCAN_NO_TELEMETRY;
    const run = (args: string[], input?: string) => spawnSync(process.execPath, [cli, ...args], {
      cwd: repository, env: homeEnv, input, encoding: 'utf8', timeout: 30000 });
    run(['config', '--telemetry', 'true', '--offline', 'false']);
    // Positive control: the hook sees a connection attempt.
    spawnSync(process.execPath, ['-e', "fetch('http://127.0.0.1:9').catch(()=>{})"], { env: homeEnv });
    expect(fs.readFileSync(log, 'utf8')).toContain('fetch');
    fs.rmSync(log);
    const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } };
    const result = run(['mcp'], `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: meta })}\n`);
    expect(result.stdout).toContain('"list_rules"');
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').toBe('');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('caps findings, applies minSeverity, and omits per-scanner findings', async () => {
    const big = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-mcp-big-'));
    fs.writeFileSync(path.join(big, 'package.json'), '{"name":"big","version":"1.0.0"}\n');
    for (let i = 0; i < 230; i++) {fs.writeFileSync(path.join(big, `f${i}.js`), `eval(input${i});\n`);}
    const client = new ClientV2({ name: 'conformance-v2', version: '1.0.0' });
    await client.connect(new StdioV2({ command: process.execPath, args: [cli, 'mcp'], cwd: big, env, stderr: 'ignore' }));
    try {
      const all = JSON.parse(textOf(await (client as never as Caller).callTool({ name: 'security', arguments: {} })).text).security;
      expect(all.findings).toHaveLength(200);
      expect(all.findingsMatching).toBeGreaterThan(200);
      expect(all.scanners.length).toBeGreaterThan(0);
      for (const scanner of all.scanners) {expect(scanner.findings).toBeUndefined();}
      const critical = JSON.parse(textOf(await (client as never as Caller).callTool({ name: 'security', arguments: { minSeverity: 'critical' } })).text).security;
      expect(critical.findings.every((finding: { severity: string }) => finding.severity === 'critical')).toBe(true);
      expect(critical.findingsMatching).toBeLessThan(all.findingsMatching);
    } finally { await client.close(); fs.rmSync(big, { recursive: true, force: true }); }
  });

  it('limits scan quality issues', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-mcp-q-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"q","version":"1.0.0"}\n');
    for (let i = 0; i < 230; i++) {fs.writeFileSync(path.join(dir, `q${i}.js`), `function f${i}() { var unused${i} = 1; return 2; }\n`);}
    const client = new ClientV2({ name: 'conformance-v2', version: '1.0.0' });
    await client.connect(new StdioV2({ command: process.execPath, args: [cli, 'mcp'], cwd: dir, env, stderr: 'ignore' }));
    try {
      const call = (name: string, args: Record<string, unknown>) => (client as never as Caller).callTool({ name, arguments: args });
      const full = JSON.parse(textOf(await call('scan', {})).text).quality.checks;
      expect(full.smells.data.length).toBeLessThanOrEqual(200);
      expect(full.metrics.data.length).toBeLessThanOrEqual(200);
      const critical = JSON.parse(textOf(await call('scan', { minSeverity: 'critical' })).text).quality.checks;
      expect(critical.smells.data).toHaveLength(0);
    } finally { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('flags an operational scan failure as a tool error', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guardscan-mcp-fail-'));
    const homeEnv = { ...env, GUARDSCAN_HOME: home };
    spawnSync(process.execPath, [cli, 'config', '--telemetry', 'false'], { cwd: repository, env: homeEnv });
    fs.appendFileSync(path.join(home, '.guardscan', 'config.yml'), 'customRules:\n  enabled: true\n  required: true\n');
    const client = new ClientV2({ name: 'conformance-v2', version: '1.0.0' });
    await client.connect(new StdioV2({ command: process.execPath, args: [cli, 'mcp'], cwd: repository, env: homeEnv, stderr: 'ignore' }));
    try {
      const result = textOf(await (client as never as Caller).callTool({ name: 'security', arguments: {} }));
      expect(JSON.parse(result.text).policy.status).toBe('operational-failed');
      expect(result.isError).toBe(true);
    } finally { await client.close(); fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('drops a deleted repository rule on the next list_rules call', async () => {
    const rules = path.join(repository, '.guardscan', 'rules');
    fs.mkdirSync(rules, { recursive: true });
    const file = path.join(rules, 'tmp.yml');
    fs.writeFileSync(file, 'id: tmp-gone-rule\nname: Temp\ndescription: Temp rule\nseverity: low\ncategory: test\npatterns:\n  - type: regex\n    pattern: "zzzz"\n    message: zz\n');
    const client = new ClientV2({ name: 'conformance-v2', version: '1.0.0' });
    await client.connect(new StdioV2({ command: process.execPath, args: [cli, 'mcp'], cwd: repository, env, stderr: 'ignore' }));
    try {
      const ids = async () => (JSON.parse(textOf(await (client as never as Caller).callTool({ name: 'list_rules', arguments: {} })).text).rules as { id: string }[]).map(r => r.id);
      expect(await ids()).toContain('tmp-gone-rule');
      fs.rmSync(file);
      expect(await ids()).not.toContain('tmp-gone-rule');
    } finally { await client.close(); fs.rmSync(path.join(repository, '.guardscan'), { recursive: true, force: true }); }
  });

  it('rejects absolute paths and parent escapes', () => {
    expect(validateRelativePaths(['src/**/*.ts', 'a.js'])).toEqual(['src/**/*.ts', 'a.js']);
    for (const bad of ['/abs', 'C:\\x', '..', 'a/../b', 'a\\..\\b', '-x', '']) {
      expect(() => validateRelativePaths([bad])).toThrow();
    }
  });

  it('answers a 2026-07-28 discover with cache metadata and refuses unsupported versions', async () => {
    const exchange = (message: unknown): Promise<Record<string, any>> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, 'mcp'], { cwd: repository, env, stdio: ['pipe', 'pipe', 'ignore'] });
      child.stdout.once('data', chunk => { child.kill(); resolve(JSON.parse(String(chunk).split('\n')[0])); });
      child.on('error', reject);
      child.stdin.write(`${JSON.stringify(message)}\n`);
    });
    const meta = (version: string) => ({ _meta: {
      'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } });
    const discover = (await exchange({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: meta('2026-07-28') })).result;
    expect(discover.supportedVersions).toContain('2026-07-28');
    expect(discover.resultType).toBe('complete');
    const list = (await exchange({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: meta('2026-07-28') })).result;
    expect(list).toEqual(expect.objectContaining({ resultType: 'complete', ttlMs: expect.any(Number), cacheScope: expect.any(String) }));
    expect((await exchange({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: meta('2099-01-01') })).error.code).toBe(-32022);
  });

  it('serves a v2 client (2026-07-28)', async () => {
    const client = new ClientV2({ name: 'conformance-v2', version: '1.0.0' });
    await client.connect(new StdioV2({ command: process.execPath, args: [cli, 'mcp'], cwd: repository, env, stderr: 'ignore' }));
    try { await exerciseTools(client as never); } finally { await client.close(); }
  });

  it('serves a v1 client (2025-11-25)', async () => {
    const client = new ClientV1({ name: 'conformance-v1', version: '1.0.0' });
    await client.connect(new StdioV1({ command: process.execPath, args: [cli, 'mcp'], cwd: repository, env, stderr: 'ignore' }));
    try { await exerciseTools(client as never); } finally { await client.close(); }
  });
});
