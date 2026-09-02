# calagopus-mcp

An MCP server that exposes a [Calagopus](https://calagopus.com) game-server panel to AI
agents (Claude Desktop, Claude Code, Cursor, etc.) — server management, file editing,
backups, databases, schedules, subusers, admin operations, and a live console, all as MCP
tools.

Every REST tool is generated straight from the panel's own `{PANEL_URL}/openapi.json` at
startup — nothing is hand-written or guessed. Only the console (a websocket, which the
spec doesn't describe beyond how to obtain its URL) is reverse-engineered; see
[Known limitations](#known-limitations).

## Setup

### 1. Create an API key

In the panel, go to **Account → API Keys** and create a key. Give it whatever scopes you
want the AI to be able to use — `Server` permissions for the servers it should manage
(console, files, backups, databases, schedules, subusers, network, startup), plus `Admin`
permissions only if you also want it managing users/nodes/locations/nests/eggs/roles.

If the key lacks a permission for something you ask the AI to do, the panel returns a
403/401 and the tool result says so plainly — the server never crashes on missing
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
    "calagopus": {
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
    "calagopus": {
      "url": "http://localhost:8765/mcp"
    }
  }
}
```

## Tool list

463 REST tools are generated from the spec (one per operation), plus 3 console tools —
466 total. Names follow `<group>_<action>` and are sorted so related tools sit together
in the tool picker. Counts below are from the panel this was built against; your
panel's exact count may differ slightly by version.

| Group | Count | Covers |
|---|---|---|
| `server_*` | 25 | list/get/delete servers, server groups, node resource views |
| `power_*` | 1 | `power_action` — start/stop/restart/kill (destructive) |
| `console_*` | 2 (+3 stateful) | `console_send_command`, `console_get_websocket` (raw), plus `console_connect`/`console_tail`/`console_disconnect` |
| `files_*` | 23 | list, read, write, rename, delete, compress/decompress, search, upload/download URLs, revisions, pull-from-URL, sqlite queries |
| `backups_*` | 16 | list/create/get/delete, download, restore, backup groups |
| `databases_*` | 60 | databases, database instances, rotate password, the SQL row/table/schema explorer |
| `schedules_*` | 17 | schedules and their steps: list/create/update/delete, trigger, abort, duplicate |
| `subusers_*` | 4 | list/add/update permissions/remove |
| `network_*` | 4 | allocations: list/assign/unassign/update (set primary etc.) |
| `startup_*` | 4 | startup command, docker image, startup variables |
| `server_settings_*` | included in `server_*` | rename, timezone, auto-kill/auto-start, install lock/cancel |
| `server_mounts_*` | included in `server_*` | attach/detach mounts |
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

Every `DELETE` operation, plus power actions, backup restores, and the SQL
explorer's row/table delete operations, are annotated `destructiveHint: true` and their
input schema requires `confirm: true` — calling them without it returns a plain refusal
message instead of making the change. This covers file delete, file overwrite
(`files_write`), server/backup/database/subuser/schedule/allocation delete, backup
restore, and power kill, per the brief.

### Token efficiency

- `console_tail` defaults to the last 20 lines, and takes an optional `filter` (regex if
  it parses as one, else a case-insensitive substring match) so you can grep a server's
  log for `"error"` or similar without pulling the whole buffer.
- Console output has ANSI color codes stripped before buffering.
- All panel JSON responses are returned compact (no pretty-print indentation).
- Any single tool result over ~20,000 characters is truncated with a note — use the
  panel's own pagination (`page`/`per_page`), a narrower `directory`/`file` path, or a
  smaller `lines`/`filter` instead of reading everything at once.

## Console

The live console is a websocket, gated by `control.console` (send) and
`control.read-console` (read) permissions, with power actions gated by `control.start`
/ `control.restart` / `control.stop`. Three tools drive it:

- `console_connect` — negotiates and opens the websocket for a server, buffering its
  output in-process (up to 1000 lines).
- `console_tail` — reads from that buffer (`lines`, `filter`).
- `console_disconnect` — closes it.

Commands are sent over plain REST (`console_send_command`, i.e.
`POST .../command`), not over the socket — the output then shows up in the buffer.

## Known limitations

- **Console websocket protocol is reverse-engineered, not spec-derived.** The OpenAPI
  spec only describes `GET .../websocket` (returns a one-time `{token, url}`); the
  actual frame format was found by connecting to a live panel. It's `{event, args}`
  frames — `auth` → `auth success`, `send logs` → a burst of `console output`, plus
  unprompted `status`/`stats` pushes — matching Pterodactyl Wings' console protocol
  shape, unsurprising since Calagopus reimplements that ecosystem. This is **not**
  guaranteed stable across Calagopus versions.
- **File upload/download are two-step and only half-specified.** `files_get_upload_url`
  / `files_get_download_url` return a one-time signed URL from the spec, but the
  request/response shape of that URL itself isn't in the OpenAPI spec (no multipart
  endpoints appear anywhere in it). Fetching that URL directly (GET for download; the
  panel's upload flow, likely a `multipart/form-data` POST) is left to the caller for
  now rather than guessed at in this server.
- **A handful of tool names are still long** for the most deeply nested admin resources
  (e.g. `databases_instances_databases_explorer_tables_columns_create`, 60 chars) —
  parent-id words are dropped from names by default and only re-added where two paths
  would otherwise collide, which keeps most names short, but a few 3+ level resources
  (database explorer, egg repositories) don't have a shorter unambiguous name available.
- **Admin tools degrade to a clear 401/403 message**, not a crash, when the configured
  key lacks admin scope — but there's no separate "does this key have admin" pre-check;
  you find out per-call.

## Development

```bash
npm test        # vitest — tool generation, destructive-confirm gating, HTTP client behavior
npm run dev      # run against ts-node/tsx without building
```

`openapi.snapshot.json` is a spec snapshot taken from the panel this was built against;
`loadOpenApiSpec` fetches the live spec from `PANEL_URL` at startup and only falls back
to the snapshot if the panel is unreachable.
