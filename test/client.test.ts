import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { callPanel, extractErrorMessage } from '../src/client.js';
import type { ToolDef } from '../src/toolgen.js';
import type { Config } from '../src/config.js';

const config: Config = { panelUrl: 'http://panel.test', apiKey: 'test-key', transport: 'stdio', httpPort: 0 };

function makeTool(overrides: Partial<ToolDef>): ToolDef {
  return {
    name: 't',
    method: 'get',
    pathTemplate: '/api/client/servers/{server}',
    description: '',
    destructive: false,
    readOnly: true,
    params: [{ name: 'server', in: 'path', required: true }],
    bodyMode: 'none',
    bodyRequired: false,
    bodyIsFlatObject: false,
    inputSchema: { type: 'object', properties: {} },
    ...overrides,
  };
}

describe('callPanel', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('substitutes path params and sends the Bearer token', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const tool = makeTool({});
    await callPanel(config, tool, { server: 'abc-123' });
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('http://panel.test/api/client/servers/abc-123');
    expect((opts.headers as Record<string, string>).Authorization).toBe('Bearer test-key');
  });

  it('appends query params, repeating array values', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const tool = makeTool({
      pathTemplate: '/api/client/servers/{server}/files/download',
      params: [
        { name: 'server', in: 'path', required: true },
        { name: 'files', in: 'query', required: true },
      ],
    });
    await callPanel(config, tool, { server: 's1', files: ['a.txt', 'b.txt'] });
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('http://panel.test/api/client/servers/s1/files/download?files=a.txt&files=b.txt');
  });

  it('flattens JSON body fields excluding path params and confirm', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const tool = makeTool({
      method: 'post',
      pathTemplate: '/api/client/servers/{server}/power',
      bodyMode: 'json',
      bodyIsFlatObject: true,
      destructive: true,
    });
    await callPanel(config, tool, { server: 's1', action: 'kill', confirm: true });
    const [, opts] = fetchMock.mock.calls[0];
    expect(JSON.parse(opts.body as string)).toEqual({ action: 'kill' });
  });

  it('sends text/plain bodies raw', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const tool = makeTool({ method: 'post', bodyMode: 'text' });
    await callPanel(config, tool, { server: 's1', content: 'hello world' });
    const [, opts] = fetchMock.mock.calls[0];
    expect(opts.body).toBe('hello world');
    expect((opts.headers as Record<string, string>)['Content-Type']).toBe('text/plain');
  });

  it('retries on 429 with backoff then succeeds', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 429, headers: {} }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const tool = makeTool({});
    const result = await callPanel(config, tool, { server: 's1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(true);
  });

  it('surfaces non-ok responses without throwing', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ errors: ['not found'] }), { status: 404, headers: { 'content-type': 'application/json' } }),
    );
    const tool = makeTool({});
    const result = await callPanel(config, tool, { server: 's1' });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(extractErrorMessage(result.body)).toBe('not found');
  });
});

describe('extractErrorMessage', () => {
  it('joins ApiError.errors', () => {
    expect(extractErrorMessage({ errors: ['a', 'b'] })).toBe('a; b');
  });
  it('falls back to stringifying unknown shapes', () => {
    expect(extractErrorMessage({ weird: true })).toBe('{"weird":true}');
  });
});

describe('write failures', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does not retry a write after a gateway error', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('bad gateway', { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await callPanel(config, makeTool({ method: 'post', readOnly: false }), { server: 's1' });
    expect(result.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a write after a network failure', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('connection reset'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(callPanel(config, makeTool({ method: 'post', readOnly: false }), { server: 's1' }))
      .rejects.toThrow('failed after 1 attempt');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
