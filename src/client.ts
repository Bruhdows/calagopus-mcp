import { setTimeout as waitBeforeRetry } from 'node:timers/promises';
import type { Config } from './config.js';
import type { ToolDef } from './toolgen.js';

export interface CallResult {
  status: number;
  ok: boolean;
  body: unknown;
}

function buildUrl(config: Config, tool: ToolDef, args: Record<string, any>): string {
  let requestPath = tool.pathTemplate;
  const query = new URLSearchParams();
  for (const param of tool.params) {
    const value = args[param.name];
    if (param.in === 'path') {
      requestPath = requestPath.replace(`{${param.name}}`, encodeURIComponent(String(value ?? '')));
    } else if (value !== undefined && value !== null) {
      if (Array.isArray(value)) {
        for (const v of value) query.append(param.name, String(v));
      } else {
        query.append(param.name, String(value));
      }
    }
  }
  const queryString = query.toString();
  return `${config.panelUrl}${requestPath}${queryString ? `?${queryString}` : ''}`;
}

function buildBody(tool: ToolDef, args: Record<string, any>): { body?: BodyInit; contentType?: string } {
  if (tool.bodyMode === 'none') return {};
  if (tool.bodyMode === 'text') {
    return { body: String(args.content ?? ''), contentType: 'text/plain' };
  }
  if (tool.bodyMode === 'binary') {
    return { body: Buffer.from(String(args.content_base64 ?? ''), 'base64'), contentType: 'application/octet-stream' };
  }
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

/** Retry reads only. A failed write may already have reached the panel. */
export async function callPanel(
  config: Config,
  tool: ToolDef,
  args: Record<string, any>,
  { signal, redirect }: { signal?: AbortSignal; redirect?: RequestRedirect } = {},
): Promise<CallResult> {
  const url = buildUrl(config, tool, args);
  const { body, contentType } = buildBody(tool, args);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    Accept: 'application/json, text/plain, */*',
  };
  if (contentType) headers['Content-Type'] = contentType;

  const isSlow = tool.name.includes('download') || tool.name.includes('upload') || tool.name.includes('compress') || tool.name.includes('backup');
  const timeoutMs = isSlow ? 120_000 : 30_000;

  const maxAttempts = tool.readOnly ? 4 : 1;
  let attempt = 0;
  let lastErr: unknown;
  while (attempt < maxAttempts) {
    signal?.throwIfAborted();
    attempt++;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, {
        method: tool.method.toUpperCase(),
        headers,
        body,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        redirect,
      });

      if (RETRYABLE_STATUS.has(res.status) && attempt < maxAttempts) {
        await res.body?.cancel();
        const retryAfter = Number(res.headers.get('retry-after'));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : 2 ** attempt * 250;
        await waitBeforeRetry(delay, undefined, { signal });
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
      signal?.throwIfAborted();
      lastErr = err;
      if (attempt >= maxAttempts) break;
      await waitBeforeRetry(2 ** attempt * 250, undefined, { signal });
    }
  }
  throw new Error(`Request to ${url} failed after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${(lastErr as Error)?.message ?? 'unknown error'}`);
}

export function extractErrorMessage(body: unknown): string {
  if (body && typeof body === 'object' && Array.isArray((body as any).errors)) {
    return (body as any).errors.join('; ');
  }
  if (typeof body === 'string') return body;
  return JSON.stringify(body);
}
