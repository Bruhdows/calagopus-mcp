import WebSocket from 'ws';
import { callPanel } from './client.js';
import type { Config } from './config.js';
import { getConsoleCredentials } from './console.js';
import type { ToolDef } from './toolgen.js';

export const consoleActionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['server', 'action', 'success_pattern', 'confirm'],
  properties: {
    server: { type: 'string', format: 'uuid' },
    action: { type: 'string', enum: ['command', 'start', 'restart'] },
    command: { type: 'string', minLength: 1, maxLength: 4096 },
    success_pattern: { type: 'string', minLength: 1, maxLength: 256, description: 'Case-insensitive literal substring.' },
    failure_pattern: { type: 'string', minLength: 1, maxLength: 256, description: 'Case-insensitive literal substring. Takes precedence over success on the same line.' },
    timeout_seconds: { type: 'integer', minimum: 1, maximum: 110, default: 45 },
    confirm: { type: 'boolean', const: true },
  },
  if: { properties: { action: { const: 'command' } } },
  then: { required: ['command'] },
  else: { not: { required: ['command'] } },
};

export interface ConsoleActionArgs {
  server: string;
  action: 'command' | 'start' | 'restart';
  command?: string;
  success_pattern: string;
  failure_pattern?: string;
  timeout_seconds?: number;
}

type Outcome = 'matched' | 'failure_pattern' | 'timeout' | 'cancelled' | 'unverifiable' | 'rejected' | 'unavailable';
type Acceptance = 'not_sent' | 'accepted' | 'rejected' | 'unknown';

export async function runConsoleAction(
  config: Config,
  catalog: ReadonlyMap<string, ToolDef>,
  args: ConsoleActionArgs,
  callerSignal: AbortSignal,
) {
  const { server, action, command } = args;
  const success = args.success_pattern.toLowerCase();
  const failure = args.failure_pattern?.toLowerCase();
  if (!success.trim() || (failure !== undefined && !failure.trim())) {
    throw new Error('Use non-blank match patterns.');
  }
  if (action === 'command' && (!command?.trim() || /[\r\n\u0000]/.test(command))) {
    throw new Error('Use one non-blank console command on a single line.');
  }

  const tool = catalog.get(action === 'command' ? 'console_send_command' : 'power_action');
  const startTime = Date.now();
  const excerpt: string[] = [];
  let line: string | null = null;
  let acceptance: Acceptance = 'not_sent';
  let panelStatus: number | undefined;
  const result = (status: Outcome, detail?: string) => ({
    status,
    action,
    acceptance,
    panel_status: panelStatus,
    line,
    excerpt,
    detail,
    elapsed_ms: Date.now() - startTime,
  });
  if (!tool) return result('unavailable', 'The panel spec does not advertise this action.');

  const deadline = AbortSignal.timeout((args.timeout_seconds ?? 45) * 1000);
  const signal = AbortSignal.any([callerSignal, deadline]);
  const interrupted = () => callerSignal.aborted ? 'cancelled' : 'timeout';
  let ws: WebSocket | undefined;
  let resolveReady!: (ready: boolean) => void;
  let resolveMatch!: (outcome: Outcome) => void;
  const ready = new Promise<boolean>((resolve) => { resolveReady = resolve; });
  const match = new Promise<Outcome>((resolve) => { resolveMatch = resolve; });
  let authenticated = false;
  let watching = false;
  let started = action === 'command';
  let matched = false;
  let disconnected = false;
  let connectionDetail = 'The live console connection closed.';

  const lostConnection = (detail: string) => {
    disconnected = true;
    connectionDetail = detail;
    resolveReady(false);
    resolveMatch('unverifiable');
    ws?.terminate();
  };
  const abort = () => {
    resolveReady(false);
    resolveMatch(interrupted());
    ws?.terminate();
  };

  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const credentials = await getConsoleCredentials(config, server, signal);
    signal.throwIfAborted();
    const socket = ws = new WebSocket(credentials.url, { maxPayload: 1024 * 1024 });
    socket.on('open', () => socket.send(JSON.stringify({ event: 'auth', args: [credentials.token] })));
    ws.on('error', () => lostConnection('The live console connection failed.'));
    ws.on('close', () => {
      if (!disconnected && !signal.aborted) lostConnection('The live console connection closed.');
    });
    ws.on('message', (frame) => {
      let msg: { event?: unknown; args?: unknown };
      try {
        const parsed = JSON.parse(frame.toString());
        if (!parsed || typeof parsed !== 'object') return;
        msg = parsed;
      } catch {
        return;
      }
      const first = Array.isArray(msg.args) ? msg.args[0] : undefined;
      if (msg.event === 'auth success') {
        const permissions: unknown[] = Array.isArray(msg.args) ? msg.args : [];
        if (permissions.includes('meta.calagopus') && !permissions.includes('control.read-console') && !permissions.includes('*')) {
          lostConnection('The key lacks the control.read-console permission.');
          return;
        }
        authenticated = true;
      } else if (msg.event === 'daemon error' || msg.event === 'jwt error' || msg.event === 'error' || msg.event === 'token expired') {
        lostConnection('Wings rejected or closed the live console stream.');
      } else if (authenticated && msg.event === 'status' && typeof first === 'string') {
        if (!watching) resolveReady(true);
        else if (first === 'starting') started = true;
      } else if (watching && started && !matched && msg.event === 'console output' && typeof first === 'string') {
        const clean = first.replace(/\x1b\[[0-9;]*m/g, '');
        const candidate = clean.toLowerCase();
        const outcome = failure && candidate.includes(failure) ? 'failure_pattern' : candidate.includes(success) ? 'matched' : undefined;
        excerpt.push(clean.slice(0, 256));
        if (excerpt.length > 4) excerpt.shift();
        if (outcome) {
          matched = true;
          const needle = outcome === 'failure_pattern' ? failure! : success;
          const offset = Math.max(0, candidate.indexOf(needle) - 64);
          line = clean.slice(offset, offset + 512);
          resolveMatch(outcome);
        }
      }
    });

    // Wings publishes its initial status after installing the console token.
    if (!await ready || disconnected) {
      return signal.aborted ? result(interrupted()) : result('unverifiable', connectionDetail);
    }
    signal.throwIfAborted();
    watching = true;
    acceptance = 'unknown';
    const response = await callPanel(
      config,
      tool,
      action === 'command' ? { server, command } : { server, action },
      { signal, redirect: 'manual' },
    );
    panelStatus = response.status;
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        acceptance = 'rejected';
        return result('rejected');
      }
      return result('unverifiable', 'The panel did not confirm whether the action was accepted.');
    }
    acceptance = 'accepted';
    const outcome = await match;
    return result(outcome, outcome === 'unverifiable' ? connectionDetail : undefined);
  } catch {
    if (signal.aborted) return result(interrupted());
    return result(
      'unverifiable',
      acceptance === 'not_sent' ? 'Could not open the live console.' : 'The panel did not confirm whether the action was accepted.',
    );
  } finally {
    signal.removeEventListener('abort', abort);
    ws?.terminate();
  }
}
