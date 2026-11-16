import type { ToolDef } from './toolgen.js';

export interface OperationSummary {
  operation: string;
  method: string;
  path: string;
  destructive: boolean;
}

export function summarizeTool(t: ToolDef): OperationSummary {
  return { operation: t.name, method: t.method, path: t.pathTemplate, destructive: t.destructive };
}

// Keep shortcut order stable; omit operations absent from the live spec.
export const SHORTCUT_NAMES = [
  'server_list',
  'server_get',
  'power_action',
  'files_list',
  'files_read',
  'files_write',
  'console_send_command',
] as const;

export const SHORTCUT_DESCRIPTIONS: Record<string, string> = {
  server_list: 'List all game servers (id, name, status). Start here to get a server ID.',
  server_get: 'Get details for one server by ID.',
  power_action: 'Start/stop/restart/kill a server. DESTRUCTIVE: requires confirm:true.',
  files_list: 'List files in a server directory.',
  files_read: 'Read a text file from a server.',
  files_write: 'Write/overwrite a text file on a server. DESTRUCTIVE: requires confirm:true.',
  console_send_command: 'Send a command to a running server console (read output with console_tail).',
};

export function shortcutTools(toolsByName: Map<string, ToolDef>): ToolDef[] {
  const out: ToolDef[] = [];
  for (const name of SHORTCUT_NAMES) {
    const t = toolsByName.get(name);
    if (!t) continue;
    const human = SHORTCUT_DESCRIPTIONS[name];
    out.push({
      ...t,
      description: human ? `${human} (${t.method.toUpperCase()} ${t.pathTemplate})` : t.description,
    });
  }
  return out;
}

export interface SearchOptions {
  group?: string;
  limit?: number;
}

export interface SearchResult {
  total: number;
  results: OperationSummary[];
}

/** Every query token must match the operation name, path, or method. */
export function searchOperations(tools: ToolDef[], query: string, opts: SearchOptions = {}): SearchResult {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 15) || 15, 1), 30);
  const group = (opts.group ?? '').trim().toLowerCase();
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

  const scored: Array<{ tool: ToolDef; score: number }> = [];
  for (const tool of tools) {
    const name = tool.name.toLowerCase();
    if (group && !name.startsWith(group)) continue;
    let score = 0;
    let allMatch = true;
    for (const tok of tokens) {
      const inName = name.includes(tok);
      const inPath = tool.pathTemplate.toLowerCase().includes(tok);
      const isMethod = tool.method === tok;
      if (!inName && !inPath && !isMethod) {
        allMatch = false;
        break;
      }
      if (inName) score += 3;
      if (isMethod) score += 2;
      if (inPath) score += 1;
    }
    if (!allMatch) continue;
    if (tokens.length === 0) score = 1;
    if (tokens.length > 0 && name === tokens.join('_')) score += 10;
    scored.push({ tool, score });
  }
  scored.sort(
    (a, b) => b.score - a.score || a.tool.name.length - b.tool.name.length || a.tool.name.localeCompare(b.tool.name),
  );
  return {
    total: scored.length,
    results: scored.slice(0, limit).map(({ tool }) => summarizeTool(tool)),
  };
}

export interface OperationDetail {
  operation: string;
  method: string;
  path: string;
  description: string;
  destructive: boolean;
  readOnly: boolean;
  inputSchema: ToolDef['inputSchema'];
  callHint: string;
}

export function describeOperation(toolsByName: Map<string, ToolDef>, name: string): OperationDetail | null {
  const t = toolsByName.get(name);
  if (!t) return null;
  return {
    operation: t.name,
    method: t.method,
    path: t.pathTemplate,
    description: t.description,
    destructive: t.destructive,
    readOnly: t.readOnly,
    inputSchema: t.inputSchema,
    callHint: `Call panel_call with {"operation": "${t.name}", "params": {...}}. ${
      t.destructive ? 'This is destructive: include "confirm": true inside params.' : ''
    }`,
  };
}

export function suggestOperations(tools: ToolDef[], name: string, limit = 3): string[] {
  const needle = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!needle) return [];
  const prefix = name.toLowerCase().split(/[^a-z0-9]+/)[0];
  const ranked = tools
    .map((t) => {
      const flat = t.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      let score = 0;
      if (flat === needle) score = 100;
      else if (flat.includes(needle) || needle.includes(flat)) score = 50;
      else if (t.name.toLowerCase().startsWith(prefix) && prefix.length >= 3) score = 10;
      return { name: t.name, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return ranked.slice(0, limit).map((r) => r.name);
}
