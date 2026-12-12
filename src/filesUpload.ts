import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { isAbsolute, join, posix } from 'node:path';
import { callPanel } from './client.js';
import type { Config } from './config.js';
import type { ToolDef } from './toolgen.js';

export const uploadTool = {
  name: 'files_upload',
  description: 'Upload one local artifact (basename in the configured outbox, up to 64 MiB) to a server path, overwriting it. Requires confirm:true. Checks remote SHA-256.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['server', 'source', 'path', 'confirm'],
    properties: {
      server: { type: 'string', format: 'uuid' },
      source: { type: 'string', pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_. +_-]*$', maxLength: 255 },
      path: { type: 'string', minLength: 1, maxLength: 512 },
      confirm: { type: 'boolean', const: true },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

export function uploadEnabled(config: Config) {
  return config.transport === 'stdio' && !!config.uploadDir && isAbsolute(config.uploadDir) && !!config.uploadOrigin;
}

// Snapshot the bytes once so the digest always describes the exact multipart payload.
export async function artifact(file: string, signal: AbortSignal) {
  if (!constants.O_NOFOLLOW) throw new Error('Safe artifact opening unavailable.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) throw new Error('Invalid artifact.');
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Short read.');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) throw new Error('Artifact changed.');
    return bytes;
  } finally {
    await handle.close();
  }
}

export function remoteFile(path: string) {
  const relative = path.replace(/^\//, '');
  if (/[\u0000-\u001f"\\]/u.test(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid server file path.');
  }
  return '/' + relative;
}

// Only accept cleartext on the explicitly pinned panel origin with a literal RFC 1918 address.
function privatePanel(config: Config, url: URL) {
  if (!config.allowPrivateHttp || url.protocol !== 'http:' || url.origin !== new URL(config.panelUrl).origin) return false;
  return isIPv4(url.hostname) && /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(url.hostname);
}

export function signedUrl(config: Config, body: unknown) {
  const url = new URL((body as { url: string }).url);
  if (url.origin !== config.uploadOrigin || (url.protocol !== 'https:' && !privatePanel(config, url)) || url.username || url.password || !url.searchParams.get('token')) {
    throw new Error();
  }
  return url;
}

export interface UploadArgs { server: string; source: string; path: string; confirm: true; expectedDigest?: string }

export async function uploadFile(
  config: Config, catalog: ReadonlyMap<string, ToolDef>,
  { server, source, path, expectedDigest }: UploadArgs, signal: AbortSignal,
) {
  if (!uploadEnabled(config)) throw new Error('Set MCP_UPLOAD_DIR and MCP_UPLOAD_ORIGIN for stdio uploads.');
  const sign = catalog.get('files_get_upload_url');
  const fingerprint = catalog.get('files_fingerprint');
  if (!sign || !fingerprint) throw new Error('Panel must support signed uploads and fingerprints.');
  const file = remoteFile(path);
  let message = 'Cannot read artifact. Use a regular file without links in the outbox up to 64 MiB.';
  let dispatched = false;
  try {
    signal.throwIfAborted();
    const bytes = await artifact(join(config.uploadDir!, source), signal);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (expectedDigest && sha256 !== expectedDigest) return { status: 'error', file, message: 'Local artifact changed.' };
    message = 'Could not obtain a trusted signed upload URL. Check panel permissions and MCP_UPLOAD_ORIGIN.';
    const options = { signal, redirect: 'error' as const };
    const signed = await callPanel(config, sign, { server }, options);
    if (!signed.ok) throw new Error();
    const url = signedUrl(config, signed.body);
    url.searchParams.set('directory', posix.dirname(file));
    url.searchParams.set('total_size', String(bytes.length));
    const body = new FormData();
    body.set('file', new Blob([bytes]), posix.basename(file));
    message = 'Upload outcome unknown. Check the remote file before retrying.';
    dispatched = true;
    const response = await fetch(url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    });
    await response.body?.cancel();
    if (!response.ok) return { status: 'unverified', file, sha256, http_status: response.status, message };
    message = 'Upload accepted but verification failed. Check the remote file before retrying.';
    const check = await callPanel(config, fingerprint, { server, file, algorithm: 'sha256' }, options);
    const actual = (check.body as { fingerprint?: string })?.fingerprint;
    if (!check.ok || typeof actual !== 'string' || !/^[a-f0-9]{64}$/i.test(actual)) throw new Error();
    return { status: actual.toLowerCase() === sha256 ? 'verified' : 'mismatch', file, bytes: bytes.length, sha256 };
  } catch {
    // Network errors and response bodies may contain the signed URL or local path.
    if (!dispatched) signal.throwIfAborted();
    return { status: dispatched ? 'unverified' : 'error', file, message };
  }
}
