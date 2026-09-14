import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Config } from './config.js';
import type { OpenApiSpec } from './spec.js';
import { generateTools, type ToolDef } from './toolgen.js';
import { callPanel, extractErrorMessage } from './client.js';
import { connectConsole, disconnectConsole, tailConsole, waitForLine } from './console.js';

const CONSOLE_TOOLS = [
  {
    name: 'console_connect',
    description:
      'Open the live console websocket for a server and start buffering its output in-process. Call this before console_tail. Reverse-engineered protocol (see README) — safe to call again if already connected.',
    inputSchema: {
      type: 'object',
      properties: { server: { type: 'string', format: 'uuid', description: 'The server ID' } },
      required: ['server'],
    },
  },
  {
    name: 'console_disconnect',
    description: 'Close the buffered console websocket connection for a server.',
    inputSchema: {
      type: 'object',
      properties: { server: { type: 'string', format: 'uuid', description: 'The server ID' } },
      required: ['server'],
    },
  },
  {
    name: 'console_tail',
    description:
      'Read recently buffered console output for a server (requires console_connect to have been called first; buffers up to 1000 lines in-process). Defaults to the last 20 lines — ask for more only if you need it, to keep the response small. Pass "filter" to grep for matching lines (e.g. "error|warn") before taking the last N — cheaper than pulling everything and scanning it yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', format: 'uuid', description: 'The server ID' },
        lines: { type: 'integer', description: 'How many recent (matching) lines to return (default 20, max 500)', default: 20 },
        filter: {
          type: 'string',
          description: 'Only return lines matching this (regex if valid, else a case-insensitive substring match), e.g. "error" or "player.*joined"',
        },
      },
      required: ['server'],
    },
  },
  {
    name: 'console_wait_for',
    description:
      'Block until a console line matching "pattern" appears, or the timeout passes (requires console_connect first). Only lines that arrive after the call count, so it is safe to call right after power_action restart. Returns the matching line with a few lines of context, or matched:false on timeout — check that, silence is not success. Default timeout 90s: MCP clients cut a call after ~2 minutes, so keep it under that and call again to wait longer.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', format: 'uuid', description: 'The server ID' },
        pattern: {
          type: 'string',
          description: 'Line to wait for (regex if valid, else a case-insensitive substring), e.g. "Done \\(|Failed to enable" — include failure lines too, or a crash looks like a slow boot',
        },
        timeout_seconds: { type: 'integer', description: 'Give up after this many seconds (default 90, max 110)', default: 90 },
      },
      required: ['server', 'pattern'],
    },
  },
] as const;

const MAX_RESULT_CHARS = 20_000;

function textResult(text: string, isError = false) {
  if (text.length > MAX_RESULT_CHARS) {
    text = `${text.slice(0, MAX_RESULT_CHARS)}\n...[truncated ${text.length - MAX_RESULT_CHARS} chars — narrow the request (pagination, a "lines" count, a more specific path/filter) instead of reading it all]`;
  }
  return { content: [{ type: 'text' as const, text }], isError };
}

export function buildServer(config: Config, spec: OpenApiSpec): { server: Server; toolCount: number } {
  const tools = generateTools(spec);
  const toolsByName = new Map<string, ToolDef>(tools.map((t) => [t.name, t]));

  const server = new Server(
    { name: 'calagopus-mcp', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        ...tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: {
            readOnlyHint: t.readOnly,
            destructiveHint: t.destructive,
            idempotentHint: t.method === 'put' || t.method === 'delete',
            openWorldHint: false,
          },
        })),
        ...CONSOLE_TOOLS.map((t) => ({
          ...t,
          annotations: { readOnlyHint: t.name === 'console_tail' || t.name === 'console_wait_for', destructiveHint: false, idempotentHint: false, openWorldHint: false },
        })),
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: rawArgs } = req.params;
    const args = (rawArgs ?? {}) as Record<string, any>;

    try {
      if (name === 'console_connect') {
        const r = await connectConsole(config, args.server);
        return textResult(r.alreadyConnected ? 'Already connected.' : 'Connected and buffering console output.');
      }
      if (name === 'console_disconnect') {
        const closed = disconnectConsole(args.server);
        return textResult(closed ? 'Disconnected.' : 'Was not connected.');
      }
      if (name === 'console_tail') {
        const requested = Math.min(Number(args.lines) || 20, 500);
        const r = tailConsole(args.server, requested, args.filter);
        if (!r.connected && r.lines.length === 0) {
          return textResult(
            'Not connected to this server\'s console (or the server is offline). Call console_connect first.',
            true,
          );
        }
        return textResult(JSON.stringify({ connected: r.connected, status: r.status, lines: r.lines }));
      }

      if (name === 'console_wait_for') {
        const timeout = Math.min(Math.max(Number(args.timeout_seconds) || 90, 1), 110);
        const r = await waitForLine(args.server, String(args.pattern), timeout);
        if (!r.connected && !r.matched) {
          return textResult(
            'Not connected to this server\'s console (or the server is offline). Call console_connect first.',
            true,
          );
        }
        return textResult(JSON.stringify(r));
      }

      const tool = toolsByName.get(name);
      if (!tool) return textResult(`Unknown tool: ${name}`, true);

      if (tool.destructive && args.confirm !== true) {
        return textResult(
          `Refusing to run destructive tool '${name}' without confirm:true. Re-call with confirm:true to proceed.`,
          true,
        );
      }

      const result = await callPanel(config, tool, args);
      if (!result.ok) {
        const suffix =
          result.status === 401 || result.status === 403
            ? ' (this API key may lack the required permission for this action)'
            : '';
        return textResult(`Panel returned HTTP ${result.status}: ${extractErrorMessage(result.body)}${suffix}`, true);
      }
      // Compact (no pretty-print indentation) — the model reads this, not a human, and
      // indentation on deeply nested panel responses is pure token waste.
      const text = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
      return textResult(text || '(empty response)');
    } catch (err) {
      return textResult(`Error calling ${name}: ${(err as Error).message}`, true);
    }
  });

  return { server, toolCount: tools.length + CONSOLE_TOOLS.length };
}
