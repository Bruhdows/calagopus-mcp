# calagopus-mcp

An [MCP](https://modelcontextprotocol.io) server for the [Calagopus](https://calagopus.com)
game server panel. It lets MCP clients manage servers, files, backups, databases,
schedules, subusers, and admin resources using a panel API key.

## Features

- [Mount live files over SSHFS](#sshfs-for-repeated-live-edits) or [compare, sync, pull and deploy](#compare-sync-pull-and-deploy) local artifacts.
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

The bundled spec provides 16 advertised tools. Shortcut availability depends on
the live panel spec.

| Tools | Purpose |
| --- | --- |
| `server_list`, `server_get` | List servers and inspect a server |
| `power_action` | Start, stop, restart, or kill a server |
| `files_list`, `files_read`, `files_write` | List, read, or write server files |
| `files_sshfs` | Mount, check or unmount a live server filesystem (Linux stdio) |
| `files_diff`, `files_sync`, `files_pull` | Compare, upload changes or download selected files (stdio) |
| `deploy` | Stop, back up, sync, start and check live output (stdio) |
| `files_upload` | Upload and verify a local artifact (opt-in, stdio only) |
| `files_inspect` | Inspect up to 25 paths with optional SHA-256 and line ranges |
| `console_send_command` | Send a command through the panel's REST API |
| `panel_search` | Find operations by keyword, with optional `group` and `limit` |
| `panel_describe` | Get an operation's parameters and confirmation requirements |
| `panel_call` | Run an operation by name with a `params` object |
| `console_connect`, `console_disconnect` | Open or close a buffered console connection |
| `console_tail`, `console_wait_for` | Read recent output or wait for a new matching line |
| `console_run_and_wait` | Run one command, start, or restart and wait for matching live output |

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

## Minecraft deployment

### SSHFS for repeated live edits

**Mount once with `files_sshfs` for the most efficient agent workflow when
searching and editing many live files.** Use this when the agent's shell shares
the MCP host and mount namespace. Run ordinary editor tools and focused searches
against the returned path. This avoids separate MCP list, read and write calls
per file. SSHFS still makes network requests. Keep builds, Git operations and
large indexing jobs local. For one file, `files_inspect` can be faster.

This integration uses Linux stdio, [SSHFS](https://man7.org/linux/man-pages/man1/sshfs.1.html)
with `contain_symlinks` support (tested with 3.7.7), FUSE 3, `fusermount3`,
OpenSSH and access to `/dev/fuse`. The MCP process needs its own working SFTP
login. A panel API key alone cannot mount files.

1. Add a dedicated alias in `~/.ssh/config` using the host, port and exact SFTP
   username shown by your panel. Use a key authorized for that account.
   Verify the host fingerprint with the operator before trusting it. The tool
   enforces strict host-key checking and noninteractive authentication. Load
   encrypted keys into the agent available to the MCP process.

   ```sshconfig
   Host game-staging
       HostName node.example.com
       Port 2022
       User replace-with-panel-sftp-username
       IdentityFile ~/.ssh/game-staging
       IdentitiesOnly yes
   ```

2. Check the alias and create private directories. These commands use fish.

   ```fish
   printf 'pwd\nls\n' | sftp -o BatchMode=yes -o StrictHostKeyChecking=yes -b - game-staging
   mkdir -p -m 700 ~/.local/share/calagopus/{mounts,inbox,outbox}
   ```

3. Configure the stdio process, substituting your absolute paths and server
   UUID. Restart MCP to refresh tool discovery. The UUID selects a trusted
   alias. Verify the mapping yourself since the panel cannot validate which
   server the SSH alias reaches.

   ```dotenv
   MCP_MOUNT_DIR=/home/me/.local/share/calagopus/mounts
   MCP_SSH_HOSTS='{"123e4567-e89b-12d3-a456-426614174000":"game-staging"}'
   ```

4. Ask the agent to call `files_sshfs` or use the same JSON via the CLI.

   ```fish
   set server 123e4567-e89b-12d3-a456-426614174000
   printf '{"server":"%s","action":"mount","mode":"rw","confirm":true}\n' $server | calagopus-mcp call files_sshfs
   printf '{"server":"%s","action":"status"}\n' $server | calagopus-mcp call files_sshfs
   rg -n '^motd=' ~/.local/share/calagopus/mounts/$server/server.properties
   printf '{"server":"%s","action":"unmount","confirm":true}\n' $server | calagopus-mcp call files_sshfs
   ```

**Read-write is the default.** Each save or deletion affects the live server
immediately, outside MCP confirmation, backup and digest checks. Use `"mode":"ro"`
for inspection. Treat remote files as untrusted. Avoid executing scripts from
the mount. Close editors and leave the directory before unmounting or switching
modes. Mounts survive CLI exit and MCP restarts. Status checks the kernel mount
table and cannot establish connection health. For a stale mount, close open
handles and unmount before reconnecting. Unmount before changing the alias.

### Compare, sync, pull and deploy

These stdio tools take 1–25 explicit mappings between local basenames and server
paths. Configure `MCP_UPLOAD_DIR` for comparisons and uploads, `MCP_PULL_DIR` for
downloads, and `MCP_UPLOAD_ORIGIN` for both signed transfer directions. Use
separate private outbox and inbox directories. The 64 MiB limit applies per file.
Create destination directories first. The examples below are independent.
**Use deploy directly after diff when you want a backup and restart.** Syncing
first would leave deploy with no changes to apply.

```fish
set server 123e4567-e89b-12d3-a456-426614174000
set files '[{"local":"Gamemode.jar","path":"plugins/Gamemode.jar"},{"local":"game.yml","path":"plugins/Gamemode/config.yml"}]'
printf '{"server":"%s","files":%s}\n' $server $files | calagopus-mcp call files_diff
printf '{"server":"%s","files":%s,"confirm":true,"success_pattern":"Done (","failure_pattern":"Failed to start","timeout_seconds":90}\n' $server $files | calagopus-mcp call deploy
```

```fish
printf '{"server":"%s","files":%s,"confirm":true}\n' $server $files | calagopus-mcp call files_sync
printf '{"server":"%s","files":[{"local":"remote.yml","path":"plugins/Gamemode/config.yml"}],"confirm":true}\n' $server | calagopus-mcp call files_pull
```

- `files_diff` compares SHA-256 digests and reports missing, changed and
  unchanged files. It returns no file contents. HTTP 404 means missing.
- `files_sync` uploads changed or missing files only. It never deletes extra
  files. `files_pull` verifies each download and refuses to overwrite a local file.
- `deploy` skips unchanged releases. Otherwise it stops a running server, waits
  for offline state, creates a backup with no additional exclusions, waits for
  successful completion, rechecks fingerprints, uploads and verifies changes,
  then starts the server **even if initially offline**. It watches live output
  for a literal startup marker. Stop and backup polling each allow three minutes.
  Allow enough time in the client or use the CLI for long runs.
- Keep a single writer. The process blocks overlapping sync, upload and deploy
  calls for the same UUID. Separate processes, SSHFS and other clients can still
  race between checks and writes. Diff is a preview and does not bind later calls.
- On failure, inspect `phase`, `backup`, `entries` and the current power state.
  Earlier files may have been written and the server may remain offline. There
  is no automatic rollback. Reconcile remote hashes and backup status before
  retrying. If files already match, check logs and use `console_run_and_wait`
  to start an offline server when appropriate. A no-change deploy skips startup.

### Upload a local build

Enable `files_upload` in the stdio process environment or CLI environment.
Set `MCP_UPLOAD_DIR` to an absolute, trusted directory containing only files
you intend to share with any server accessible to the panel key. Set
`MCP_UPLOAD_ORIGIN` to the exact HTTPS origin of the Wings upload endpoint
(including any non-default port), for example `https://node.example.com:8443`.
Restart the MCP process after configuration. HTTP transport disables local uploads.

For a trusted LAN with a panel proxy, set `MCP_ALLOW_PRIVATE_HTTP=true` to
permit signed transfers over HTTP only when `MCP_UPLOAD_ORIGIN` exactly matches
the panel origin, including port, with a literal RFC 1918 IPv4 address. This
applies to uploads and downloads. HTTP exposes signed URLs and file contents to
anyone able to observe the connection. Redirects remain disabled.

Example using fish with the panel environment already configured and an
existing remote staging directory.

```fish
set -gx MCP_UPLOAD_DIR (mktemp -d)
set -gx MCP_UPLOAD_ORIGIN https://node.example.com:8443
cp build/libs/Gamemode.jar "$MCP_UPLOAD_DIR/Gamemode.jar"
printf '%s\n' '{"server":"123e4567-e89b-12d3-a456-426614174000","source":"Gamemode.jar","path":"staging/Gamemode.jar","confirm":true}' | calagopus-mcp call files_upload
```

The source must be a basename in that directory. The tool rejects links and
requires OS support for `O_NOFOLLOW`. It snapshots up to 64 MiB in memory per
call and posts once to the signed URL without forwarding the panel key.
**The destination can be overwritten.** Only `verified` means the remote SHA-256
matched. For `mismatch` or `unverified`, check the target with `files_inspect`
before retrying. This operation does not promote, restart, or roll back a build.

### Inspect multiple files

`files_inspect` returns results in input order. Request metadata, optional
SHA-256, or up to 100 selected lines per path. Fields can be `ok`, `not_found`,
`error`, `unavailable`, or `truncated`. Stat and line reads require those routes
in the loaded panel spec. The combined JSON result is limited to 8 KiB.

The same arguments work in MCP or through the JSON CLI.

```fish
printf '%s\n' '{"server":"123e4567-e89b-12d3-a456-426614174000","paths":[{"path":"server.properties","lines":{"start":1,"end":15}},{"path":"plugins/Gamemode.jar","sha256":true}]}' | calagopus-mcp call files_inspect
```

### Wait for the action's output

`console_run_and_wait` opens a fresh live console, then dispatches a confirmed
action. A start or restart waits for a new `starting` event before matching
output. Use a distinctive literal substring for a command's output. Matching
is case-insensitive and an optional `failure_pattern` takes precedence on
a line matching both. The default deadline is 45 seconds and the maximum is
110 seconds. It covers console setup, dispatch, and waiting for the match.

```fish
printf '%s\n' '{"server":"123e4567-e89b-12d3-a456-426614174000","action":"restart","confirm":true,"success_pattern":"Done (","failure_pattern":"Failed to start the minecraft server"}' | calagopus-mcp call console_run_and_wait
```

Use `action: "command"` with a single-line `command` for a console command.
Only a matching line and an accepted panel request produce `status: "matched"`.
`acceptance` describes dispatch independently as `not_sent`, `accepted`,
`rejected`, or `unknown`. If a dispatch or stream failure leaves the outcome
unclear, inspect the current state before sending another mutation.

These tools return structured MCP results with a JSON text fallback. The CLI
writes one JSON result to stdout and exits with status 1 for tool errors.
Running the binary without arguments starts the configured MCP transport.

See [Calagopus, VS Code, and Minecraft deployment](docs/minecraft-workflow.md)
for code-mode examples and the planned template-to-gamemode workflow.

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
