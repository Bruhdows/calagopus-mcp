import type { HttpMethod, JsonSchema, OpenApiOperation, OpenApiSpec } from './spec.js';
import { isHttpMethod } from './spec.js';
import { pruneDefs } from './schema.js';

export interface ToolParam {
  name: string;
  in: 'path' | 'query';
  required: boolean;
}

export type BodyMode = 'none' | 'json' | 'text' | 'binary';

export interface ToolDef {
  name: string;
  method: HttpMethod;
  pathTemplate: string;
  description: string;
  destructive: boolean;
  readOnly: boolean;
  params: ToolParam[];
  bodyMode: BodyMode;
  bodyRequired: boolean;
  /** true if the JSON request body's top-level schema is an object whose properties
   * should be merged directly into the tool's flat input (the common case). */
  bodyIsFlatObject: boolean;
  inputSchema: JsonSchema;
}

/** Friendly renames for operationIds that the generic namer produces awkward names for.
 * Keyed by operationId (stable, unique per the spec) -> desired tool name. */
const NAME_OVERRIDES: Record<string, string> = {
  get_api_client_servers_server_files_contents: 'files_read',
  get_api_client_servers_server_files_upload: 'files_get_upload_url',
  get_api_client_servers_server_files_download: 'files_get_download_url',
  post_api_client_servers_server_power: 'power_action',
  post_api_client_servers_server_command: 'console_send_command',
  get_api_client_servers_server_websocket: 'console_get_websocket',
  get_api_client_servers: 'server_list',
  // Both reduce to "admin_nests_eggs_delete" otherwise (bulk-by-ids POST vs. single-item DELETE).
  post_api_admin_nests_nest_eggs_delete: 'admin_nests_eggs_bulk_delete',
  delete_api_admin_nests_nest_eggs_egg: 'admin_nests_eggs_delete',
};

/** Path/operation name fragments that make a mutation destructive enough to require confirm:true. */
const DESTRUCTIVE_RE = /(?:^|_)(delete|remove|kill|restore|purge|wipe)(?:_|$)/;
const DESTRUCTIVE_NAME_OVERRIDES = new Set(['power_action', 'files_write', 'files_decompress', 'databases_rotate_password_create']);

const CLIENT_SUB_GROUP: Record<string, string> = {
  files: 'files',
  backups: 'backups',
  databases: 'databases',
  schedules: 'schedules',
  subusers: 'subusers',
  allocations: 'network',
  startup: 'startup',
  settings: 'server_settings',
  resources: 'server',
  activity: 'server',
  logs: 'server',
  mounts: 'server_mounts',
  announcements: 'server',
  command: 'console',
  websocket: 'console',
  power: 'power',
};

function toWords(seg: string): string {
  return seg.replace(/-/g, '_');
}

/** Turns the remaining path segments (after the group has been decided) into an action
 * name, folding the HTTP method into a verb (list/get/create/update/delete) whenever the
 * segments are plain nouns rather than already-verb-like path fragments.
 *
 * Non-trailing (parent-scoping) param segments are dropped by default — e.g.
 * /database-agent-hosts/{host}/instances doesn't need "host" in the name, it's implied
 * by the tool already being under that resource. `includeParentWords` re-adds them,
 * used only to disambiguate the rare case where two different paths would otherwise
 * produce the same name (see generateTools' collision-resolution pass). */
function buildAction(method: HttpMethod, segs: string[], includeParentWords = false): string {
  const trailingIsParam = segs.length > 0 && segs[segs.length - 1].startsWith('{');
  const words: string[] = [];
  segs.forEach((seg, i) => {
    const isLast = i === segs.length - 1;
    if (seg.startsWith('{')) {
      if (!isLast && includeParentWords) words.push(toWords(seg.slice(1, -1)));
      // trailing param contributes no word: it signals get/update/delete instead
    } else {
      words.push(toWords(seg));
    }
  });

  if (words.length === 0) {
    const verb = { get: trailingIsParam ? 'get' : 'list', post: 'create', put: 'update', patch: 'update', delete: 'delete' }[method];
    return verb;
  }

  const VERB_WORDS = new Set([
    'list', 'get', 'create', 'update', 'delete', 'install', 'uninstall', 'rename', 'move', 'copy', 'copy_many',
    'copy_remote', 'chmod', 'compress', 'decompress', 'search', 'write', 'contents', 'download', 'upload', 'rotate',
    'reset', 'test', 'trigger', 'run', 'send', 'revoke', 'regenerate', 'assign', 'unassign', 'enable', 'disable',
    'lock', 'unlock', 'cancel', 'pull', 'fingerprint', 'query', 'command', 'timezone', 'docker_image',
  ]);
  const lastWord = words[words.length - 1];
  if (VERB_WORDS.has(lastWord)) return words.join('_');

  const isCollectionLike = !trailingIsParam && lastWord.endsWith('s') && lastWord !== 'status';
  const verb = trailingIsParam
    ? { get: 'get', post: 'create', put: 'update', patch: 'update', delete: 'delete' }[method]
    : isCollectionLike
      ? { get: 'list', post: 'create', put: 'update', patch: 'update', delete: 'delete' }[method]
      : { get: 'get', post: 'create', put: 'update', patch: 'update', delete: 'delete' }[method];
  return [...words, verb].join('_');
}

function generateName(method: HttpMethod, pathTemplate: string, includeParentWords = false): string | null {
  const segs = pathTemplate.split('/').filter(Boolean);
  segs.shift(); // 'api'
  const ns = segs.shift();
  if (ns === 'client') {
    if (segs[0] === 'servers') {
      segs.shift();
      const next: string | undefined = segs[0];
      if (next === '{server}') {
        segs.shift();
        if (segs.length === 0) {
          return 'server_' + ({ get: 'get', delete: 'delete', patch: 'update' } as Record<string, string>)[method];
        }
        const sub = segs.shift()!;
        const group = CLIENT_SUB_GROUP[sub] || sub;
        // resources/activity/logs/announcements all map to the generic 'server' group,
        // so the sub-resource word itself must survive into the action (otherwise every
        // one of them collapses to plain "list").
        const actionSegs = group === 'server' ? [sub, ...segs] : segs;
        return group + '_' + buildAction(method, actionSegs, includeParentWords);
      }
      return 'server_' + buildAction(method, segs, includeParentWords);
    }
    if (segs[0] === 'account') {
      segs.shift();
      return 'account_' + buildAction(method, segs, includeParentWords);
    }
    if (segs[0] === 'permissions') return 'account_permissions';
    return null;
  }
  if (ns === 'admin') {
    const resource = segs.shift();
    if (!resource) return null;
    const group = 'admin_' + resource.replace(/-/g, '_');
    return group + '_' + buildAction(method, segs, includeParentWords);
  }
  // auth, remote, top-level settings/languages/announcements: not exposed as tools
  // (auth is session/cookie based; remote is node-agent-internal; the rest are public
  // single-value lookups not worth a tool each).
  return null;
}

function extractParams(op: OpenApiOperation): { pathParams: ToolParam[]; queryParams: ToolParam[]; properties: Record<string, JsonSchema>; required: string[] } {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const pathParams: ToolParam[] = [];
  const queryParams: ToolParam[] = [];
  for (const p of op.parameters ?? []) {
    if (p.in !== 'path' && p.in !== 'query') continue;
    const entry: ToolParam = { name: p.name, in: p.in as 'path' | 'query', required: !!p.required };
    if (p.in === 'path') pathParams.push(entry);
    else queryParams.push(entry);
    properties[p.name] = { ...(p.schema ?? { type: 'string' }), description: p.description };
    if (p.required) required.push(p.name);
  }
  return { pathParams, queryParams, properties, required };
}

/** Builds one ToolDef per REST operation in the spec's /api/client and /api/admin trees.
 * Operations under /api/auth and /api/remote are skipped (session-based login/register,
 * and node-agent-internal endpoints respectively — neither usable with a personal API key). */
interface OpRef {
  key: string;
  opId: string;
  method: HttpMethod;
  pathTemplate: string;
}

/** Resolves a final, unique name per operation in two passes: names are generated short
 * (dropping parent-scoping param words, e.g. no "host" in ".../hosts/{host}/config") and
 * only lengthened — by re-adding those parent words — for the operations actually
 * involved in a collision (e.g. a global vs. per-parent "list" landing on the same
 * word). A numeric suffix is the last-resort fallback if that still collides. */
function resolveToolNames(spec: OpenApiSpec): Map<string, string> {
  const ops: OpRef[] = [];
  for (const [pathTemplate, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (!isHttpMethod(method)) continue;
      ops.push({ key: `${method} ${pathTemplate}`, opId: op.operationId ?? `${method}_${pathTemplate}`, method, pathTemplate });
    }
  }

  const shortNames = new Map<string, string>();
  const groups = new Map<string, OpRef[]>();
  for (const ref of ops) {
    const name = NAME_OVERRIDES[ref.opId] ?? generateName(ref.method, ref.pathTemplate, false);
    if (!name) continue;
    shortNames.set(ref.key, name);
    (groups.get(name) ?? groups.set(name, []).get(name)!).push(ref);
  }

  const final = new Map<string, string>();
  for (const [name, group] of groups) {
    if (group.length === 1) {
      final.set(group[0].key, name);
      continue;
    }
    // Collision: try lengthening each colliding op's name with its parent param words.
    const longSeen = new Map<string, number>();
    for (const ref of group) {
      const longName = NAME_OVERRIDES[ref.opId] ?? generateName(ref.method, ref.pathTemplate, true) ?? name;
      const count = longSeen.get(longName) ?? 0;
      longSeen.set(longName, count + 1);
      final.set(ref.key, count > 0 ? `${longName}_${count + 1}` : longName);
    }
  }
  return final;
}

export function generateTools(spec: OpenApiSpec): ToolDef[] {
  const allDefs = spec.components?.schemas ?? {};
  const names = resolveToolNames(spec);
  const tools: ToolDef[] = [];

  for (const [pathTemplate, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (!isHttpMethod(method)) continue;
      const name = names.get(`${method} ${pathTemplate}`);
      if (!name) continue;

      const { pathParams, queryParams, properties, required } = extractParams(op);

      let bodyMode: BodyMode = 'none';
      let bodyRequired = false;
      let bodyIsFlatObject = false;

      const body = op.requestBody;
      if (body?.content) {
        bodyRequired = !!body.required;
        if (body.content['application/json']) {
          bodyMode = 'json';
          const bodySchema = body.content['application/json'].schema ?? {};
          if (bodySchema.type === 'object' || bodySchema.properties || bodySchema.$ref) {
            bodyIsFlatObject = true;
            // Merge body object properties directly into the flat tool input.
            const resolved = bodySchema.$ref
              ? (allDefs[bodySchema.$ref.replace('#/components/schemas/', '')] ?? bodySchema)
              : bodySchema;
            for (const [k, v] of Object.entries(resolved.properties ?? {})) {
              properties[k] = v as JsonSchema;
            }
            for (const r of resolved.required ?? []) required.push(r);
          } else {
            properties['body'] = bodySchema;
            if (bodyRequired) required.push('body');
          }
        } else if (body.content['text/plain']) {
          bodyMode = 'text';
          properties['content'] = { type: 'string', description: 'Raw text body sent as text/plain' };
          if (bodyRequired) required.push('content');
        } else if (body.content['application/octet-stream']) {
          bodyMode = 'binary';
          properties['content_base64'] = { type: 'string', description: 'Base64-encoded raw bytes sent as application/octet-stream' };
          if (bodyRequired) required.push('content_base64');
        }
      }

      // Prune once, over the *complete* properties object (all path/query/body fields
      // merged in above) — keyed, not positional, so nothing can fall out of alignment.
      const propEntries = Object.entries(properties);
      const { schemas: prunedRoots, defs } = pruneDefs(propEntries.map(([, v]) => v), allDefs);
      const rewrittenProps: Record<string, JsonSchema> = {};
      propEntries.forEach(([key], i) => {
        rewrittenProps[key] = prunedRoots[i];
      });

      const inputSchema: JsonSchema = {
        type: 'object',
        properties: rewrittenProps,
        ...(required.length ? { required: [...new Set(required)] } : {}),
        ...(Object.keys(defs).length ? { $defs: defs } : {}),
      };

      const destructive = method === 'delete' || DESTRUCTIVE_RE.test(name) || DESTRUCTIVE_NAME_OVERRIDES.has(name);
      const readOnly = method === 'get';
      if (destructive) {
        inputSchema.properties.confirm = {
          type: 'boolean',
          description: 'Must be set to true to actually perform this destructive/irreversible action.',
        };
        inputSchema.required = [...new Set([...(inputSchema.required ?? []), 'confirm'])];
      }

      tools.push({
        name,
        method,
        pathTemplate,
        description: buildDescription(name, method, pathTemplate, destructive),
        destructive,
        readOnly,
        params: [...pathParams, ...queryParams],
        bodyMode,
        bodyRequired,
        bodyIsFlatObject,
        inputSchema,
      });
    }
  }

  return tools.sort((a, b) => a.name.localeCompare(b.name));
}

function buildDescription(name: string, method: HttpMethod, pathTemplate: string, destructive: boolean): string {
  const base = `${method.toUpperCase()} ${pathTemplate}`;
  return destructive ? `${base} — DESTRUCTIVE: requires confirm:true.` : base;
}
