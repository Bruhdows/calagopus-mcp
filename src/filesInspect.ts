import { callPanel } from './client.js';
import type { Config } from './config.js';
import type { ToolDef } from './toolgen.js';

export const filesInspectSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['server', 'paths'],
  properties: {
    server: { type: 'string', format: 'uuid' },
    paths: {
      type: 'array',
      minItems: 1,
      maxItems: 25,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 512, description: 'Path relative to the server root, optionally starting with /.' },
          sha256: { type: 'boolean', description: 'Include the file fingerprint.' },
          lines: {
            type: 'object',
            additionalProperties: false,
            required: ['start', 'end'],
            properties: {
              start: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
              end: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            },
            description: 'One-based inclusive range, up to 100 lines.',
          },
        },
      },
    },
  },
};

export interface FilesInspectArgs {
  server: string;
  paths: Array<{ path: string; sha256?: boolean; lines?: { start: number; end: number } }>;
}

type Field<T> =
  | { status: 'ok'; value: T }
  | { status: 'unavailable' | 'not_found' | 'error' | 'truncated'; http_status?: number };

interface Metadata {
  size?: number;
  directory?: boolean;
  symlink?: boolean;
  modified?: number | string;
}

interface LineRange {
  content: string;
  start: number | null;
  end: number | null;
  eof: boolean;
  truncated: boolean;
}

interface Entry {
  path: string;
  stat: Field<Metadata>;
  sha256?: Field<string>;
  lines?: Field<LineRange>;
}

const MAX_OUTPUT_BYTES = 8192;

function boundedResults(entries: Entry[]) {
  const result = { entries, truncated: entries.some((entry) => entry.lines?.status === 'ok' && entry.lines.value.truncated), omitted_paths: 0 };
  const overBudget = () => Buffer.byteLength(JSON.stringify(result)) > MAX_OUTPUT_BYTES;
  if (!overBudget()) return result;

  result.truncated = true;
  for (const entry of [...entries].reverse()) {
    if (entry.lines?.status === 'ok') entry.lines = { status: 'truncated' };
    if (!overBudget()) return result;
  }
  while (overBudget()) {
    entries.pop();
    result.omitted_paths++;
  }
  return result;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function metadata(value: Record<string, unknown>): Metadata {
  const { size, directory, symlink, modified } = value;
  return {
    size: typeof size === 'number' ? size : undefined,
    directory: typeof directory === 'boolean' ? directory : undefined,
    symlink: typeof symlink === 'boolean' ? symlink : undefined,
    modified: typeof modified === 'number' || typeof modified === 'string' ? modified : undefined,
  };
}

function lineRange(body: unknown): LineRange | undefined {
  const data = object(body);
  if (!data || typeof data.content !== 'string' || typeof data.eof !== 'boolean') return;
  const limit = 2048;
  const truncated = data.content.length > limit;
  return {
    content: data.content.slice(0, limit),
    start: typeof data.start_line === 'number' ? data.start_line : null,
    end: typeof data.end_line === 'number' ? data.end_line : null,
    eof: data.eof,
    truncated,
  };
}

export async function inspectFiles(
  config: Config,
  catalog: ReadonlyMap<string, ToolDef>,
  { server, paths }: FilesInspectArgs,
  signal: AbortSignal,
) {
  const relativePaths = paths.map(({ path, lines }) => {
    const relative = path.replace(/^\//, '');
    if (/[\u0000-\u001f\\]/u.test(relative) || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('Use server-root file paths without empty segments or traversal.');
    }
    if (lines && (lines.end < lines.start || lines.end - lines.start >= 100)) {
      throw new Error('Line ranges must be ordered and contain up to 100 lines.');
    }
    return relative;
  });
  if (new Set(relativePaths).size !== paths.length) throw new Error('File paths must be unique.');

  async function readField<T>(
    name: string,
    args: Record<string, unknown>,
    parse: (body: unknown) => T | undefined,
  ): Promise<Field<T>> {
    const tool = catalog.get(name);
    if (!tool) return { status: 'unavailable' };
    try {
      const result = await callPanel(config, tool, { server, ...args }, { signal });
      if (!result.ok) return { status: result.status === 404 ? 'not_found' : 'error', http_status: result.status };
      const value = parse(result.body);
      return value === undefined ? { status: 'error' } : { status: 'ok', value };
    } catch {
      signal.throwIfAborted();
      return { status: 'error' };
    }
  }

  const entries: Entry[] = paths.map(({ path }) => ({ path, stat: { status: 'unavailable' } }));
  const jobs: Array<() => Promise<void>> = [async () => {
    const stat = await readField('files_stat_create', { root: '/', files: relativePaths }, (body) => {
      const value = object(body)?.entries;
      if (!Array.isArray(value)) return;
      const byPath = new Map<string, Metadata>();
      for (const item of value) {
        const entry = object(item);
        if (entry && typeof entry.name === 'string') byPath.set(entry.name, metadata(entry));
      }
      return byPath;
    });
    for (const [index, entry] of entries.entries()) {
      if (stat.status !== 'ok') {
        entry.stat = stat;
        continue;
      }
      const value = stat.value.get(relativePaths[index]);
      entry.stat = value ? { status: 'ok', value } : { status: 'not_found' };
    }
  }];
  for (const [index, item] of paths.entries()) {
    const entry = entries[index];
    const file = `/${relativePaths[index]}`;
    if (item.sha256) jobs.push(async () => {
      entry.sha256 = await readField('files_fingerprint', { file, algorithm: 'sha256' }, (body) => {
        const hash = object(body)?.fingerprint;
        return typeof hash === 'string' && /^[\da-f]{64}$/i.test(hash) ? hash.toLowerCase() : undefined;
      });
    });
    const lines = item.lines;
    if (lines) jobs.push(async () => {
      entry.lines = await readField('files_lines_list', { file, start_line: lines.start, end_line: lines.end }, lineRange);
    });
  }

  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
    for (let job = jobs.shift(); job && !signal.aborted; job = jobs.shift()) await job();
  }));
  signal.throwIfAborted();
  return boundedResults(entries);
}
