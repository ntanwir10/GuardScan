// The server SDK ships types only behind package "exports", which this project's
// "node" module resolution cannot read (and a tsconfig "paths" alias would
// redirect the standalone esbuild bundle to the .d.cts). Declare the used surface.
declare module '@modelcontextprotocol/server' {
  export class McpServer {
    constructor(info: { name: string; version: string }, options?: { capabilities?: Record<string, unknown> });
    registerTool(name: string, config: Record<string, unknown>, callback: (input: unknown) => unknown): unknown;
  }
  export function fromJsonSchema(schema: Record<string, unknown>): unknown;
}

declare module '@modelcontextprotocol/server/stdio' {
  import type { McpServer } from '@modelcontextprotocol/server';
  export function serveStdio(factory: () => McpServer, options?: { onerror?: (error: Error) => void }): unknown;
}
