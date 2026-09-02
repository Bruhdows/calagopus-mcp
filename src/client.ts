import type { Config } from './config.js';
import type { ToolDef } from './toolgen.js';

export interface CallResult {
  status: number;
  ok: boolean;
  /** Parsed JSON, plain text, or a short description for binary/empty bodies. */
  body: unknown;
}

function buildUrl(config: Config, tool: ToolDef, args: Record<string, any>): string {
  let p = tool.pathTemplate;
  const usedQuery = new URLSearchParams();
  for (const param of tool.params) {
    const value = args[param.name];
    if (param.in === 'path') {
      p = p.replace(`{${param.name}}`, encodeURIComponent(String(value ?? '')));
    } else if (value !== undefined && value !== null) {
      if (Array.isArray(value)) {
        for (const v of value) usedQuery.append(param.name, String(v));
      } else {
        usedQuery.append(param.name, String(value));
      }
    }
  }
  const qs = usedQuery.toString();
  return `${config.panelUrl}${p}${qs ? `?${qs}` : ''}`;
}

function buildBody(tool: ToolDef, args: Record<string, any>): { body?: BodyInit; contentType?: string } {
  if (tool.bodyMode === 'none') return {};
  if (tool.bodyMode === 'text') {
    return { body: String(args.content ?? ''), contentType: 'text/plain' };
  }
  if (tool.bodyMode === 'binary') {
    return { body: Buffer.from(String(args.content_base64 ?? ''), 'base64'), contentType: 'application/octet-stream' };
  }
  // json
  const pathQueryNames = new Set(tool.params.map((p) => p.name));
  if (tool.bodyIsFlatObject) {
    const payload: Record<string, any> = {};
    for (const [k, v] of Object.entries(args)) {
      if (pathQueryNames.has(k) || k === 'confirm') continue;
      if (v !== undefined) payload[k] = v;
    }
    return { body: JSON.stringify(payload), contentType: 'application/json' };
  }
  return { body: JSON.stringify(args.body ?? {}), contentType: 'application/json' };
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

/** Executes one generated REST tool against the panel, retrying on rate-limit/5xx with
 * exponential backoff, and returning the panel's own JSON error body untouched on failure
 * so the caller can surface the real message instead of a generic "request failed". */
export async function callPanel(config: Config, tool: ToolDef, args: Record<string, any>): Promise<CallResult> {
  const url = buildUrl(config, tool, args);
  const { body, contentType } = buildBody(tool, args);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    Accept: 'application/json, text/plain, */*',
  };
  if (contentType) headers['Content-Type'] = contentType;

  const isSlow = tool.name.includes('download') || tool.name.includes('upload') || tool.name.includes('compress') || tool.name.includes('backup');
  const timeoutMs = isSlow ? 120_000 : 30_000;

  let attempt = 0;
  let lastErr: unknown;
  while (attempt < 4) {
    attempt++;
    try {
      const res = await fetch(url, {
        method: tool.method.toUpperCase(),
        headers,
        body: body as BodyInit | undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (RETRYABLE_STATUS.has(res.status) && attempt < 4) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2 ** attempt * 250;
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      const ct = res.headers.get('content-type') ?? '';
      let parsedBody: unknown;
      if (ct.includes('application/json')) {
        const text = await res.text();
        parsedBody = text ? JSON.parse(text) : {};
      } else {
        parsedBody = await res.text();
      }
      return { status: res.status, ok: res.ok, body: parsedBody };
    } catch (err) {
      lastErr = err;
      if (attempt >= 4) break;
      await new Promise((r) => setTimeout(r, 2 ** attempt * 250));
    }
  }
  throw new Error(`Request to ${url} failed after ${attempt} attempts: ${(lastErr as Error)?.message ?? 'unknown error'}`);
}

/** Extracts a human-readable message from a Calagopus ApiError body ({errors: string[]}),
 * falling back to the raw body for non-standard error shapes. */
export function extractErrorMessage(body: unknown): string {
  if (body && typeof body === 'object' && Array.isArray((body as any).errors)) {
    return (body as any).errors.join('; ');
  }
  if (typeof body === 'string') return body;
  return JSON.stringify(body);
}
