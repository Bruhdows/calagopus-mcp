import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';

export async function serveHttp(createServer: () => Server, port: number): Promise<HttpServer> {
  const app = createMcpExpressApp({ host: '127.0.0.1' });
  const transports = new Map<string, StreamableHTTPServerTransport>();

  app.all('/mcp', async (req, res) => {
    let created: StreamableHTTPServerTransport | undefined;
    try {
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId !== undefined && typeof sessionId !== 'string') {
        res.status(400).json({ error: 'Invalid MCP session ID' });
        return;
      }
      let transport = sessionId ? transports.get(sessionId) : undefined;
      if (!transport) {
        if (sessionId) {
          res.status(404).json({ error: 'Unknown MCP session' });
          return;
        }
        if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
          res.status(400).json({ error: 'Initialize an MCP session first' });
          return;
        }
        const newTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (id) => { transports.set(id, newTransport); },
        });
        newTransport.onclose = () => {
          if (newTransport.sessionId) transports.delete(newTransport.sessionId);
        };
        created = transport = newTransport;
        // The SDK Server owns its transport and cannot be shared across sessions.
        await createServer().connect(transport);
      }
      await transport.handleRequest(req, res, req.body);
      if (created && !created.sessionId) await created.close();
    } catch (err) {
      await created?.close();
      console.error('[calagopus-mcp] HTTP request failed:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    }
  });

  return new Promise((resolve, reject) => {
    const listener = app.listen(port, '127.0.0.1', () => {
      listener.removeListener('error', reject);
      const address = listener.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      console.error(`[calagopus-mcp] Listening on http://127.0.0.1:${actualPort}/mcp`);
      resolve(listener);
    });
    listener.once('error', reject);
    listener.on('close', () => {
      for (const transport of transports.values()) void transport.close();
      transports.clear();
    });
  });
}
