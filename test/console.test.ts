import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { Config } from '../src/config.js';
import { connectConsole, disconnectConsole, filterLines, tailConsole, waitForLine } from '../src/console.js';

const config: Config = { panelUrl: 'https://panel.test', apiKey: 'test-key', transport: 'stdio', httpPort: 0 };

describe('filterLines', () => {
  const lines = ['[INFO] server started', '[ERROR] boom', '[WARN] low memory', '[INFO] player joined'];

  it('returns everything when no filter is given', () => {
    expect(filterLines(lines)).toEqual(lines);
  });

  it('matches as a case-insensitive substring when the filter is plain text', () => {
    expect(filterLines(lines, 'error')).toEqual(['[ERROR] boom']);
  });

  it('matches as a regex when the filter parses as one', () => {
    expect(filterLines(lines, 'ERROR|WARN')).toEqual(['[ERROR] boom', '[WARN] low memory']);
  });

  it('falls back to substring matching on invalid regex instead of throwing', () => {
    expect(filterLines(lines, '[unterminated')).toEqual([]);
    expect(() => filterLines(lines, '[unterminated')).not.toThrow();
  });
});

describe('tailConsole', () => {
  it('returns not-connected with an empty buffer when never connected', () => {
    const r = tailConsole('unknown-server-id');
    expect(r.connected).toBe(false);
    expect(r.lines).toEqual([]);
  });
});

describe('waitForLine', () => {
  it('returns not-connected immediately when never connected', async () => {
    const r = await waitForLine('unknown-server-id', 'Done', 5);
    expect(r.connected).toBe(false);
    expect(r.matched).toBe(false);
  });
});

// Use a local websocket to exercise log eviction and authentication cleanup.
describe('console connections', () => {
  let socketServer: WebSocketServer;
  let peer: WebSocket;

  beforeEach(async () => {
    socketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => socketServer.once('listening', resolve));
    const address = socketServer.address();
    if (typeof address === 'string') throw new Error('Expected a TCP listener');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      token: 'test-token', url: `ws://127.0.0.1:${address.port}`,
    }), { headers: { 'content-type': 'application/json' } })));
  });

  afterEach(async () => {
    vi.useRealTimers();
    disconnectConsole('test-server');
    for (const socket of socketServer.clients) socket.terminate();
    await new Promise<void>((resolve) => socketServer.close(() => resolve()));
    vi.unstubAllGlobals();
  });

  it('matches newly received lines after the buffer has filled', async () => {
    socketServer.on('connection', (socket) => {
      peer = socket;
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString());
        if (message.event === 'auth') socket.send(JSON.stringify({ event: 'auth success', args: [] }));
        if (message.event === 'send logs') {
          for (let i = 0; i < 1000; i++) socket.send(JSON.stringify({ event: 'console output', args: [`old ${i}`] }));
        }
      });
    });
    await connectConsole(config, 'test-server');
    await vi.waitFor(() => expect(tailConsole('test-server', 1000).lines.length).toBe(1000));
    const waiting = waitForLine('test-server', 'new output', 2);
    peer.send(JSON.stringify({ event: 'console output', args: ['\u001b[32mnew output\u001b[0m'] }));
    const result = await waiting;
    expect(result.matched).toBe(true);
    expect(result.line).toBe('new output');
  });


  function authenticateConnections() {
    socketServer.on('connection', (socket) => {
      peer = socket;
      socket.on('message', (data) => {
        if (JSON.parse(data.toString()).event === 'auth') {
          socket.send(JSON.stringify({ event: 'auth success', args: [] }));
        }
      });
    });
  }

  it('shares concurrent connection attempts', async () => {
    authenticateConnections();
    await Promise.all([connectConsole(config, 'test-server'), connectConsole(config, 'test-server')]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(socketServer.clients.size).toBe(1);
  });

  it('reconnects with a fresh token and preserves buffered output', async () => {
    authenticateConnections();
    await connectConsole(config, 'test-server');
    peer.send(JSON.stringify({ event: 'console output', args: ['before reconnect'] }));
    await vi.waitFor(() => expect(tailConsole('test-server').lines).toContain('before reconnect'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    peer.terminate();
    await vi.waitFor(() => expect(tailConsole('test-server').connected).toBe(false));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(tailConsole('test-server').connected).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(tailConsole('test-server').lines).toContain('before reconnect');
    const waiting = waitForLine('test-server', 'after reconnect', 2);
    peer.send(JSON.stringify({ event: 'console output', args: ['after reconnect'] }));
    await vi.advanceTimersByTimeAsync(500);
    expect((await waiting).matched).toBe(true);
  });

  it('stops retrying after five failed reconnect attempts', async () => {
    authenticateConnections();
    await connectConsole(config, 'test-server');
    vi.mocked(fetch).mockRejectedValue(new Error('panel unavailable'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    peer.terminate();
    await vi.waitFor(() => expect(tailConsole('test-server').connected).toBe(false));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('cancels scheduled reconnects on explicit disconnect', async () => {
    authenticateConnections();
    await connectConsole(config, 'test-server');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    peer.terminate();
    await vi.waitFor(() => expect(tailConsole('test-server').connected).toBe(false));
    expect(disconnectConsole('test-server')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(tailConsole('test-server').lines).toEqual([]);
  });

  it('expires idle connections and refreshes the deadline on tool activity', async () => {
    authenticateConnections();
    await connectConsole(config, 'test-server');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Arm the idle timer under the fake clock.
    tailConsole('test-server');
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(tailConsole('test-server').connected).toBe(true);
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(socketServer.clients.size).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(disconnectConsole('test-server')).toBe(false);
    await vi.waitFor(() => expect(socketServer.clients.size).toBe(0));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('renegotiates when the websocket token expires', async () => {
    authenticateConnections();
    await connectConsole(config, 'test-server');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    peer.send(JSON.stringify({ event: 'token expired', args: [] }));
    await vi.waitFor(() => expect(tailConsole('test-server').connected).toBe(false));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(tailConsole('test-server').connected).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('cleans up an authentication timeout without leaving timers or retrying', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = connectConsole(config, 'test-server').catch((error) => error);
    await vi.waitFor(() => expect(socketServer.clients.size).toBe(1));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual(new Error('Timed out waiting for console auth'));
    expect(disconnectConsole('test-server')).toBe(false);
    await vi.waitFor(() => expect(socketServer.clients.size).toBe(0));
    expect(vi.getTimerCount()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('aborts token negotiation on explicit disconnect', async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      signal = options?.signal as AbortSignal;
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const result = connectConsole(config, 'test-server').catch((error) => error);
    expect(disconnectConsole('test-server')).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(await result).toEqual(new Error('aborted'));
    expect(socketServer.clients.size).toBe(0);
  });

  it('closes and removes a connection when authentication fails', async () => {
    socketServer.on('connection', (socket) => {
      socket.on('message', () => socket.send(JSON.stringify({ event: 'error', args: ['invalid token'] })));
    });
    await expect(connectConsole(config, 'test-server')).rejects.toThrow('invalid token');
    expect(disconnectConsole('test-server')).toBe(false);
    await vi.waitFor(() => expect(socketServer.clients.size).toBe(0));
  });
});
