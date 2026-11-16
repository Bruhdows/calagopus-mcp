#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { loadOpenApiSpec } from './spec.js';
import { buildServer } from './server.js';
import { serveHttp } from './httpTransport.js';

async function validateApiKey(config: ReturnType<typeof loadConfig>): Promise<void> {
  const res = await fetch(`${config.panelUrl}/api/client/account`, {
    headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  }).catch((err) => {
    throw new Error(`Could not reach panel at ${config.panelUrl}: ${err.message}`);
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(
      `PANEL_API_KEY rejected by ${config.panelUrl}/api/client/account (HTTP ${res.status}): ${body}\n` +
        `Create a key in the panel under Account -> API Keys and set PANEL_API_KEY.`,
    );
  }
  const data = (await res.json()) as { user?: { username?: string; admin?: boolean } };
  console.error(`[calagopus-mcp] Authenticated as '${data.user?.username}' (admin: ${!!data.user?.admin})`);
}

async function main() {
  const config = loadConfig();
  await validateApiKey(config);

  const spec = await loadOpenApiSpec(config.panelUrl);
  const { server, toolCount } = buildServer(config, spec);
  console.error(`[calagopus-mcp] Generated ${toolCount} tools from ${spec.info?.title ?? 'panel'} v${spec.info?.version ?? '?'}`);

  if (config.transport === 'http') {
    await serveHttp(() => buildServer(config, spec).server, config.httpPort);
  } else {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('[calagopus-mcp] Listening on stdio');
  }
}

main().catch((err) => {
  console.error(`[calagopus-mcp] Fatal: ${err.message}`);
  process.exit(1);
});
