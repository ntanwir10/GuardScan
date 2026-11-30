import { spawn } from 'node:child_process';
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
