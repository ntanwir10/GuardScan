import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { APIScanner, nextRoutePath } from '../../src/core/api-scanner';
import * as jsAnalysis from '../../src/core/js-analysis';

describe('Next.js App Router route handlers', () => {
  let root: string;
  const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    fs.writeFileSync(path.join(root, file), content);
  };

  beforeEach(() => {root = fs.mkdtempSync(path.join(os.tmpdir(), 'api-scan-'));});
  afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

  it('derives route paths: static, dynamic, catch-all, grouped, src/app', () => {
    expect(nextRoutePath('app/api/users/route.ts')).toBe('/api/users');
    expect(nextRoutePath('app/route.js')).toBe('/');
    expect(nextRoutePath('app/api/users/[id]/route.tsx')).toBe('/api/users/[id]');
    expect(nextRoutePath('src/app/(shop)/api/[...slug]/route.mjs')).toBe('/api/[...slug]');
    expect(nextRoutePath('apps/web/app/(a)/(b)/items/route.jsx')).toBe('/items');
    expect(nextRoutePath('src/app/api/route.ts')).toBe('/api');
    expect(nextRoutePath('app/api/users/page.ts')).toBeUndefined();
    expect(nextRoutePath('lib/route.ts')).toBeUndefined();
    expect(nextRoutePath('app/api/route.py')).toBeUndefined();
  });

  it('does not let a protected handler hide the unprotected one after it', async () => {
    write('app/api/users/route.ts', [
      'export async function GET(req: Request) {',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '}',
      'export async function DELETE(req: Request) {',
      '  return new Response(null);',
      '}',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    const lines = (type: string): number[] => found.filter(f => f.type === type).map(f => f.line);
    expect(lines('Missing Authentication')).toEqual([5]);
    expect(lines('Unprotected Destructive Operation')).toEqual([5]);
    expect(lines('Missing Rate Limiting')).toEqual([5]);
  });

  it('recognizes re-exported handlers and judges their local definitions', async () => {
    write('app/api/items/route.ts', [
      'async function list(req: Request) {',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '}',
      'const remove = async (req: Request) => {',
      '  return new Response(null);',
      '};',
      'async function POST(req: Request) {',
      '  return new Response(null);',
      '}',
      'export { list as GET, remove as DELETE, POST };',
      'export { missing as PUT };',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    const where = (type: string): string[] => found.filter(f => f.type === type).map(f => `${f.line}:${f.description}`);
    expect(where('Missing Authentication')).toEqual([
      '5:API endpoint DELETE /api/items appears to lack authentication checks',
      '8:API endpoint POST /api/items appears to lack authentication checks',
      '12:API endpoint PUT /api/items appears to lack authentication checks',
    ]);
    expect(found.filter(f => f.type === 'Unprotected Destructive Operation').map(f => f.line)).toEqual([5, 12]);
  });

  it('handles multiline re-export lists and identifiers ending in $', async () => {
    write('app/api/multi/route.ts', [
      'async function remove(req: Request) {',
      '  return new Response(null);',
      '}',
      'async function handler$(req: Request) {',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '}',
      'export {',
      '  remove as DELETE,',
      '  handler$ as GET,',
      '};',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => f.type === 'Missing Authentication').map(f => f.line)).toEqual([1]);
  });

  it('does not judge a re-export from another module by a same-named local declaration', async () => {
    write('app/api/src/route.ts', [
      'async function handler(req: Request) {',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '}',
      "export { handler as DELETE } from './implementation';",
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => f.type === 'Missing Authentication').map(f => f.line)).toEqual([5]);
  });

  it('keeps an unindented statement inside the handler body', async () => {
    write('app/api/flat/route.ts', [
      'async function handler(req: Request) {',
      'const session = await authenticate(req);',
      'await rateLimit(req);',
      'return new Response(null);',
      '}',
      'export { handler as DELETE };',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => /Authentication|Rate|Destructive/.test(f.type))).toEqual([]);
  });

  it('reads past braces in a multiline parameter list to the handler body', async () => {
    write('app/api/params/route.ts', [
      'async function handler(',
      '  req: Request,',
      '  { params }: { params: Promise<{ id: string }> },',
      ') {',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '  return new Response(null);',
      '}',
      'export { handler as DELETE };',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => /Authentication|Rate|Destructive/.test(f.type))).toEqual([]);
  });

  it.each([
    ['function', ['async function handler(', '  req: Request,', '  ctx: {', '    params: Promise<{ id: string }>;',
      '    helper?: () => { id: string };', '  },', ') {']],
    ['wrapped arrow', ['const handler = withAuth(async (', '  req: Request,', '  ctx: { helper?: () => { id: string } },',
      ') => {']],
  ])('skips a function-typed member in a %s signature when finding the body', async (_kind, signature) => {
    write('app/api/typed-member/route.ts', [
      ...(signature as string[]),
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '  return new Response(null);',
      (_kind === 'function' ? '}' : '});'),
      'export { handler as DELETE };',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => /Authentication|Rate|Destructive/.test(f.type))).toEqual([]);
  });

  it('finds a handler body that opens after an object return type', async () => {
    write('app/api/return-type/route.ts', [
      'async function handler(req: Request): Promise<{ ok: boolean }>',
      '{',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '  return { ok: true };',
      '}',
      'export { handler as DELETE };',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => /Authentication|Rate|Destructive/.test(f.type))).toEqual([]);
  });

  it('finds a handler body that opens on the line after the parameter list', async () => {
    write('app/api/next-line/route.ts', [
      'async function handler(',
      '  req: Request,',
      '  { params }: { params: Promise<{ id: string }> }',
      ')',
      '{',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '}',
      'export { handler as DELETE };',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => /Authentication|Rate|Destructive/.test(f.type))).toEqual([]);
  });

  it('falls back to the declaration boundary when the route has no syntax tree', async () => {
    const parse = jest.spyOn(jsAnalysis, 'topLevelDeclarations').mockReturnValue(undefined);
    try {
      write('app/api/no-tree/route.ts', [
        'async function remove(req: Request) {',
        "  const marker = '{';",
        '  return new Response(marker);',
        '}',
        'async function other(req: Request) {',
        '  await authenticate(req);',
        '  await rateLimit(req);',
        '}',
        'export { remove as DELETE };',
        '',
      ].join('\n'));
      const found = await new APIScanner().scan(root);
      expect(parse).toHaveBeenCalled();
      expect(found.filter(f => f.type === 'Missing Authentication').map(f => f.line)).toEqual([1]);
    } finally {
      parse.mockRestore();
    }
  });

  it('skips a generic parameter type that returns an object when finding the handler', async () => {
    write('app/api/generic/route.ts', [
      'const handler = async (',
      '  req: Request,',
      '  ctx: ReturnType<() => { params: Promise<{ id: string }> }>,',
      ') => {',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '  return new Response(null);',
      '};',
      'export { handler as DELETE };',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => /Authentication|Rate|Destructive/.test(f.type))).toEqual([]);
  });

  it.each(['mjs', 'tsx'])('does not let a brace in a string stretch a .%s handler over its protected neighbour', async ext => {
    write(`app/api/marker-${ext}/route.${ext}`, [
      'async function remove(req) {',
      "  const marker = '{';",
      '  return new Response(marker);',
      '}',
      'async function other(req) {',
      '  await authenticate(req);',
      '  await rateLimit(req);',
      '}',
      'export { remove as DELETE };',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => f.type === 'Missing Authentication').map(f => f.line)).toEqual([1]);
  });

  it('reports each exported method as its own endpoint with the derived path', async () => {
    write('app/api/users/route.ts', [
      'export async function GET(req: Request) {',
      '  return Response.json([]);',
      '}',
      'export const POST = async (req: Request) => {',
      '  await authenticate(req);',
      '  return Response.json({});',
      '};',
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    const auth = found.filter(f => f.type === 'Missing Authentication');
    expect(auth).toHaveLength(1);
    expect(auth[0]).toMatchObject({line: 1, severity: 'medium', category: 'REST'});
    expect(auth[0].description).toContain('GET /api/users');
    const rate = found.filter(f => f.type === 'Missing Rate Limiting').map(f => f.description);
    expect(rate).toEqual(expect.arrayContaining([expect.stringContaining('GET /api/users'), expect.stringContaining('POST /api/users')]));
  });

  it('handles dynamic, grouped and src/app routes, and destructive methods', async () => {
    write('src/app/(admin)/api/items/[id]/route.tsx', 'export async function DELETE(req: Request) {\n  return new Response(null);\n}\n');
    const found = await new APIScanner().scan(root);
    const destructive = found.filter(f => f.type === 'Unprotected Destructive Operation');
    expect(destructive).toHaveLength(1);
    expect(destructive[0].description).toContain('DELETE /api/items/[id]');
    expect(destructive[0].file).toBe(path.join(root, 'src/app/(admin)/api/items/[id]/route.tsx'));
  });

  it('accepts Next.js auth helpers and skips routes covered by middleware or proxy', async () => {
    write('app/api/me/route.ts', 'export async function GET() {\n  const session = await auth();\n  return Response.json(session);\n}\n');
    write('src/app/api/items/route.ts', 'export async function DELETE() {\n  return new Response(null);\n}\n');
    write('src/middleware.ts', 'export function middleware() {}\n');
    write('web/app/api/admin/route.ts', 'export async function DELETE() {\n  return new Response(null);\n}\n');
    write('web/proxy.ts', 'export function proxy() {}\n');
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => f.type === 'Missing Authentication')).toEqual([]);
    expect(found.some(f => f.file.includes('items') || f.file.includes('admin'))).toBe(false);
  });

  it('reports destructive route definitions, not Map, cache or ORM delete calls', async () => {
    write('server.ts', [
      "app.delete('/users/:id', (req, res) => res.sendStatus(204));",
      'cache.delete(key);',
      'await prisma.user.delete({where: {id}});',
      "router.put('/items/:id', update);",
      '',
    ].join('\n'));
    const found = await new APIScanner().scan(root);
    const destructive = found.filter(f => f.type === 'Unprotected Destructive Operation').map(f => f.line);
    expect(destructive).toEqual([1, 4]);
  });

  it('does not treat other files or non-handler exports as endpoints', async () => {
    write('app/api/users/page.tsx', 'export async function GET() { return null; }\n');
    write('app/api/health/route.ts', 'export const dynamic = "force-dynamic";\nexport function helper() {}\n');
    const found = await new APIScanner().scan(root);
    expect(found.filter(f => f.type === 'Missing Authentication')).toEqual([]);
    expect(found.filter(f => f.type === 'Missing Rate Limiting')).toEqual([]);
  });

  it('stays linear on a hostile long line', async () => {
    write('app/api/x/route.ts', `export const GET = ${'middleware '.repeat(30_000)}\n`);
    const start = Date.now();
    await new APIScanner().scan(root);
    expect(Date.now() - start).toBeLessThan(3000);
  });

  it('scans 5 MiB one-line routes when V8 compiles regexes without optimizations', () => {
    // After enough regex code (the full in-band suite on CI), V8 compiles new patterns unoptimized, as this flag does;
    // an unbounded loop over such a line then threw and the whole file was skipped.
    const huge = 'x'.repeat(5 * 1024 * 1024);
    const routes = {comment: `// ${huge}`, graphqlType: `type ${huge}`, header: `const h = {Authorization: '${huge}`};
    for (const [name, longLine] of Object.entries(routes)) {
      write(`app/api/${name}/route.ts`, [
        'async function remove(req: Request) {',
        "  const marker = '{';",
        '  return new Response(marker);',
        '}',
        'async function other(req: Request) {',
        '  await authenticate(req);',
        '  await rateLimit(req);',
        '}',
        'export { remove as DELETE };',
        longLine,
        '',
      ].join('\n'));
    }
    const script = [
      'const { APIScanner } = require(process.argv[1]);',
      'const skipped = [];',
      'new APIScanner().scan(process.argv[2], reason => skipped.push(reason)).then(found => process.stdout.write(',
      "  JSON.stringify({skipped, auth: found.filter(f => f.type === 'Missing Authentication').map(f => f.line)})));",
    ].join('\n');
    const scanner = path.resolve(__dirname, '../../dist/core/api-scanner.js');
    const output = execFileSync(process.execPath, ['--no-regexp-optimization', '-e', script, scanner, root], {encoding: 'utf8'});
    expect(JSON.parse(output)).toEqual({skipped: [], auth: [1, 1, 1]});
  });

  it('reports a file it cannot scan with its path and cause', async () => {
    write('app/api/x/route.ts', 'export async function GET() {}\n');
    const nativeFs = require('fs') as typeof fs;
    const originalReadFileSync = nativeFs.readFileSync;
    jest.spyOn(nativeFs, 'readFileSync').mockImplementation((function (file: fs.PathOrFileDescriptor, options?: unknown) {
      if (String(file).endsWith('route.ts')) {throw new RangeError('Maximum call stack size exceeded');}
      return Reflect.apply(originalReadFileSync, nativeFs, [file, options]);
    }) as typeof nativeFs.readFileSync);
    const skipped: (string | undefined)[] = [];
    try {
      await new APIScanner().scan(root, reason => skipped.push(reason));
    } finally {
      jest.restoreAllMocks();
    }
    expect(skipped).toEqual([`${path.join('app', 'api', 'x', 'route.ts')}: Maximum call stack size exceeded`]);
  });
});
