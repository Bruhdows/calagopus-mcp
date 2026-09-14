# calagopus-mcp

An MCP server that exposes a [Calagopus](https://calagopus.com) game-server panel to AI
agents (Claude Desktop, Claude Code, Cursor, etc.). It covers server management, file
editing, backups, databases, schedules, subusers, admin operations, and a live console,
all as MCP tools.

Every REST tool is generated straight from the panel's own `{PANEL_URL}/openapi.json` at
startup, nothing is hand-written or guessed. The console is a websocket that the spec
doesn't describe beyond how to obtain its URL, so that part is reverse-engineered; see
the Console section below.

## Setup

### 1. Create an API key

In the panel, go to **Account → API Keys** and create a key. Give it whatever scopes you
want the AI to use: `Server` permissions for the servers it should manage (console,
files, backups, databases, schedules, subusers, network, startup), plus `Admin`
permissions only if you also want it managing users, nodes, locations, nests, eggs, or
roles.

If the key lacks a permission for something you ask the AI to do, the panel returns a
403/401 and the tool result says so plainly. The server never crashes on missing
permissions.

### 2. Install

```bash
npm install
npm run build
```

### 3. Configure

Copy `.env.example` to `.env` (or set the same variables in your MCP client config):

```
PANEL_URL=http://your-panel.example.com:8000
PANEL_API_KEY=your-key-here
```

On startup the server calls `GET /api/client/account` with your key and refuses to start
if it's rejected, so a bad key fails immediately with a clear message instead of failing
tool-by-tool later.

### 4. Claude Desktop / Claude Code config

**stdio** (local, most common):

```json
{
  "mcpServers": {
    "cal": {
      "command": "node",
      "args": ["/absolute/path/to/calagopus-mcp/dist/index.js"],
      "env": {
        "PANEL_URL": "http://your-panel.example.com:8000",
        "PANEL_API_KEY": "your-key-here"
      }
    }
  }
}
```

**Streamable HTTP** (remote): run the server with `MCP_TRANSPORT=http` set (defaults to
port 8765, override with `MCP_HTTP_PORT`), then point your client at it:

```bash
PANEL_URL=http://your-panel.example.com:8000 PANEL_API_KEY=your-key-here MCP_TRANSPORT=http node dist/index.js
```

```json
{
  "mcpServers": {
    "cal": {
      "url": "http://localhost:8765/mcp"
    }
  }
}
```

## Tool list

463 REST tools are generated from the spec (one per operation), plus 3 console tools:
466 total. Names follow `<group>_<action>` and are sorted so related tools sit together
in the tool picker. Counts below are from the panel this was built against; your
panel's exact count may differ slightly by version.

| Group | Count | Covers |
|---|---|---|
| `server_*` | 25 | list/get/delete servers, server groups, node resource views, settings (rename, timezone, auto-kill/auto-start, install lock/cancel), mounts |
| `power_*` | 1 | `power_action`, start/stop/restart/kill (destructive) |
| `console_*` | 6 | `console_send_command`, `console_get_websocket` (raw), `console_connect`, `console_tail`, `console_wait_for`, `console_disconnect` |
| `files_*` | 23 | list, read, write, rename, delete, compress/decompress, search, upload/download URLs, revisions, pull-from-URL, sqlite queries |
| `backups_*` | 16 | list/create/get/delete, download, restore, backup groups |
| `databases_*` | 60 | databases, database instances, rotate password, the SQL row/table/schema explorer |
| `schedules_*` | 17 | schedules and their steps: list/create/update/delete, trigger, abort, duplicate |
| `subusers_*` | 4 | list/add/update permissions/remove |
| `network_*` | 4 | allocations: list/assign/unassign/update (set primary etc.) |
| `startup_*` | 4 | startup command, docker image, startup variables |
| `account_*` | 38 | your own account: API keys, SSH/security keys, sessions, 2FA, OAuth links, command snippets |
| `admin_users_*` | 14 | admin user management |
| `admin_nodes_*` | 45 | nodes, node config, allocations, mounts, backups |
| `admin_locations_*` | 13 | locations |
| `admin_nests_*` | 30 | nests and eggs |
| `admin_servers_*` | 25 | admin-scope server management |
| `admin_database_*` | 34 | database hosts, database agent hosts/templates |
| `admin_egg_*` | 15 | egg configurations, egg repositories |
| `admin_roles_*` | 7 | roles |
| `admin_system_*` | 31 | system settings, backup policies, debug, email templates |
| `admin_*` (rest) | ~50 | activity, announcements, assets, extensions, mounts, oauth providers, stats |

Run `node dist/index.js` once (with valid env vars) and check its stderr, or call
`tools/list` from any MCP client, for the exact live list against your panel.

### Destructive tools

Every `DELETE` operation, plus power actions, backup restores, and the SQL explorer's
row/table delete operations, are annotated `destructiveHint: true` and their input
schema requires `confirm: true`. Calling them without it returns a plain refusal message
instead of making the change. This covers file delete, file overwrite (`files_write`),
server/backup/database/subuser/schedule/allocation delete, backup restore, and power
kill.

### Token efficiency

- `console_tail` defaults to the last 20 lines, and takes an optional `filter` (regex if
  it parses as one, else a case-insensitive substring match) so you can grep a server's
  log for `"error"` or similar without pulling the whole buffer.
- Console output has ANSI color codes stripped before buffering.
- All panel JSON responses are returned compact, no pretty-print indentation.
- Any single tool result over ~20,000 characters is truncated with a note. Use the
  panel's own pagination (`page`/`per_page`), a narrower `directory`/`file` path, or a
  smaller `lines`/`filter` instead of reading everything at once.

## Console

The live console is a websocket, gated by `control.console` (send) and
`control.read-console` (read) permissions, with power actions gated by `control.start`,
`control.restart`, and `control.stop`. Three tools drive it:

- `console_connect` negotiates and opens the websocket for a server, buffering its
  output in-process (up to 1000 lines).
- `console_tail` reads from that buffer (`lines`, `filter`).
- `console_wait_for` blocks until a line matching `pattern` arrives or `timeout_seconds`
  (default 90, max 110 — MCP clients cut calls at about two minutes) passes. Only lines
  newer than the call count, so `power_action restart` followed by
  `console_wait_for(pattern: "Done \\(|Failed to enable")` is a proper boot check.
  `matched: false` means timeout, not success.
- `console_disconnect` closes it.

Commands are sent over plain REST (`console_send_command`, i.e. `POST .../command`), not
over the socket. The output then shows up in the buffer.

The frame format itself was found by connecting to a live panel, since the OpenAPI spec
only describes `GET .../websocket` (returns a one-time `{token, url}`). It's
`{event, args}` frames: `auth` gets `auth success`, `send logs` gets a burst of
`console output`, plus unprompted `status`/`stats` pushes.

## Development

```bash
npm test        # vitest: tool generation, destructive-confirm gating, HTTP client behavior
npm run dev      # run against ts-node/tsx without building
```

`openapi.snapshot.json` is a spec snapshot taken from the panel this was built against.
`loadOpenApiSpec` fetches the live spec from `PANEL_URL` at startup and only falls back
to the snapshot if the panel is unreachable.
