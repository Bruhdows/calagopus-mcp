# calagopus-mcp

An [MCP](https://modelcontextprotocol.io) server for the [Calagopus](https://calagopus.com)
game server panel. It lets MCP clients manage servers, files, backups, databases,
schedules, subusers, and admin resources using a panel API key.

## Features

- Generates API operations from the panel's OpenAPI spec at startup, with a bundled
  snapshot as a fallback if fetching the spec fails.
- Advertises common operations as shortcuts, with search, describe, and call tools
  for the rest of the API.
- Buffers live console output, filters logs, and waits for matching lines.
- Supports stdio and local Streamable HTTP connections.
- Requires explicit confirmation for operations flagged as destructive.

## Quick start

Requires Node.js 20.19+, 22.12+, or 24+ and npm. Use a supported LTS release.

```bash
git clone https://github.com/Bruhdows/calagopus-mcp.git
cd calagopus-mcp
npm ci
npm run build
cp .env.example .env
```

Set these values in `.env`:

```dotenv
PANEL_URL=https://panel.example.com
PANEL_API_KEY=your-api-key
```

Create a personal API key in the panel under Account > API Keys. Give it only the
permissions needed for your servers. Admin operations need corresponding admin
permissions. At startup, the server checks the key with `GET /api/client/account`.

Run `npm start` for stdio mode, or configure an MCP client to launch it:

```json
{
  "mcpServers": {
    "calagopus": {
      "command": "node",
      "args": ["/absolute/path/to/calagopus-mcp/dist/index.js"],
      "env": {
        "PANEL_URL": "https://panel.example.com",
        "PANEL_API_KEY": "your-api-key"
      }
    }
  }
}
```

Environment variables in the client configuration work regardless of its working
directory. `.env` loads from the process's current working directory.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PANEL_URL` | Required | Panel base URL, without a trailing slash |
| `PANEL_API_KEY` | Required | Personal panel API key |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` |
| `MCP_HTTP_PORT` | `8765` | HTTP port, from 1 to 65535 |

For HTTP mode, run:

```bash
MCP_TRANSPORT=http npm start
```

Connect a Streamable HTTP client to `http://127.0.0.1:8765/mcp`. HTTP binds to
loopback and validates the Host header. It has no client authentication, so local
clients share access to the configured API key and console buffers. Remote hosting
requires authentication and access control outside this server.

## Tools

The bundled spec provides 14 advertised tools. Shortcut availability depends on
the live panel spec.

| Tools | Purpose |
| --- | --- |
| `server_list`, `server_get` | List servers and inspect a server |
| `power_action` | Start, stop, restart, or kill a server |
| `files_list`, `files_read`, `files_write` | List, read, or write server files |
| `console_send_command` | Send a command through the panel's REST API |
| `panel_search` | Find operations by keyword, with optional `group` and `limit` |
| `panel_describe` | Get an operation's parameters and confirmation requirements |
| `panel_call` | Run an operation by name with a `params` object |
| `console_connect`, `console_disconnect` | Open or close a buffered console connection |
| `console_tail`, `console_wait_for` | Read recent output or wait for a new matching line |

For operations without a shortcut, use `panel_search`, then `panel_describe`, then
`panel_call`. For example:

```json
{
  "operation": "backups_list",
  "params": {
    "server": "<server-id>",
    "page": 1,
    "per_page": 10,
    "ungrouped": false
  }
}
```

Arguments are validated against the generated schema before contacting the panel.
Use `panel_describe` for the required fields, including pagination and filter flags.
The server rejects invalid UUIDs, enum values, and argument types without coercion.
Fields whose definitions are missing from the panel spec remain unconstrained.

DELETE operations and selected mutations, including power actions, file writes,
backup restores, and database password rotation, require `confirm: true`.
Shortcuts take it as a top-level argument. `panel_call` accepts it inside `params`
or at the top level. This flag does not replace the panel's permission checks;
other write operations can also change data.

Console connections keep up to 1,000 lines with ANSI color codes removed.
`console_tail` defaults to 20 lines, with a maximum of 500. Its optional `filter`
and `console_wait_for`'s `pattern` use a case-insensitive regex, falling back to a
substring if the regex is invalid.

`console_wait_for` only checks lines received after the call. Connect before
waiting. It defaults to a 90-second timeout, capped at 110 seconds, and returns
`matched: false` if no match arrives. The console websocket protocol is not
specified by OpenAPI and may vary between panel versions.

Unexpected disconnects and token expiry trigger a new token negotiation, with up
to five consecutive retries at 1, 2, 4, 8, and 16 seconds. Successful authentication
resets the retry count. Buffered output survives reconnection, but the panel may
replay recent logs. After retries stop, call `console_connect` to try again.
`console_disconnect` cancels pending retries. Connections and their buffers expire
after 15 minutes without a connect, tail, or wait call. Incoming logs do not extend
that deadline; an active wait keeps the connection alive.

Tool results are truncated after 20,000 characters. Use panel pagination, narrower
file paths, or console filters for large responses. Failed reads are retried up
to three times; writes are not retried because the panel may already have applied
them.

## Development

```bash
npm test          # Unit tests and MCP routing tests
npm run build     # Type-check and compile to dist/
npm run dev       # Run TypeScript directly with tsx
npm pack --dry-run # Check the npm package contents
```

Source lives in `src/`, tests in `test/`. `toolgen.ts` generates operation names
and schemas, `catalog.ts` handles discovery, `client.ts` calls the panel, and
`console.ts` handles websocket output. `server.ts` registers and routes MCP tools.

Tests use the bundled `openapi.snapshot.json`, mocked panel requests, and local
transports. They do not require panel credentials. To update the snapshot, fetch
`/openapi.json` from a compatible panel and remove deployment-specific addresses
or credentials before committing it. Avoid committing `.env` or real API keys.

For contributions, keep changes focused and run the tests and build before
opening a pull request. Include reproduction steps for bug reports and describe
any panel-version requirements.

## License

[MIT](LICENSE), copyright Olivier Piasecki.
