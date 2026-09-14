import WebSocket from 'ws';
import type { Config } from './config.js';

/**
 * Console websocket protocol — NOT described by the OpenAPI spec (only the token/url
 * negotiation endpoint is), so this was reverse-engineered against a live panel:
 *
 *   1. GET /api/client/servers/{server}/websocket -> {token, url}
 *   2. Open `url` as a plain websocket, then send {"event":"auth","args":[token]}
 *   3. Server replies {"event":"auth success","args":[<permission list>]}
 *   4. Server pushes {"event":"status","args":[state]} and {"event":"stats","args":[jsonString]}
 *      unprompted, and {"event":"console output","args":[line]} for each new console line.
 *   5. Sending {"event":"send logs","args":[null]} makes it replay the recent console
 *      backlog as a burst of "console output" events.
 *   6. Commands are NOT sent over the socket — POST /api/client/servers/{server}/command
 *      (plain REST) submits a command, and its output then arrives over the socket as
 *      ordinary "console output" events.
 *
 * This matches Pterodactyl Wings' console protocol shape (event/args frames), which is
 * unsurprising since Calagopus is a reimplementation of that ecosystem, but it is NOT
 * guaranteed stable across Calagopus versions — see README "Known limitations".
 */

const MAX_BUFFER_LINES = 1000;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

interface ConsoleConnection {
  ws: WebSocket;
  buffer: string[];
  status: string | null;
  authenticated: boolean;
  lastError: string | null;
}

const connections = new Map<string, ConsoleConnection>();

function pushLine(conn: ConsoleConnection, line: string) {
  // Game server logs are usually colorized; the escape codes are pure noise (and
  // extra tokens) for an AI reading them back, so strip before buffering.
  conn.buffer.push(line.replace(ANSI_RE, ''));
  if (conn.buffer.length > MAX_BUFFER_LINES) conn.buffer.splice(0, conn.buffer.length - MAX_BUFFER_LINES);
}

export async function connectConsole(config: Config, serverId: string): Promise<{ alreadyConnected: boolean }> {
  const existing = connections.get(serverId);
  if (existing && existing.ws.readyState === WebSocket.OPEN) {
    return { alreadyConnected: true };
  }

  const res = await fetch(`${config.panelUrl}/api/client/servers/${serverId}/websocket`, {
    headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to negotiate console websocket (HTTP ${res.status}): ${await res.text()}`);
  }
  const { token, url } = (await res.json()) as { token: string; url: string };

  const conn: ConsoleConnection = { ws: new WebSocket(url), buffer: [], status: null, authenticated: false, lastError: null };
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

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for console auth')), 10_000);
    conn.ws.once('open', () => {});
    const check = setInterval(() => {
      if (conn.authenticated) {
        clearTimeout(timer);
        clearInterval(check);
        resolve();
      } else if (conn.lastError) {
        clearTimeout(timer);
        clearInterval(check);
        reject(new Error(conn.lastError));
      }
    }, 100);
  });

  return { alreadyConnected: false };
}

export function disconnectConsole(serverId: string): boolean {
  const conn = connections.get(serverId);
  if (!conn) return false;
  conn.ws.close();
  connections.delete(serverId);
  return true;
}

/** Keeps only matching lines — a regex if `filter` parses as one, otherwise a plain
 * case-insensitive substring match (so filter:"error" greps for errors without needing
 * regex syntax). Exported standalone so the grep behavior is unit-testable without a
 * live websocket. */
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

/** Blocks until a line matching `pattern` arrives (only lines newer than the call, so a
 * stale "Done" from the previous boot never satisfies a wait across a restart), or the
 * timeout passes. Returns the match with a few lines of context. Same matching rule as
 * filterLines. */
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
  let cursor = conn.buffer.length;
  while (Date.now() < deadline) {
    // Buffer trimming can shrink the array under us; clamp rather than miss lines.
    if (cursor > conn.buffer.length) cursor = conn.buffer.length;
    for (let i = cursor; i < conn.buffer.length; i++) {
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
    cursor = conn.buffer.length;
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
