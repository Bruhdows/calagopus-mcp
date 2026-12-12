import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocketServer, type WebSocket } from 'ws';
import { buildServer } from '../src/server.js';
import type { OpenApiSpec } from '../src/spec.js';
import { generateTools } from '../src/toolgen.js';
import { callWorkflow } from '../src/workflowTools.js';

const serverId = '123e4567-e89b-12d3-a456-426614174000';
const config = { panelUrl: 'http://panel.test', apiKey: 'test-key', transport: 'stdio', httpPort: 0 } as const;
const snapshot = JSON.parse(readFileSync(new URL('../openapi.snapshot.json', import.meta.url), 'utf8')) as OpenApiSpec;
const catalog = new Map(generateTools(snapshot).map((tool) => [tool.name, tool]));
const root = '/api/client/servers/{server}/files';
const liveSpec: OpenApiSpec = {
  ...snapshot,
  paths: {
    ...snapshot.paths,
    [`${root}/stat`]: {
      post: {
        parameters: [{ name: 'server', in: 'path', required: true }],
        requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
      },
    },
    [`${root}/lines`]: {
      get: {
        parameters: ['server', 'file', 'start_line', 'end_line'].map((name) => ({
          name, in: name === 'server' ? 'path' : 'query', required: true,
        })),
      },
    },
  },
};

const sockets: WebSocketServer[] = [];
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const listener of sockets.splice(0)) {
    for (const socket of listener.clients) socket.terminate();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
  vi.unstubAllGlobals();
});

async function connectMcp(spec: OpenApiSpec) {
  const { server } = buildServer(config, spec);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'workflow-test', version: '1.0.0' });
  clients.push(client);
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

function send(socket: WebSocket, event: string, ...args: unknown[]) {
  socket.send(JSON.stringify({ event, args }));
}

async function consoleFixture(action: (socket: WebSocket) => Promise<Response> | Response) {
  const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  sockets.push(listener);
  await once(listener, 'listening');
  const address = listener.address();
  if (typeof address === 'string') throw new Error('Expected TCP listener.');
  let peer: WebSocket;
  const events: string[] = [];
  listener.on('connection', (socket) => {
    peer = socket;
    socket.on('message', (frame) => {
      const { event } = JSON.parse(frame.toString());
      events.push(event);
      if (event === 'auth') {
        send(socket, 'auth success', 'meta.calagopus', 'control.read-console');
        send(socket, 'status', 'running');
      }
      if (event === 'send logs') send(socket, 'console output', 'Done (old boot)');
    });
  });
  const dispatch = vi.fn(() => action(peer));
  const fetchMock = vi.fn(async (url: string) => url.endsWith('/websocket')
    ? Response.json({ url: `ws://127.0.0.1:${address.port}`, token: 'test-token' })
    : dispatch());
  vi.stubGlobal('fetch', fetchMock);
  return { dispatch, events, fetchMock, listener };
}

const command = {
  server: serverId,
  action: 'command',
  command: 'say CHECK_READY',
  success_pattern: 'check_ready',
  confirm: true,
};

function run(args: Record<string, unknown>, signal = new AbortController().signal) {
  return callWorkflow(config, catalog, 'console_run_and_wait', args, signal);
}

describe('files_inspect', () => {
  it('uses one stat request, bounds parallel reads, and preserves per-field results and input order', async () => {
    let active = 0;
    let peak = 0;
    const filePaths = ['a', 'b', 'missing', 'denied', 'e'];
    const hash = 'a'.repeat(64);
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      active++;
      peak = Math.max(peak, active);
      try {
        await delay(10);
        const { pathname, searchParams } = new URL(url);
        const file = searchParams.get('file');
        if (pathname.endsWith('/stat')) {
          expect(JSON.parse(String(init.body))).toEqual({ root: '/', files: filePaths });
          return Response.json({ entries: ['e', 'b', 'a'].map((name) => ({ name, size: 42, directory: false })) });
        }
        if (file === '/missing') return new Response(null, { status: 404 });
        if (file === '/denied') return new Response(null, { status: 403 });
        if (pathname.endsWith('/fingerprint')) {
          expect(searchParams.get('algorithm')).toBe('sha256');
          return Response.json({ fingerprint: hash });
        }
        expect(searchParams.get('start_line')).toBe('2');
        expect(searchParams.get('end_line')).toBe('4');
        return Response.json({ content: 'x\ny\nz', start_line: 2, end_line: 4, eof: false });
      } finally {
        active--;
      }
    });
    vi.stubGlobal('fetch', fetchMock);
    const mcp = await connectMcp(liveSpec);
    const response = await mcp.callTool({
      name: 'files_inspect',
      arguments: { server: serverId, paths: filePaths.map((path) => ({ path: `/${path}`, sha256: true, lines: { start: 2, end: 4 } })) },
    });
    expect(response.isError).toBe(false);
    expect(response.structuredContent).toMatchObject({
      entries: [
        { path: '/a', stat: { status: 'ok', value: { size: 42 } }, sha256: { status: 'ok', value: hash }, lines: { status: 'ok', value: { content: 'x\ny\nz' } } },
        { path: '/b' },
        { path: '/missing', stat: { status: 'not_found' }, lines: { status: 'not_found', http_status: 404 } },
        { path: '/denied', sha256: { status: 'error', http_status: 403 } },
        { path: '/e' },
      ],
      truncated: false,
    });
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/stat'))).toHaveLength(1);
    expect(peak).toBe(4);
  });

  it('marks missing snapshot routes as unavailable without downloading full files', async () => {
    const fetchMock = vi.fn(async () => Response.json({ fingerprint: 'b'.repeat(64) }));
    vi.stubGlobal('fetch', fetchMock);
    const mcp = await connectMcp(snapshot);
    const response = await mcp.callTool({
      name: 'files_inspect',
      arguments: { server: serverId, paths: [{ path: 'x', sha256: true, lines: { start: 1, end: 1 } }] },
    });
    expect(response.structuredContent).toMatchObject({ entries: [{
      stat: { status: 'unavailable' }, sha256: { status: 'ok' }, lines: { status: 'unavailable' },
    }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/fingerprint?'), expect.anything());
  });

  it('keeps results within 8 KiB and marks omitted line content', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/stat')
      ? Response.json({ entries: [] })
      : Response.json({ content: '🚀'.repeat(5000), start_line: 1, end_line: 1, eof: true })));
    const mcp = await connectMcp(liveSpec);
    const response = await mcp.callTool({
      name: 'files_inspect',
      arguments: { server: serverId, paths: Array.from({ length: 25 }, (_, i) => ({ path: `file-${i}`, lines: { start: 1, end: 1 } })) },
    });
    expect(Buffer.byteLength(JSON.stringify(response.structuredContent))).toBeLessThanOrEqual(8192);
    expect(response.structuredContent).toMatchObject({ truncated: true, omitted_paths: 0 });
    expect(response.structuredContent?.entries).toEqual(expect.arrayContaining([expect.objectContaining({ lines: { status: 'truncated' } })]));
  });
});

describe('console_run_and_wait', () => {
  it('captures a command result arriving before HTTP acceptance', async () => {
    const { events, dispatch } = await consoleFixture(async (peer) => {
      send(peer, 'console output', '\x1b[32mCHECK_READY\x1b[0m');
      await delay(20);
      return new Response(null, { status: 204 });
    });
    const mcp = await connectMcp(snapshot);
    const result = await mcp.callTool({ name: 'console_run_and_wait', arguments: command });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ status: 'matched', acceptance: 'accepted', panel_status: 204, line: 'CHECK_READY' });
    expect(events).toEqual(['auth']);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('requires a new starting state and never asks for replayed logs', async () => {
    const { events } = await consoleFixture((peer) => {
      send(peer, 'console output', 'Done (before the restart)');
      send(peer, 'status', 'starting');
      send(peer, 'console output', 'Done (new boot)');
      return new Response(null, { status: 204 });
    });
    const result = await run({ server: serverId, action: 'restart', confirm: true, success_pattern: 'Done (' });
    expect(result.data).toMatchObject({ status: 'matched', line: 'Done (new boot)', excerpt: ['Done (new boot)'] });
    expect(events).toEqual(['auth']);
  });

  it('times out when a restart reports running but never starting', async () => {
    await consoleFixture((peer) => {
      send(peer, 'status', 'running');
      send(peer, 'console output', 'Done (unrelated)');
      return new Response(null, { status: 204 });
    });
    const result = await run({ server: serverId, action: 'restart', confirm: true, success_pattern: 'Done (', timeout_seconds: 1 });
    expect(result.data).toMatchObject({ status: 'timeout', acceptance: 'accepted', line: null });
  });

  it('gives a failure marker priority on a line that also matches success', async () => {
    await consoleFixture((peer) => {
      send(peer, 'console output', 'CHECK_READY FAILED');
      return new Response(null, { status: 204 });
    });
    const result = await run({ ...command, failure_pattern: 'failed' });
    expect(result).toMatchObject({ isError: true, data: { status: 'failure_pattern', acceptance: 'accepted', line: 'CHECK_READY FAILED' } });
  });

  it('rejects unconfirmed calls and cannot report success if the action was denied', async () => {
    const { dispatch, fetchMock } = await consoleFixture((peer) => {
      send(peer, 'console output', 'CHECK_READY');
      return new Response(null, { status: 403 });
    });
    expect((await run({ ...command, confirm: false })).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const result = await run(command);
    expect(result.data).toMatchObject({ status: 'rejected', acceptance: 'rejected', panel_status: 403 });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('reports a dropped stream without resending the action or reconnecting', async () => {
    const { dispatch, fetchMock } = await consoleFixture((peer) => {
      peer.terminate();
      return new Response(null, { status: 204 });
    });
    const result = await run(command);
    expect(result.data).toMatchObject({ status: 'unverifiable', acceptance: 'accepted' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never retries when dispatch fails before HTTP acceptance', async () => {
    const { dispatch } = await consoleFixture(() => { throw new Error('network reset'); });
    const result = await run(command);
    expect(result.data).toMatchObject({ status: 'unverifiable', acceptance: 'unknown' });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('cleans up the stream on cancellation', async () => {
    const controller = new AbortController();
    const { dispatch, listener } = await consoleFixture(() => new Response(null, { status: 204 }));
    const pending = run(command, controller.signal);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    controller.abort();
    expect((await pending).data).toMatchObject({ status: 'cancelled', acceptance: 'accepted' });
    await vi.waitFor(() => expect(listener.clients.size).toBe(0));
  });
});

it('gives the same structured result through the JSON CLI and the stdio MCP entry point', async () => {
  const panel = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/openapi.json') {
      res.end(JSON.stringify(liveSpec));
    } else if (url.pathname === '/api/client/account') {
      res.end(JSON.stringify({ user: { username: 'fixture' } }));
    } else if (url.pathname.endsWith('/stat')) {
      res.end(JSON.stringify({ entries: [{ name: 'server.properties', size: 42 }] }));
    } else if (url.pathname.endsWith('/fingerprint')) {
      res.end(JSON.stringify({ fingerprint: 'f'.repeat(64) }));
    } else {
      res.writeHead(404).end('{}');
    }
  });
  panel.listen(0, '127.0.0.1');
  await once(panel, 'listening');
  const address = panel.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener.');
  const env = { ...process.env, PANEL_URL: `http://127.0.0.1:${address.port}`, PANEL_API_KEY: 'test-key', MCP_TRANSPORT: 'stdio' };
  const executable = ['--import', 'tsx', 'src/index.ts'];
  const args = { server: serverId, paths: [{ path: 'server.properties', sha256: true }] };
  const client = new Client({ name: 'workflow-stdio-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: executable, env, stderr: 'pipe',
    }));
    const mcp = await client.callTool({ name: 'files_inspect', arguments: args });
    const child = spawn(process.execPath, [...executable, 'call', 'files_inspect'], { env, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.stdin.end(JSON.stringify(args));
    const [code] = await once(child, 'close');
    expect(code, stderr).toBe(0);
    expect(stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(stdout)).toEqual(mcp.structuredContent);
  } finally {
    await client.close();
    panel.closeAllConnections();
    await new Promise<void>((resolve) => panel.close(() => resolve()));
  }
}, 10_000);

it('deploys through a completed backup, verified upload and live start marker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-'));
  try {
    writeFileSync(join(dir, 'build.jar'), 'build');
    const digest = createHash('sha256').update('build').digest('hex');
    const { fetchMock, dispatch } = await consoleFixture(peer => {
      send(peer, 'status', 'starting');
      send(peer, 'console output', 'Done (1.2s)');
      return Response.json({});
    });
    const offline = { resources: { state: 'offline' } };
    const previous = { fingerprint: 'a'.repeat(64) };
    for (const result of [
      previous, { resources: { state: 'running' } }, {}, offline,
      { backup: { uuid: serverId } }, { backup: { uuid: serverId, is_successful: true, completed: 'now' } },
      offline, previous, { url: 'https://node.test/upload/file?token=test' }, {}, { fingerprint: digest },
    ]) fetchMock.mockResolvedValueOnce(Response.json(result));
    const result = await callWorkflow({ ...config, uploadDir: dir, uploadOrigin: 'https://node.test' }, catalog,
      'deploy', { server: serverId, files: [{ local: 'build.jar', path: 'plugins/build.jar' }],
        success_pattern: 'Done (', confirm: true }, new AbortController().signal);
    expect(result).toMatchObject({ isError: false, data: {
      backup: serverId, entries: [{ status: 'verified' }], startup: { status: 'matched' },
    } });
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
