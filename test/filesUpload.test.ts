import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateTools } from '../src/toolgen.js';
import { callWorkflow } from '../src/workflowTools.js';

const spec = JSON.parse(readFileSync(new URL('../openapi.snapshot.json', import.meta.url), 'utf8'));
const catalog = new Map(generateTools(spec).map(tool => [tool.name, tool]));
const config = {
  panelUrl: 'https://panel.test', transport: 'stdio' as const, httpPort: 0, apiKey: 'key',
  uploadDir: '', uploadOrigin: 'https://node.test',
};
const args = {
  server: '123e4567-e89b-12d3-a456-426614174000', source: 'app.jar', path: 'plugins/A + B.jar', confirm: true,
};
const bytes = Buffer.from([0, 255, 13, 10, 128]);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const signed = 'https://node.test/upload/file?token=private';
const request = vi.fn<typeof fetch>();
const run = (changes = {}, options = {}) => callWorkflow(
  { ...config, ...options }, catalog, 'files_upload', { ...args, ...changes }, new AbortController().signal,
);

beforeEach(() => {
  config.uploadDir = mkdtempSync(join(tmpdir(), 'upload-'));
  writeFileSync(join(config.uploadDir, args.source), bytes);
  vi.stubGlobal('fetch', request.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(config.uploadDir, { recursive: true });
});

it('posts exact binary bytes without panel auth and verifies the destination', async () => {
  request.mockResolvedValueOnce(Response.json({ url: signed }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ fingerprint: sha256 }));
  expect(await run()).toEqual({ isError: false, data: { status: 'verified', sha256, file: '/' + args.path, bytes: 5 } });
  const [sign, [target, init], check] = request.mock.calls;
  expect(sign[1]?.headers).toMatchObject({ Authorization: 'Bearer key' });
  expect(String(target)).toBe(signed + '&directory=%2Fplugins&total_size=5');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
  expect(init?.headers).toBeUndefined();
  const part = (init?.body as FormData).get('file') as File;
  expect(part.name).toBe('A + B.jar');
  expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes);
  expect(new URL(String(check[0])).searchParams.get('file')).toBe('/' + args.path);
});

it('rejects unsafe inputs and HTTP transport before contacting the panel', async () => {
  symlinkSync(join(config.uploadDir, args.source), join(config.uploadDir, 'link'));
  for (const changes of [{ confirm: false }, { source: '../app.jar' }, { source: 'link' }, { path: '/a/../b' }]) {
    expect((await run(changes)).isError).toBe(true);
  }
  expect((await run({}, { transport: 'http' })).isError).toBe(true);
  expect((await run({}, { uploadDir: undefined })).isError).toBe(true);
  expect(request).not.toHaveBeenCalled();
});

it('rejects an unexpected origin without returning credentials', async () => {
  request.mockResolvedValueOnce(Response.json({ url: signed.replace('node.test', 'wrong.test') }));
  const result = await run();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('private');
  expect(request).toHaveBeenCalledTimes(1);
});

it('does not retry or disclose an ambiguous write', async () => {
  request.mockResolvedValueOnce(Response.json({ url: signed })).mockRejectedValueOnce(new Error(signed));
  const result = await run();
  expect(result).toMatchObject({ isError: true, data: { status: 'unverified' } });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(request).toHaveBeenCalledTimes(2);
});

it('reports a digest mismatch as failure', async () => {
  request.mockResolvedValueOnce(Response.json({ url: signed })).mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ fingerprint: '0'.repeat(64) }));
  expect(await run()).toMatchObject({ isError: true, data: { status: 'mismatch' } });
});

function workflow(name: string, extra = {}, settings = {}) {
  return callWorkflow({ ...config, pullDir: config.uploadDir, ...settings }, catalog, name, {
    server: args.server, files: [{ local: args.source, path: args.path }],
    ...(name === 'files_diff' ? {} : { confirm: true }), ...extra,
  }, new AbortController().signal);
}

const fingerprint = (hash = sha256) => Response.json({ fingerprint: hash });
const old = '1'.repeat(64);

it('compares by digest and skips identical deployments without power or backup requests', async () => {
  request.mockResolvedValueOnce(fingerprint(old)).mockResolvedValueOnce(fingerprint());
  expect(await workflow('files_diff')).toMatchObject({ isError: false, data: { entries: [{ status: 'changed' }] } });
  expect(await workflow('deploy', { success_pattern: 'Done' })).toMatchObject({ isError: false, data: { status: 'unchanged' } });
  expect(request).toHaveBeenCalledTimes(2);
});

it('syncs only missing or changed files and stops on drift', async () => {
  const absent = () => Response.json({}, { status: 404 });
  request.mockResolvedValueOnce(fingerprint()).mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(absent())
    .mockResolvedValueOnce(Response.json({ url: signed })).mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(fingerprint());
  const files = ['same.jar', 'new.jar'].map(path => ({ local: args.source, path }));
  expect(await workflow('files_sync', { files })).toMatchObject({
    isError: false, data: { entries: [{ status: 'unchanged' }, { status: 'verified' }] },
  });
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  request.mockResolvedValueOnce(fingerprint(old)).mockResolvedValueOnce(fingerprint());
  expect(await workflow('files_sync')).toMatchObject({ isError: true, data: { status: 'drift' } });
});

it('saves verified binary downloads exclusively and rejects mismatches', async () => {
  const files = [{ local: 'copy.jar', path: args.path }];
  for (const hash of [old, sha256, sha256]) {
    request.mockResolvedValueOnce(fingerprint(hash)).mockResolvedValueOnce(Response.json({ url: signed }))
      .mockResolvedValueOnce(new Response(bytes));
  }
  expect(await workflow('files_pull', { files })).toMatchObject({ isError: true, data: { status: 'mismatch' } });
  expect((await workflow('files_pull', { files })).isError).toBe(false);
  expect(readFileSync(join(config.uploadDir, 'copy.jar'))).toEqual(bytes);
  expect((await workflow('files_pull', { files })).isError).toBe(true);
  expect(request.mock.calls[2][1]?.headers).toEqual({ Accept: 'application/octet-stream' });
});

it('rejects invalid batches and unconfirmed or HTTP mutations', async () => {
  for (const name of ['files_sync', 'deploy', 'files_pull']) {
    expect((await workflow(name, { confirm: false })).isError).toBe(true);
    expect((await workflow(name, { success_pattern: 'Done' }, { transport: 'http' })).isError).toBe(true);
    expect((await workflow(name, { files: [{ local: '../file', path: 'file' }] })).isError).toBe(true);
  }
  expect(request).not.toHaveBeenCalled();
});

it('never uploads or starts after a failed backup', async () => {
  request.mockResolvedValueOnce(fingerprint(old))
    .mockResolvedValueOnce(Response.json({ resources: { state: 'running' } }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ resources: { state: 'offline' } }))
    .mockResolvedValueOnce(Response.json({ backup: { uuid: args.server } }))
    .mockResolvedValueOnce(Response.json({ backup: { uuid: args.server, completed: 'now', is_successful: false } }));
  expect(await workflow('deploy', { success_pattern: 'Done' })).toMatchObject({
    isError: true, data: { phase: 'backup', backup: args.server },
  });
  expect(request.mock.calls[2][1]?.body).toBe('{"action":"stop"}');
  expect(request).toHaveBeenCalledTimes(6);
});

it('restricts SSHFS to configured aliases, empty private directories and confirmed actions', async () => {
  const mount = (action: string, confirm?: boolean, alias = 'fixture') => callWorkflow({
    ...config, mountDir: config.uploadDir, sshHosts: JSON.stringify({ [args.server]: alias }),
  }, catalog, 'files_sshfs', { server: args.server, action, confirm }, new AbortController().signal);
  expect((await mount('mount')).isError).toBe(true);
  expect((await mount('mount', true, '-oBadOption')).isError).toBe(true);
  if (process.platform !== 'linux') return;
  expect(await mount('status')).toMatchObject({ data: { status: 'unmounted' } });
  symlinkSync(config.uploadDir, join(config.uploadDir, args.server));
  expect(await mount('mount', true)).toMatchObject({ isError: true, data: { message: expect.stringContaining('empty') } });
});

it('accepts signed HTTP transfers only on an opted-in private panel origin', async () => {
  const panelUrl = 'http://192.168.10.2:8000';
  const options = { panelUrl, uploadOrigin: panelUrl, allowPrivateHttp: true };
  for (const settings of [
    { ...options, allowPrivateHttp: false },
    { ...options, panelUrl: 'http://192.168.10.2:8001' },
    { ...options, panelUrl: 'http://192.168.10.3:8000' },
    ...['http://172.32.0.1', 'http://10.example.com', 'http://169.254.169.254'].map(origin =>
      ({ ...options, panelUrl: origin, uploadOrigin: origin })),
  ]) {
    request.mockResolvedValueOnce(Response.json({ url: settings.uploadOrigin + '/upload/file?token=test' }));
    expect((await run({}, settings)).isError).toBe(true);
  }
  expect(request).toHaveBeenCalledTimes(6);
  request.mockResolvedValueOnce(Response.json({ url: panelUrl + '/upload/file?token=test' }))
    .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(fingerprint());
  expect((await run({}, options)).isError).toBe(false);
  request.mockResolvedValueOnce(fingerprint())
    .mockResolvedValueOnce(Response.json({ url: panelUrl + '/download/file?token=test' }))
    .mockResolvedValueOnce(new Response(bytes));
  expect((await workflow('files_pull', { files: [{ local: 'download.jar', path: args.path }] }, options)).isError).toBe(false);
});
