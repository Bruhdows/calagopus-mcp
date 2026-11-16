import { afterEach, describe, expect, it } from 'vitest';
import { get, type Server as HttpServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildServer } from '../src/server.js';
import { serveHttp } from '../src/httpTransport.js';

const clients: Client[] = [];
let listener: HttpServer | undefined;

async function startServer() {
  listener = await serveHttp(() => buildServer(
    { panelUrl: 'https://panel.test', apiKey: 'test-key', transport: 'http', httpPort: 0 },
    { openapi: '3.1.0', info: { title: 'Test', version: '1' }, paths: {} },
  ).server, 0);
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  expect(address.address).toBe('127.0.0.1');
  return new URL(`http://127.0.0.1:${address.port}/mcp`);
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  if (listener) {
    const closing = new Promise<void>((resolve, reject) => listener!.close((err) => err ? reject(err) : resolve()));
    listener.closeAllConnections();
    await closing;
    listener = undefined;
  }
});

describe('HTTP transport', () => {
  it('supports independent sessions and rejects a terminated session', async () => {
    const url = await startServer();
    const transports: StreamableHTTPClientTransport[] = [];
    for (let i = 0; i < 2; i++) {
      const client = new Client({ name: `test-${i}`, version: '1' });
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(url);
      transports.push(transport);
      await client.connect(transport);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('panel_search');
    }
    expect(transports[0].sessionId).not.toBe(transports[1].sessionId);
    const sessionId = transports[0].sessionId!;
    await transports[0].terminateSession();
    const response = await fetch(url, { headers: { 'mcp-session-id': sessionId } });
    expect(response.status).toBe(404);
    expect((await clients[1].listTools()).tools.length).toBeGreaterThan(0);
  });

  it('rejects unknown sessions, uninitialized requests, and foreign Host headers', async () => {
    const url = await startServer();
    expect((await fetch(url)).status).toBe(400);
    expect((await fetch(url, { headers: { 'mcp-session-id': 'unknown' } })).status).toBe(404);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = get(url, { headers: { host: 'untrusted.example' } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on('error', reject);
    });
    expect(status).toBe(403);
  });
});
