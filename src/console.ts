import WebSocket from 'ws';
import type { Config } from './config.js';

// The spec only describes token negotiation. The websocket uses {event, args}
// frames: authenticate, request "send logs", then buffer "console output".
// Commands go through the REST /command endpoint.

const MAX_BUFFER_LINES = 1000;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const IDLE_TIMEOUT_MS = 15 * 60_000;
const MAX_RECONNECT_ATTEMPTS = 5;

interface ConsoleConnection {
  ws?: WebSocket;
  pending?: Promise<void>;
  controller?: AbortController;
  idleTimer?: ReturnType<typeof setTimeout>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  reconnectAttempts: number;
  stopped: boolean;
  buffer: string[];
  receivedLines: number;
  status: string | null;
  authenticated: boolean;
}

const connections = new Map<string, ConsoleConnection>();

function touchConnection(serverId: string, conn: ConsoleConnection) {
  clearTimeout(conn.idleTimer);
  conn.idleTimer = setTimeout(() => disconnectConsole(serverId), IDLE_TIMEOUT_MS);
  conn.idleTimer.unref();
}

function pushLine(conn: ConsoleConnection, line: string) {
  conn.buffer.push(line.replace(ANSI_RE, ''));
  conn.receivedLines++;
  if (conn.buffer.length > MAX_BUFFER_LINES) conn.buffer.splice(0, conn.buffer.length - MAX_BUFFER_LINES);
}

function scheduleReconnect(config: Config, serverId: string, conn: ConsoleConnection) {
  if (conn.stopped || conn.reconnectTimer || conn.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) return;
  const delay = 1000 * 2 ** conn.reconnectAttempts++;
  conn.reconnectTimer = setTimeout(() => {
    conn.reconnectTimer = undefined;
    void startConnection(config, serverId, conn).catch(() => scheduleReconnect(config, serverId, conn));
  }, delay);
  conn.reconnectTimer.unref();
}

export async function getConsoleCredentials(
  config: Config,
  serverId: string,
  signal: AbortSignal,
): Promise<{ token: string; url: string }> {
  const res = await fetch(`${config.panelUrl}/api/client/servers/${encodeURIComponent(serverId)}/websocket`, {
    headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!res.ok) {
    throw new Error(`Failed to negotiate console websocket (HTTP ${res.status}): ${await res.text()}`);
  }
  return await res.json() as { token: string; url: string };
}

async function openSocket(config: Config, serverId: string, conn: ConsoleConnection): Promise<void> {
  const controller = conn.controller = new AbortController();
  const { token, url } = await getConsoleCredentials(config, serverId, controller.signal);
  if (conn.stopped) throw new Error('Console connection was disconnected');

  conn.ws?.terminate();
  const ws = conn.ws = new WebSocket(url);
  conn.authenticated = false;
  conn.status = null;
  await new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
      ws.terminate();
    };
    const timer = setTimeout(() => fail(new Error('Timed out waiting for console auth')), 10_000);
    ws.on('open', () => {
      if (conn.stopped || conn.ws !== ws) return;
      ws.send(JSON.stringify({ event: 'auth', args: [token] }));
    });
    ws.on('message', (data) => {
      let msg: { event: string; args?: unknown[] };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || conn.stopped || conn.ws !== ws) return;
      if (msg.event === 'auth success') {
        conn.authenticated = true;
        conn.reconnectAttempts = 0;
        clearTimeout(timer);
        ws.send(JSON.stringify({ event: 'send logs', args: [null] }));
        resolve();
      } else if (msg.event === 'console output') {
        pushLine(conn, String(msg.args?.[0] ?? ''));
      } else if (msg.event === 'status') {
        conn.status = String(msg.args?.[0] ?? '');
      } else if (msg.event === 'token expiring' || msg.event === 'token expired') {
        ws.terminate();
      } else if (msg.event === 'daemon error' || msg.event === 'error') {
        fail(new Error(String(msg.args?.[0] ?? 'unknown error')));
      }
    });
    ws.on('error', fail);
    ws.on('close', () => {
      clearTimeout(timer);
      reject(new Error('Console websocket closed before auth'));
      if (conn.ws !== ws) return;
      const wasAuthenticated = conn.authenticated;
      conn.authenticated = false;
      conn.status = null;
      if (wasAuthenticated) scheduleReconnect(config, serverId, conn);
    });
  });
}

function startConnection(config: Config, serverId: string, conn: ConsoleConnection): Promise<void> {
  if (!conn.pending) {
    conn.pending = openSocket(config, serverId, conn).finally(() => { conn.pending = undefined; });
  }
  return conn.pending;
}

export async function connectConsole(config: Config, serverId: string): Promise<{ alreadyConnected: boolean }> {
  let conn = connections.get(serverId);
  if (conn) {
    touchConnection(serverId, conn);
    if (conn.authenticated && conn.ws?.readyState === WebSocket.OPEN) return { alreadyConnected: true };
    clearTimeout(conn.reconnectTimer);
    conn.reconnectTimer = undefined;
    conn.reconnectAttempts = 0;
  } else {
    conn = { buffer: [], receivedLines: 0, status: null, authenticated: false, stopped: false, reconnectAttempts: 0 };
    connections.set(serverId, conn);
    touchConnection(serverId, conn);
  }
  try {
    await startConnection(config, serverId, conn);
  } catch (err) {
    if (connections.get(serverId) === conn) disconnectConsole(serverId);
    throw err;
  }
  return { alreadyConnected: false };
}

export function disconnectConsole(serverId: string): boolean {
  const conn = connections.get(serverId);
  if (!conn) return false;
  conn.stopped = true;
  clearTimeout(conn.idleTimer);
  clearTimeout(conn.reconnectTimer);
  conn.controller?.abort();
  conn.ws?.terminate();
  connections.delete(serverId);
  return true;
}

export function filterLines(lines: string[], filter?: string): string[] {
  if (!filter) return lines;
  try {
    const re = new RegExp(filter, 'i');
    return lines.filter((line) => re.test(line));
  } catch {
    const needle = filter.toLowerCase();
    return lines.filter((line) => line.toLowerCase().includes(needle));
  }
}

export function tailConsole(
  serverId: string,
  lines = 20,
  filter?: string,
): { connected: boolean; status: string | null; lines: string[] } {
  const conn = connections.get(serverId);
  if (!conn) return { connected: false, status: null, lines: [] };
  touchConnection(serverId, conn);
  return {
    connected: conn.authenticated && conn.ws?.readyState === WebSocket.OPEN,
    status: conn.status,
    lines: filterLines(conn.buffer, filter).slice(-lines),
  };
}

/** Ignore buffered history so a previous boot's output cannot satisfy a new wait. */
export async function waitForLine(
  serverId: string,
  pattern: string,
  timeoutSeconds: number,
  contextLines = 3,
): Promise<{ connected: boolean; matched: boolean; line: string | null; context: string[]; waitedSeconds: number }> {
  const conn = connections.get(serverId);
  if (!conn) return { connected: false, matched: false, line: null, context: [], waitedSeconds: 0 };
  touchConnection(serverId, conn);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutSeconds * 1000;
  let cursor = conn.receivedLines;
  while (Date.now() < deadline && !conn.stopped) {
    touchConnection(serverId, conn);
    // Use a sequence number because the buffer length stops growing at its limit.
    const bufferStart = conn.receivedLines - conn.buffer.length;
    for (let i = Math.max(0, cursor - bufferStart); i < conn.buffer.length; i++) {
      if (filterLines([conn.buffer[i]], pattern).length > 0) {
        return {
          connected: conn.authenticated && conn.ws?.readyState === WebSocket.OPEN,
          matched: true,
          line: conn.buffer[i],
          context: conn.buffer.slice(Math.max(0, i - contextLines), i + 1),
          waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
        };
      }
    }
    cursor = conn.receivedLines;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return {
    connected: conn.authenticated && conn.ws?.readyState === WebSocket.OPEN,
    matched: false,
    line: null,
    context: conn.buffer.slice(-contextLines),
    waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
  };
}
