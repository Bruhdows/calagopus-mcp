import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Config } from './config.js';
import type { OpenApiSpec } from './spec.js';
import { generateTools, type ToolDef } from './toolgen.js';
import { callPanel, extractErrorMessage } from './client.js';
import { connectConsole, disconnectConsole, tailConsole, waitForLine } from './console.js';
import { describeOperation, searchOperations, shortcutTools, suggestOperations } from './catalog.js';
import { callWorkflow, workflowEnabled, workflowTools } from './workflowTools.js';

// Advertise shortcuts and discovery tools to keep tools/list small.

const CONSOLE_TOOLS = [
  {
    name: 'console_connect',
    description:
      'Open the live console websocket for a server and start buffering its output in-process. Call this before console_tail.',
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
      'Read recently buffered console output for a server (requires console_connect first; buffers up to 1000 lines). Defaults to the last 20 lines. Pass "filter" to grep for matching lines (e.g. "error|warn") instead of pulling everything.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', format: 'uuid', description: 'The server ID' },
        lines: { type: 'integer', description: 'How many recent (matching) lines to return (default 20, max 500)', default: 20 },
        filter: {
          type: 'string',
          description: 'Only return lines matching this (regex if valid, else a case-insensitive substring match)',
        },
      },
      required: ['server'],
    },
  },
  {
    name: 'console_wait_for',
    description:
      'Block until a console line matching "pattern" appears, or the timeout passes (requires console_connect first). Only lines arriving after the call count. Returns matched:false on timeout. The timeout defaults to 90 seconds and is capped at 110.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', format: 'uuid', description: 'The server ID' },
        pattern: {
          type: 'string',
          description: 'Line to wait for (regex if valid, else a case-insensitive substring), e.g. "Done \\(|Failed to enable"',
        },
        timeout_seconds: { type: 'integer', description: 'Give up after this many seconds (default 90, max 110)', default: 90 },
      },
      required: ['server', 'pattern'],
    },
  },
] as const;

const PANEL_TOOLS = [
  {
    name: 'panel_search',
    description:
      'Find panel API operations by keyword (e.g. "backup restore", "schedule trigger", "database password"). Returns matching operation names with method/path. Call panel_describe on a match to learn its parameters, then panel_call to run it. Shortcuts such as server_list and files_read can be called directly.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to search for, e.g. "backup restore" or "subuser add"' },
        group: {
          type: 'string',
          description: 'Optional name-prefix filter, e.g. "backups", "schedules", "admin_nodes". Empty means all groups.',
        },
        limit: { type: 'integer', description: 'Max results to return (default 15, max 30)', default: 15 },
      },
      required: ['query'],
    },
  },
  {
    name: 'panel_describe',
    description:
      'Show the full parameters for one panel API operation (path/query/body fields, required flags, destructive flag). Call this on a panel_search match before panel_call when you are unsure what to pass.',
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', description: 'Operation name from panel_search or a shortcut name, e.g. "backups_restore_create"' },
      },
      required: ['operation'],
    },
  },
  {
    name: 'panel_call',
    description:
      'Run any panel API operation by name with a params object. Destructive operations need "confirm": true inside params (panel_describe says which). Returns the panel response as compact JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', description: 'Operation name, e.g. "backups_list" or "schedules_trigger"' },
        params: {
          type: 'object',
          description: 'Path/query/body parameters for the operation (see panel_describe). Include "confirm": true here for destructive operations.',
          additionalProperties: true,
        },
        confirm: {
          type: 'boolean',
          description: 'Alternative to params.confirm: set true to approve a destructive operation.',
        },
      },
      required: ['operation'],
    },
  },
] as const;

const MAX_RESULT_CHARS = 20_000;

function textResult(text: string, isError = false) {
  if (text.length > MAX_RESULT_CHARS) {
    text = `${text.slice(0, MAX_RESULT_CHARS)}\n...[truncated ${text.length - MAX_RESULT_CHARS} chars. Narrow the request (pagination, a "lines" count, a more specific path/filter) instead of reading it all]`;
  }
  return { content: [{ type: 'text' as const, text }], isError };
}

async function runPanelOperation(
  config: Config,
  tool: ToolDef,
  args: Record<string, unknown>,
  validate: JsonSchemaValidator<unknown>,
) {
  if (tool.destructive && args.confirm !== true) {
    return textResult(
      `Refusing to run destructive operation '${tool.name}' without confirm:true. Re-call with confirm:true (inside params for panel_call) to proceed.`,
      true,
    );
  }
  const validation = validate(args);
  if (!validation.valid) {
    return textResult(`Invalid arguments for '${tool.name}': ${validation.errorMessage}`, true);
  }
  const result = await callPanel(config, tool, args);
  if (!result.ok) {
    const suffix =
      result.status === 401 || result.status === 403
        ? ' (this API key may lack the required permission for this action)'
        : '';
    return textResult(`Panel returned HTTP ${result.status}: ${extractErrorMessage(result.body)}${suffix}`, true);
  }
  const text = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
  return textResult(text || '(empty response)');
}

export function buildServer(config: Config, spec: OpenApiSpec): { server: Server; toolCount: number } {
  const registry = generateTools(spec);
  const toolsByName = new Map<string, ToolDef>(registry.map((t) => [t.name, t]));
  const shortcuts = shortcutTools(toolsByName);
  const validator = new AjvJsonSchemaValidator();
  const operationValidators = new Map<string, JsonSchemaValidator<unknown>>();
  const getOperationValidator = (tool: ToolDef) => {
    let validate = operationValidators.get(tool.name);
    if (!validate) {
      validate = validator.getValidator(tool.inputSchema);
      operationValidators.set(tool.name, validate);
    }
    return validate;
  };

  const listedTools = [
    ...shortcuts.map((t) => ({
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
    ...PANEL_TOOLS.map((t) => ({
      ...t,
      annotations: {
        readOnlyHint: t.name !== 'panel_call',
        destructiveHint: t.name === 'panel_call',
        idempotentHint: false,
        openWorldHint: false,
      },
    })),
    ...CONSOLE_TOOLS.map((t) => ({
      ...t,
      annotations: { readOnlyHint: t.name === 'console_tail' || t.name === 'console_wait_for', destructiveHint: false, idempotentHint: false, openWorldHint: false },
    })),
    ...workflowTools.filter(tool => workflowEnabled(config, tool.name)),
  ];

  const inputValidators = new Map<string, JsonSchemaValidator<unknown>>(
    [...PANEL_TOOLS, ...CONSOLE_TOOLS].map((tool) => [tool.name, validator.getValidator(tool.inputSchema)]),
  );

  const server = new Server(
    { name: 'calagopus-mcp', version: '0.2.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listedTools }));

  server.setRequestHandler(CallToolRequestSchema, async (req, { signal }) => {
    const { name, arguments: rawArgs } = req.params;
    const args = (rawArgs ?? {}) as Record<string, any>;

    try {
      if (workflowTools.some((tool) => tool.name === name)) {
        const { data, isError } = await callWorkflow(config, toolsByName, name, args, signal);
        return { ...textResult(JSON.stringify(data), isError), structuredContent: data };
      }
      const validation = inputValidators.get(name)?.(args);
      if (validation && !validation.valid) {
        return textResult(`Invalid arguments for '${name}': ${validation.errorMessage}`, true);
      }
      if (name === 'console_connect') {
        const r = await connectConsole(config, args.server);
        return textResult(r.alreadyConnected ? 'Already connected.' : 'Connected and buffering console output.');
      }
      if (name === 'console_disconnect') {
        const closed = disconnectConsole(args.server);
        return textResult(closed ? 'Disconnected.' : 'Was not connected.');
      }
      if (name === 'console_tail') {
        const requested = Math.min(Math.max(Math.trunc(Number(args.lines)) || 20, 1), 500);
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

      if (name === 'panel_search') {
        const { total, results } = searchOperations(registry, String(args.query ?? ''), {
          group: args.group ? String(args.group) : undefined,
          limit: Number(args.limit) || undefined,
        });
        const hint =
          total > results.length
            ? ` Showing ${results.length} of ${total}. Narrow the query or group to see the rest.`
            : '';
        return textResult(JSON.stringify({ total, results, hint: `Use panel_describe on an operation name for its parameters.${hint}` }));
      }

      if (name === 'panel_describe') {
        const detail = describeOperation(toolsByName, String(args.operation ?? ''));
        if (!detail) {
          const suggestions = suggestOperations(registry, String(args.operation ?? ''));
          return textResult(
            `Unknown operation: '${args.operation}'.${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''} Use panel_search to find operations.`,
            true,
          );
        }
        return textResult(JSON.stringify(detail));
      }

      if (name === 'panel_call') {
        const tool = toolsByName.get(String(args.operation ?? ''));
        if (!tool) {
          const suggestions = suggestOperations(registry, String(args.operation ?? ''));
          return textResult(
            `Unknown operation: '${args.operation}'.${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''} Use panel_search to find operations.`,
            true,
          );
        }
        const params = (args.params ?? {}) as Record<string, any>;
        return await runPanelOperation(config, tool, { ...params, ...(args.confirm === true ? { confirm: true } : {}) }, getOperationValidator(tool));
      }

      const shortcut = toolsByName.get(name);
      if (shortcut && shortcuts.some((s) => s.name === name)) {
        return await runPanelOperation(config, shortcut, args, getOperationValidator(shortcut));
      }

      return textResult(`Unknown tool: ${name}. Use panel_search to find panel operations.`, true);
    } catch (err) {
      return textResult(`Error calling ${name}: ${(err as Error).message}`, true);
    }
  });

  return { server, toolCount: listedTools.length };
}
