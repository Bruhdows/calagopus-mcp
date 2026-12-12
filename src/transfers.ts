import { createHash } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { isAbsolute, join, posix } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { callPanel } from './client.js';
import type { Config } from './config.js';
import { consoleActionSchema, runConsoleAction } from './consoleAction.js';
import { artifact, remoteFile, signedUrl, uploadEnabled, uploadFile, uploadTool } from './filesUpload.js';
import type { ToolDef } from './toolgen.js';

const { server, source, path, confirm } = uploadTool.inputSchema.properties;
const { success_pattern, failure_pattern, timeout_seconds } = consoleActionSchema.properties;
const files = {
  type: 'array', minItems: 1, maxItems: 25,
  items: {
    type: 'object', additionalProperties: false, required: ['local', 'path'],
    properties: { local: { ...source, description: 'Local basename in the configured outbox or pull directory.' }, path },
  },
};
const descriptions = {
  files_diff: 'Compare up to 25 outbox files to server paths by SHA-256. Reports changed, missing and unchanged without writing.',
  files_sync: 'Upload only missing or changed outbox files, verifying SHA-256. Stops on failure. No deletes or restart.',
  files_pull: 'Download selected server files to new basenames in the local pull directory. Verify SHA-256 and never overwrite.',
  deploy: 'For changed files only, stop the server if running, wait for a successful backup, sync and start with live startup verification. Failure may leave the server offline.',
};
export type TransferName = keyof typeof descriptions;
export const transferTools = Object.entries(descriptions).map(([name, description]) => ({
  name, description,
  inputSchema: {
    type: 'object', additionalProperties: false,
    required: ['server', 'files', ...(name === 'files_diff' ? [] : ['confirm']), ...(name === 'deploy' ? ['success_pattern'] : [])],
    properties: {
      server, files, ...(name === 'files_diff' ? {} : { confirm }),
      ...(name === 'deploy' ? { success_pattern, failure_pattern, timeout_seconds } : {}),
    },
  },
  annotations: { readOnlyHint: name === 'files_diff', destructiveHint: name !== 'files_diff', idempotentHint: false, openWorldHint: true },
}));

export function transferEnabled(config: Config, name: string) {
  if (config.transport !== 'stdio') return false;
  if (name === 'files_pull') return !!config.pullDir && isAbsolute(config.pullDir) && !!config.uploadOrigin;
  if (name === 'files_diff') return !!config.uploadDir && isAbsolute(config.uploadDir);
  return uploadEnabled(config);
}

export interface TransferArgs {
  server: string;
  files: { local: string; path: string }[];
  success_pattern?: string;
  failure_pattern?: string;
  timeout_seconds?: number;
}

async function download(config: Config, body: unknown, signal: AbortSignal) {
  const response = await fetch(signedUrl(config, body), {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    headers: { Accept: 'application/octet-stream' },
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (!response.ok) throw new Error();
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > 64 * 1024 * 1024) throw new Error();
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
interface Entry {
  file: string;
  local: string;
  status: string;
  remote?: string | null;
  sha256?: string;
}

export async function transfer(
  config: Config, catalog: ReadonlyMap<string, ToolDef>, name: TransferName, args: TransferArgs, signal: AbortSignal,
) {
  if (!transferEnabled(config, name)) throw new Error('Enable the appropriate stdio transfer directories and Wings origin.');
  const { server } = args;
  const entries: Entry[] = args.files.map(item => ({ file: remoteFile(item.path), local: item.local, status: 'pending' }));
  if (new Set(entries.map(e => e.file)).size !== entries.length ||
      (name === 'files_pull' && new Set(entries.map(e => e.local)).size !== entries.length)) {
    throw new Error('Duplicate destination or server path.');
  }
  if (name === 'deploy' && (!args.success_pattern?.trim() || args.failure_pattern?.trim() === '')) {
    throw new Error('Use non-blank startup markers.');
  }
  let phase = 'preflight';
  let http_status: number | undefined;
  let backup: string | undefined;
  let active: Entry | undefined;
  const report = (status: string) => ({ status, phase, backup, entries, file: active?.file, http_status });
  const options = { signal, redirect: 'error' as const };
  async function panel(operation: string, params = {}, requestSignal = signal) {
    requestSignal.throwIfAborted();
    const tool = catalog.get(operation);
    if (!tool) throw new Error();
    const result = await callPanel(config, tool, { server, ...params }, { ...options, signal: requestSignal });
    if (!result.ok) {
      http_status = result.status;
      throw new Error();
    }
    return result.body as Record<string, any>;
  }
  async function fingerprint(file: string) {
    const result = await callPanel(config, catalog.get('files_fingerprint')!, { server, file, algorithm: 'sha256' }, options);
    if (result.status === 404) return null;
    if (!result.ok) http_status = result.status;
    const hash = (result.body as { fingerprint?: string })?.fingerprint;
    if (!result.ok || typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) throw new Error();
    return hash.toLowerCase();
  }
  async function state(s = signal) {
    return (await panel('server_resources_list', {}, s)).resources.state;
  }
  async function poll(check: (s: AbortSignal) => Promise<boolean>) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    while (!await check(deadline)) await wait(1500, undefined, { signal: deadline });
  }
  try {
    const required = ['files_fingerprint'];
    if (name === 'files_pull') required.push('files_get_download_url');
    if (name === 'files_sync' || name === 'deploy') required.push('files_get_upload_url');
    if (name === 'deploy') required.push('server_resources_list', 'power_action', 'backups_create', 'backups_get');
    if (required.some(op => !catalog.has(op))) return report('unavailable');

    for (const entry of entries) {
      active = entry;
      const { local, file } = entry;
      phase = 'fingerprint';
      entry.remote = await fingerprint(file);
      if (name === 'files_pull') {
        if (!entry.remote) return report('missing');
        phase = 'download';
        const signed = await panel('files_get_download_url', {
          root: posix.dirname(file), files: [posix.basename(file)], directory: false, archive_format: 'tar_gz',
        });
        const bytes = await download(config, signed, signal);
        entry.sha256 = digest(bytes);
        if (entry.sha256 !== entry.remote) return report('mismatch');
        phase = 'save';
        signal.throwIfAborted();
        const target = join(config.pullDir!, local);
        const handle = await open(target, 'wx', 0o600);
        try {
          await handle.writeFile(bytes, { signal });
        } catch (error) {
          await unlink(target);
          throw error;
        } finally {
          await handle.close();
        }
        entry.status = 'saved';
      } else {
        phase = 'local';
        entry.sha256 = digest(await artifact(join(config.uploadDir!, local), signal));
        entry.status = !entry.remote ? 'missing' : entry.remote === entry.sha256 ? 'unchanged' : 'changed';
      }
    }
    active = undefined;
    phase = 'compare';
    if (name === 'files_pull' || name === 'files_diff') return report('complete');
    if (entries.every(entry => entry.status === 'unchanged')) return report('unchanged');

    if (name === 'deploy') {
      phase = 'state';
      const initial = await state();
      if (initial === 'running') {
        phase = 'stop';
        await panel('power_action', { action: 'stop' });
        await poll(async s => await state(s) === 'offline');
      } else if (initial !== 'offline') return report('busy');
      phase = 'backup';
      const created = await panel('backups_create', { ignored_files: [], name: 'Before MCP deployment' });
      const id = created.backup.uuid;
      if (typeof id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error();
      backup = id;
      await poll(async s => {
        const current = (await panel('backups_get', { backup }, s)).backup;
        if (current.uuid !== backup) throw new Error();
        if (!current.completed) return false;
        if (current.is_successful !== true) throw new Error();
        return true;
      });
      phase = 'state';
      if (await state() !== 'offline') return report('busy');
    }
    for (const entry of entries) {
      if (name === 'files_sync' && entry.status === 'unchanged') continue;
      active = entry;
      phase = 'recheck';
      if (await fingerprint(entry.file) !== entry.remote) return report('drift');
      if (entry.status === 'unchanged') continue;
      phase = 'upload';
      const result = await uploadFile(config, catalog, {
        server, source: entry.local, path: entry.file, confirm: true, expectedDigest: entry.sha256,
      }, signal);
      entry.status = result.status;
      if (entry.status !== 'verified') return { ...report('failed'), upload: result };
    }
    active = undefined;
    if (name === 'deploy') {
      phase = 'start';
      const startup = await runConsoleAction(config, catalog, {
        server, action: 'start', success_pattern: args.success_pattern!,
        failure_pattern: args.failure_pattern, timeout_seconds: args.timeout_seconds,
      }, signal);
      return { ...report(startup.status === 'matched' ? 'complete' : 'failed'), startup };
    }
    return report('complete');
  } catch {
    return report(signal.aborted ? 'cancelled' : 'failed');
  }
}
