import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../src/server.js';
import type { OpenApiSpec } from '../src/spec.js';
import type { Config } from '../src/config.js';

const spec: OpenApiSpec = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'openapi.snapshot.json'), 'utf8'),
);
const config: Config = { panelUrl: 'http://panel.test', apiKey: 'test-key', transport: 'stdio', httpPort: 0 };

async function connectedClient(apiSpec = spec, settings = config) {
  const { server } = buildServer(settings, apiSpec);
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  await client.connect(clientT);
  return client;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('server tools/list', () => {
  it('only advertises configured local workflows on stdio', async () => {
    for (const transport of ['stdio', 'http'] as const) {
      const client = await connectedClient(spec, {
        ...config, transport, uploadDir: path.resolve('outbox'), uploadOrigin: 'https://node.test',
        pullDir: path.resolve('inbox'), mountDir: path.resolve('mounts'), sshHosts: '{}',
      });
      try {
        const { tools } = await client.listTools();
        for (const name of ['files_upload', 'files_pull', 'files_sync', 'files_diff', 'deploy', 'files_sshfs']) {
          const supported = name !== 'files_sshfs' || process.platform === 'linux';
          expect(tools.some(tool => tool.name === name)).toBe(transport === 'stdio' && supported);
        }
      } finally {
        await client.close();
      }
    }
  });


  it('advertises ~14 tools, not 460+', async () => {
    const client = await connectedClient();
    const { tools } = await client.listTools();
    expect(tools.length).toBeLessThan(20);
    expect(tools.length).toBeGreaterThan(10);
    const names = tools.map((t) => t.name);
    expect(names).toContain('panel_search');
    expect(names).toContain('panel_describe');
    expect(names).toContain('panel_call');
    expect(names).toContain('server_list');
    expect(names).toContain('console_tail');
    expect(names).not.toContain('files_upload');
    expect(names).not.toContain('backups_restore_create');
    expect(names).not.toContain('admin_nodes_list');
  });

  it('keeps the advertised schema payload small (schema size)', async () => {
    const client = await connectedClient();
    const { tools } = await client.listTools();
    const bytes = Buffer.byteLength(JSON.stringify(tools));
    expect(bytes).toBeLessThan(30_000);
  });
});

describe('server callTool routing', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('panel_search finds operations without knowing exact names', async () => {
    const client = await connectedClient();
    const r = await client.callTool({ name: 'panel_search', arguments: { query: 'backup restore' } });
    const text = (r.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('backups_restore_create');
  });

  it('panel_describe returns the schema for a search hit', async () => {
    const client = await connectedClient();
    const r = await client.callTool({ name: 'panel_describe', arguments: { operation: 'backups_list' } });
    const text = (r.content as Array<{ text: string }>)[0].text;
    const detail = JSON.parse(text);
    expect(detail.operation).toBe('backups_list');
    expect(detail.inputSchema).toBeDefined();
    expect(detail.callHint).toContain('panel_call');
  });

  it('panel_call executes a read operation end to end', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [{ id: 's1' }] }));
    const client = await connectedClient();
    const r = await client.callTool({ name: 'panel_call', arguments: { operation: 'server_list', params: { page: 1, per_page: 10, other: false } } });
    expect(r.isError).not.toBe(true);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('http://panel.test/api/client/servers?page=1&per_page=10&other=false');
  });

  it('panel_call refuses destructive ops without confirm and runs with it', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));
    const client = await connectedClient();
    const refused = await client.callTool({
      name: 'panel_call',
      arguments: { operation: 'power_action', params: { server: '123e4567-e89b-12d3-a456-426614174000', action: 'restart' } },
    });
    expect(refused.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const ok = await client.callTool({
      name: 'panel_call',
      arguments: { operation: 'power_action', params: { server: '123e4567-e89b-12d3-a456-426614174000', action: 'restart', confirm: true } },
    });
    expect(ok.isError).not.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns failed panel requests as tool errors', async () => {
    fetchMock.mockRejectedValue(new Error('connection reset'));
    const client = await connectedClient();
    const result = await client.callTool({
      name: 'panel_call',
      arguments: { operation: 'power_action', params: { server: '123e4567-e89b-12d3-a456-426614174000', action: 'restart', confirm: true } },
    });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain('connection reset');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('panel_call suggests names for typos', async () => {
    const client = await connectedClient();
    const r = await client.callTool({ name: 'panel_call', arguments: { operation: 'backups_restor' } });
    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('backups_restore_create');
  });

  it('shortcuts behave with confirmation checks', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [] }));
    const client = await connectedClient();
    const refused = await client.callTool({ name: 'power_action', arguments: { server: '123e4567-e89b-12d3-a456-426614174000', action: 'kill' } });
    expect(refused.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const ok = await client.callTool({ name: 'server_list', arguments: { page: 1, per_page: 10, other: false } });
    expect(ok.isError).not.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing server', 'power_action', { action: 'restart', confirm: true }, 'server'],
    ['invalid UUID', 'power_action', { server: 's1', action: 'restart', confirm: true }, 'uuid'],
    ['unknown action', 'power_action', { server: '123e4567-e89b-12d3-a456-426614174000', action: 'explode', confirm: true }, 'allowed values'],
    ['wrong query type', 'server_list', { page: '1', per_page: 10, other: false }, 'integer'],
  ])('rejects %s for shortcuts and panel_call before fetching', async (_label, operation, params, message) => {
    const client = await connectedClient();
    for (const request of [
      { name: operation, arguments: params },
      { name: 'panel_call', arguments: { operation, params } },
    ]) {
      const result = await client.callTool(request);
      expect(result.isError).toBe(true);
      expect((result.content as Array<{ text: string }>)[0].text).toContain(message);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([null, [], 'invalid'])('rejects a non-object params value: %s', async (params) => {
    const client = await connectedClient();
    const result = await client.callTool({ name: 'panel_call', arguments: { operation: 'server_list', params } });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts top-level confirmation', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));
    const client = await connectedClient();
    const result = await client.callTool({
      name: 'panel_call',
      arguments: {
        operation: 'power_action', confirm: true,
        params: { server: '123e4567-e89b-12d3-a456-426614174000', action: 'restart' },
      },
    });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ action: 'restart' });
  });

  it('surfaces panel 403s with the permission hint', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ errors: ['forbidden'] }, 403));
    const client = await connectedClient();
    const r = await client.callTool({ name: 'server_list', arguments: { page: 1, per_page: 10, other: false } });
    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('403');
    expect(text).toContain('permission');
  });
});


describe('nested operation validation', () => {
  const nestedSpec: OpenApiSpec = {
    openapi: '3.1.0', info: { title: 'Test', version: '1' },
    paths: {
      '/api/client/account/preferences': {
        post: {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object', required: ['enabled', 'tags', 'settings'],
                  properties: {
                    enabled: { type: 'boolean' },
                    tags: { type: 'array', minItems: 1, items: { type: 'string' } },
                    settings: {
                      type: 'object', required: ['port'], additionalProperties: false,
                      properties: { port: { type: 'integer', minimum: 1 } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  afterEach(() => vi.unstubAllGlobals());

  it('checks nested objects, arrays, booleans, and numeric bounds without coercion', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal('fetch', fetchMock);
    const client = await connectedClient(nestedSpec);
    const valid = { enabled: false, tags: ['game'], settings: { port: 25565 } };
    for (const params of [
      { ...valid, enabled: 'false' },
      { ...valid, tags: [] },
      { ...valid, tags: [42] },
      { ...valid, settings: { port: 0 } },
      { ...valid, settings: { port: 25565, typo: true } },
    ]) {
      expect((await client.callTool({ name: 'panel_call', arguments: { operation: 'account_preferences_create', params } })).isError)
        .toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    const result = await client.callTool({ name: 'panel_call', arguments: { operation: 'account_preferences_create', params: valid } });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual(valid);
  });
});
