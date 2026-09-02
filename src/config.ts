import 'dotenv/config';

export interface Config {
  panelUrl: string;
  apiKey: string;
  transport: 'stdio' | 'http';
  httpPort: number;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) {
    console.error(`[calagopus-mcp] Missing required environment variable: ${name}`);
    console.error(`[calagopus-mcp] Set it in your MCP client config env block, or in a .env file.`);
    process.exit(1);
  }
  return v.trim();
}

export function loadConfig(): Config {
  const panelUrl = required('PANEL_URL').replace(/\/+$/, '');
  const apiKey = required('PANEL_API_KEY');
  const transport = (process.env.MCP_TRANSPORT === 'http' ? 'http' : 'stdio') as 'stdio' | 'http';
  const httpPort = Number(process.env.MCP_HTTP_PORT || 8765);
  return { panelUrl, apiKey, transport, httpPort };
}
