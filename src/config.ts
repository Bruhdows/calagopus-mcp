import 'dotenv/config';

export interface Config {
  panelUrl: string;
  apiKey: string;
  transport: 'stdio' | 'http';
  httpPort: number;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) {
    console.error(`[calagopus-mcp] Missing required environment variable: ${name}`);
    console.error(`[calagopus-mcp] Set it in your MCP client config env block, or in a .env file.`);
    process.exit(1);
  }
  return value.trim();
}

export function loadConfig(): Config {
  const panelUrl = required('PANEL_URL').replace(/\/+$/, '');
  const apiKey = required('PANEL_API_KEY');
  const transport = process.env.MCP_TRANSPORT || 'stdio';
  if (transport !== 'stdio' && transport !== 'http') {
    throw new Error('MCP_TRANSPORT must be stdio or http');
  }
  const url = new URL(panelUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('PANEL_URL must be an HTTP(S) URL without credentials, query, or fragment');
  }
  const httpPort = Number(process.env.MCP_HTTP_PORT || 8765);
  if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) {
    throw new Error('MCP_HTTP_PORT must be an integer between 1 and 65535');
  }
  return { panelUrl, apiKey, transport, httpPort };
}
