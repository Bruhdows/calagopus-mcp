#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { loadOpenApiSpec } from './spec.js';
import { buildServer } from './server.js';
import { serveHttp } from './httpTransport.js';
import { generateTools } from './toolgen.js';
import { callWorkflow, workflowError, workflowTools } from './workflowTools.js';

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

async function callFromStdin(argv: string[]) {
  let result;
  const controller = new AbortController();
  const abort = () => controller.abort();
  try {
    const [verb, name] = argv;
    if (verb !== 'call' || argv.length !== 2 || !workflowTools.some((tool) => tool.name === name)) {
      throw new Error(`Usage: calagopus-mcp call <${workflowTools.map(tool => tool.name).join('|')}> with JSON arguments on stdin.`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 65_536) throw new Error('JSON arguments exceed 64 KiB.');
      chunks.push(chunk);
    }
    let args: unknown;
    try {
      args = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('Expected one JSON object on stdin.');
    }
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    const config = loadConfig();
    const catalog = name === 'files_sshfs' ? new Map() : new Map(
      generateTools(await loadOpenApiSpec(config.panelUrl, controller.signal)).map(tool => [tool.name, tool]),
    );
    result = await callWorkflow(config, catalog, name, args, controller.signal);
  } catch (error) {
    result = workflowError(controller.signal.aborted ? 'Request cancelled.' : (error as Error).message);
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
  process.stdout.write(`${JSON.stringify(result.data)}\n`);
  if (result.isError) process.exitCode = 1;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length) {
    await callFromStdin(argv);
    return;
  }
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
