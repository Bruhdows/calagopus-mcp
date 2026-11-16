import WebSocket from 'ws';
import type { Config } from './config.js';

// The spec only describes token negotiation. The websocket uses {event, args}
// frames: authenticate, request "send logs", then buffer "console output".
// Commands go through the REST /command endpoint.

const MAX_BUFFER_LINES = 1000;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

interface ConsoleConnection {
  ws: WebSocket;
  buffer: string[];
  receivedLines: number;
  status: string | null;
  authenticated: boolean;
  lastError: string | null;
}

const connections = new Map<string, ConsoleConnection>();

function pushLine(conn: ConsoleConnection, line: string) {
  conn.buffer.push(line.replace(ANSI_RE, ''));
  conn.receivedLines++;
  if (conn.buffer.length > MAX_BUFFER_LINES) conn.buffer.splice(0, conn.buffer.length - MAX_BUFFER_LINES);
}

export async function connectConsole(config: Config, serverId: string): Promise<{ alreadyConnected: boolean }> {
  const existing = connections.get(serverId);
  if (existing && existing.ws.readyState === WebSocket.OPEN && existing.authenticated) {
    return { alreadyConnected: true };
  }

  const res = await fetch(`${config.panelUrl}/api/client/servers/${encodeURIComponent(serverId)}/websocket`, {
    headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to negotiate console websocket (HTTP ${res.status}): ${await res.text()}`);
  }
  const { token, url } = (await res.json()) as { token: string; url: string };

  const conn: ConsoleConnection = { ws: new WebSocket(url), buffer: [], receivedLines: 0, status: null, authenticated: false, lastError: null };
  connections.set(serverId, conn);

  conn.ws.on('open', () => {
    conn.ws.send(JSON.stringify({ event: 'auth', args: [token] }));
  });
  conn.ws.on('message', (data) => {
    let msg: { event: string; args: unknown[] };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.event === 'auth success') {
      conn.authenticated = true;
      conn.ws.send(JSON.stringify({ event: 'send logs', args: [null] }));
    } else if (msg.event === 'console output') {
      pushLine(conn, String(msg.args?.[0] ?? ''));
    } else if (msg.event === 'status') {
      conn.status = String(msg.args?.[0] ?? '');
    } else if (msg.event === 'daemon error' || msg.event === 'error') {
      conn.lastError = String(msg.args?.[0] ?? 'unknown error');
    }
  });
  conn.ws.on('error', (err) => {
    conn.lastError = err.message;
  });
  conn.ws.on('close', () => {
    conn.authenticated = false;
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const check = () => {
        if (conn.authenticated) {
          resolve();
        } else if (conn.lastError || conn.ws.readyState === WebSocket.CLOSED) {
          reject(new Error(conn.lastError ?? 'Console websocket closed before auth'));
        } else if (Date.now() >= deadline) {
          reject(new Error('Timed out waiting for console auth'));
        } else {
          setTimeout(check, 100);
        }
      };
      check();
    });
  } catch (err) {
    conn.ws.terminate();
    if (connections.get(serverId) === conn) connections.delete(serverId);
    throw err;
  }

  return { alreadyConnected: false };
}

export function disconnectConsole(serverId: string): boolean {
  const conn = connections.get(serverId);
  if (!conn) return false;
  conn.ws.close();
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
  return {
    connected: conn.ws.readyState === WebSocket.OPEN,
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
  const startedAt = Date.now();
  const deadline = startedAt + timeoutSeconds * 1000;
  let cursor = conn.receivedLines;
  while (Date.now() < deadline) {
    // Use a sequence number because the buffer length stops growing at its limit.
    const bufferStart = conn.receivedLines - conn.buffer.length;
    for (let i = Math.max(0, cursor - bufferStart); i < conn.buffer.length; i++) {
      if (filterLines([conn.buffer[i]], pattern).length > 0) {
        return {
          connected: true,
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
    connected: conn.ws.readyState === WebSocket.OPEN,
    matched: false,
    line: null,
    context: conn.buffer.slice(-contextLines),
    waitedSeconds: timeoutSeconds,
  };
}
