# Calagopus, VS Code, and Minecraft deployment

For daily work, use [SSHFS](../README.md#sshfs-for-repeated-live-edits) for interactive changes and [`files_diff` and `deploy`](../README.md#compare-sync-pull-and-deploy) for local builds. Use `files_pull` for verified local copies and `files_sync` for direct updates without a restart. The longer-term release plan below adds durable plans, staging, promotion and rollback.

Calagopus already provides the operations an agent needs to configure a Minecraft server. The proposed workflow keeps plugin and datapack development in a local Git checkout, deploys releases through MCP, and uses the official VS Code extension to inspect the running server and review its files.

## What works today

| Surface | Current capabilities | Implication for agents |
| --- | --- | --- |
| VS Code extension 1.1.8 | Mounts `calagopus://` with a VS Code filesystem provider. Supports file editing, collaboration, revision history, signed uploads, power actions, and a Minecraft console shown as a pseudoterminal. | Editor integrations can use `vscode.workspace.fs`. Shell tools such as Git, Gradle, Maven, and `rg` need a regular checkout. Commands typed into the Calagopus console go to the game server process. |
| MCP shortcuts | Server lookup, directory listing, text reads and writes, power actions, console commands, and buffered logs. | Suitable for small configuration edits and interactive diagnosis. Full-file writes can clobber concurrent edits, and tool output can be truncated at 20,000 characters. |
| MCP operation catalog | Exposes startup variables and Docker image selection, file fingerprints, signed upload URLs, pulls and extraction, server resource status, backup creation and restore, and admin provisioning. | The building blocks are already available. The agent currently has to coordinate them and establish whether each operation finished successfully. |

The extension has its own panel API key in VS Code SecretStorage. The MCP process uses its own key, so both can target the same server UUID from different clients. The game server account or subuser and its key determine the available permissions. Use a dedicated staging identity with access to the staging server and the required file, startup, backup, power, and console permissions.

An egg supplies the runtime definition, including installer, startup command, image choices, and variables. The gamemode release supplies the Minecraft content, such as plugin JARs, datapacks, configuration, and any seed world. Set the game version, Paper build, Java image, and plugin versions explicitly so a deployment can be reproduced. Changes to the panel, Wings, or host packages belong to infrastructure maintenance with its own credentials and workflow.

[Calagopus extension 1.1.8](https://github.com/calagopus/vscode-extension/tree/1.1.8) · [Extension API client](https://github.com/calagopus/vscode-extension/blob/1.1.8/src/api/client.ts) · [VS Code virtual workspaces](https://code.visualstudio.com/api/extension-guides/virtual-workspaces) · [Calagopus egg documentation](https://calagopus.com/docs/panel/features/admin/egg-library)

## Agent calls and context

The agent should decide what to change and review the plan. A deployment runner should do the panel calls, transfers, retries, waits, and smoke checks. The current generic API flow can spend three tool calls on an unfamiliar operation before it gets a result (`panel_search`, `panel_describe`, `panel_call`). It also requires separate reads, writes, and verification for multiple files. Parallel tool calls can save time, but the model still has to process the individual results.

Use one runner from both the local command line and a small set of typed MCP tools. The common path should take two agent calls when the caller can wait for completion.

| Agent action | What the runner does | What the agent receives |
| --- | --- | --- |
| **Plan** for a server alias and release manifest | Resolve the server UUID, check endpoint availability, and inspect startup settings and managed file fingerprints in parallel. Persist the full diff and bind it to the target and expected prior state. | A plan ID, target, change counts, a short list of meaningful changes, and whether it requires a restart or affects persistent data. An empty plan ends the workflow here. |
| **Apply** the plan and wait | Run the entire deployment through the smoke checks. Verify the plan is still current. Continue long-running work independently of an individual MCP request. | A compact result with final state, backup ID, and boot and gameplay check outcomes. If the request must return early, give back the run ID and let a later status call wait for completion. |

Status and rollback are separate actions for interrupted or failed runs. On failure, return the failed step, the outcome of any reconciliation, and a bounded log excerpt. Keep full diffs and logs in the local run record for targeted inspection. For small edits, the agent can work on local files with normal editor tools and include the changed files in the release. Where a live value is needed, a focused inspection should return selected paths or values in one response. Use batch or parallel panel requests internally where supported. Keep raw artifacts, secret values, and full file trees out of the default tool responses.

### Bulk operations

The configured panel already accepts multiple paths for file stat, copy, rename, and delete. It also exposes filtered file search, line-range reads, and copy to multiple destination servers. File contents, text writes, and fingerprints operate on one path per request. The implemented `files_inspect` tool uses native bulk stat and bounded parallel reads to return metadata, fingerprints, and selected lines. Missing capabilities are reported per field. Bulk mutations belong in the planned deployment runner, which should report partial completion and reconcile before repeating a write.

MCP removed JSON-RPC batching in the 2025-06-18 revision. Put the list of paths or operations in a typed tool argument so it works through ordinary `tools/call`. The installed TypeScript SDK 1.32.2 supports structured tool results and handler cancellation. Use structured results for new bulk and wait tools so a client can filter path and status fields directly. [MCP changelog](https://modelcontextprotocol.io/specification/2025-06-18/changelog) · [MCP tool results](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content)

### Code mode

Client-side code mode can compose ordinary MCP tools from code and return a filtered result to the model. It depends on the client exposing an execution environment. A shell-capable client can use the JSON CLI to compose the same operations. This JavaScript example takes server UUIDs and an expected SHA-256 from the surrounding script. It reports mismatches and failed reads.

```js
import { spawnSync } from 'node:child_process';

for (const server of serverIds) {
  const inspection = spawnSync('calagopus-mcp', ['call', 'files_inspect'], {
    input: JSON.stringify({ server, paths: [{ path: 'plugins/Gamemode.jar', sha256: true }] }),
    encoding: 'utf8',
  });
  if (inspection.status !== 0) {
    console.log(JSON.stringify({ server, error: 'Inspection failed' }));
    continue;
  }
  const digest = JSON.parse(inspection.stdout).entries[0]?.sha256;
  if (digest?.status !== 'ok' || digest.value !== expectedSha256) {
    console.log(JSON.stringify({ server, digest }));
  }
}
```

[Anthropic's MCP code execution design](https://www.anthropic.com/research/code-execution-with-mcp) · [Cloudflare MCP connector](https://developers.cloudflare.com/agents/tools/codemode/mcp/)

Server-side code mode is possible through an isolated runtime, as in Cloudflare's Worker example. The existing service is a local Node process holding a panel key. A server-side executor would need a separate sandbox and a broker exposing only scoped operations. Node's `vm` module does not provide that isolation. [Cloudflare's server-side guide](https://developers.cloudflare.com/agents/model-context-protocol/guides/build-codemode-mcp-server/) · [Node.js VM documentation](https://nodejs.org/api/vm.html)

### Wait for a log or operation

`console_wait_for` lets the agent issue one bounded wait after `console_connect`. Its default timeout is 90 seconds, capped at 110 seconds. It checks lines received after the call and scans the in-process buffer every 500 ms. A local WebSocket fixture reproduced two edge cases. A line delivered between sending an action and calling wait is skipped, and a previous boot's line replayed on reconnect can satisfy a pending wait. Wings returns history requested with `send logs` as ordinary `console output` frames, so an arrival cursor alone cannot distinguish replay from live output. [MCP console implementation](https://github.com/Bruhdows/calagopus-mcp/blob/4952f8a5966b0259c896b5aa8ced5224d02ef79b/src/console.ts#L183) · [Wings log replay implementation](https://github.com/calagopus/wings/blob/8cc78576a14cc835520d45fe3fa0f0e2571eb9d0/application/src/server/websocket/message_handler.rs#L93)

`console_run_and_wait` attaches a fresh live-only listener before dispatching the command or power action and matches incoming frames. It accepts literal success and failure markers and returns a bounded output excerpt. It closes its socket on completion, cancellation, or timeout. If the stream drops before the match, it reports an unverifiable outcome. The deployment runner can reuse this for boot and gameplay checks. It still needs structured events or API reconciliation for backup and file operations, and a separate polling mechanism for plugins that only log to files.

Wings also has a built-in `WaitForConsoleLine` schedule action with substring matching, an optional case-insensitive flag, and a timeout. The connected catalog advertises schedule import, trigger, and status. This is worth reusing for a preconfigured recurring workflow. The inspected action subscribes when its step starts, so it still needs staging verification for a fast signal emitted by an earlier command or power step. [Wings schedule implementation](https://github.com/calagopus/wings/blob/8cc78576a14cc835520d45fe3fa0f0e2571eb9d0/application/src/server/schedule/actions.rs#L583)

## Deployment workflow

Start with one existing Paper staging server provisioned from a known egg. Use a local Git repository to build an original gamemode and produce a versioned release. The deployment manifest should identify the runtime and managed server paths, the SHA-256 of each artifact, any world to seed on first install, and the smoke checks. Keep existing worlds, player data, and live secrets outside the managed paths by default. A world replacement or migration needs its own explicit step.

1. **Plan.** Resolve the target UUID, read its startup configuration and managed file fingerprints, and produce a plan showing the paths and settings that would change, the restart, and the scope of the backup. Stop if available capabilities or permissions cannot support the plan.
2. **Stage.** Pull a pinned CI artifact to a deployment-specific directory or stream a local build over the signed Wings upload protocol. Verify SHA-256 before promotion. Extract archives into staging after validating expected paths. Never pass artifact bytes, signed URLs, or panel credentials through model-visible deployment results.
3. **Back up and apply.** Stop the server and wait for the stopped state before changing active files. Wait for a completed, successful backup covering the affected data. Record the previous startup settings and prior managed paths, recheck for drift, then promote only the planned files and apply the approved startup changes. Serialize deployments for the same target and record completed steps so a retry can reconcile an ambiguous result from the panel.
4. **Verify.** Open the event stream before starting the server and associate the result with this boot. Require Minecraft readiness, the expected plugin or datapack to load, and a gamemode-specific smoke check. A Paper process reaching `Done (` establishes startup. A test player joining, entering a round, and seeing it resolve checks the gamemode itself. A failed check should report its evidence and the rollback scope.
5. **Roll back when requested.** Restore the prior managed files and startup settings, or perform the explicit backup restore if its scope is appropriate. Wait for completion, then rerun the previous release's smoke checks. Account for database backup or restore separately when a gamemode migration touches an external database.

Repeat the same process for server JAR, plugin, Java image, or configuration updates. A second plan for the same release should be empty when the target matches. Git diffs explain the intended changes, while the deployment record ties them to the server, release, backup ID, and check results.

## Deployment runner follow-up

- **File inspection and transfer.** Use [`files_upload`](../README.md#upload-a-local-build) for single local artifacts. It combines `files_get_upload_url`, a [Wings multipart POST](https://github.com/calagopus/wings/blob/8cc78576a14cc835520d45fe3fa0f0e2571eb9d0/application/src/routes/upload/file.rs), and a remote fingerprint in one agent call. Keep source and builds local. For repeated live searches and edits, [mount once with `files_sshfs`](../README.md#sshfs-for-repeated-live-edits). It defaults to read-write and supports read-only inspection. Keep deployment writes explicit so the runner can verify results. Large resumable transfers remain future work. The panel's inspected text write route exposes no conditional-write argument. A pre-write fingerprint check detects some drift and leaves a check-to-write race with an editor or plugin. Use an isolated target and a single writer during apply. Stronger concurrent-write guarantees would require panel-side support.
- **Operation and boot status.** Preserve the difference between a synchronous success and an HTTP 202 carrying a file operation ID. The extension listens for Wings `operation progress`, `operation completed`, and `operation error` events and tracks backup events as well. MCP currently buffers console lines and power status. Subscribe before dispatch and correlate by operation ID. After lost contact, verify the resulting file or backup state before retrying a mutation. The current `console_wait_for` starts at the current buffer cursor, so a call issued after a fast boot can miss readiness and a reconnect can replay old lines.
- **Deployment entry point.** The current `deploy` tool handles file changes and a live startup marker. For a future release planner, add gameplay smoke checks. Bind each plan to a panel, target UUID, manifest digest, and expected prior state. Keep the durable deployment record outside the server directory being updated. Use panel permissions for enforcement. A generic tool's `confirm: true` is an argument the caller supplies.
- **Provisioning and VS Code integration.** Keep first-server creation separate because `admin_servers_deploy_create` requires the admin `servers.create` permission in the inspected panel. Add it after the existing-target flow works. The official extension already opens the target by UUID and offers file history, collaboration, and console access. A later command could open the deployment plan or status from VS Code using that same target identity.

## Verification and open items

Reviewed the installed extension version against its upstream 1.1.8 source tag, the MCP source, and the local panel checkout at `2492d7b81`. The connected MCP catalog advertised file stat and fingerprint, signed upload URL, pull, cross-server copy, backup restore, startup variables and image, server resources, and admin deploy. The configured panel's OpenAPI spec and the bundled snapshot both report `1.0.0`, but the configured panel adds file stat, line reads, multi-target copy, and other routes. The file operation endpoint advertises cancellation only. Discover capabilities from the target contract and verify permissions separately. The repo's 74 tests and TypeScript build passed.

The end-to-end acceptance run needs a disposable server UUID, a Paper egg and release, and a smoke check for the chosen gamemode. It should demonstrate first deployment, empty repeat plan, rejection of unexpected drift, recovery from a dropped operation event, and rollback after a deliberately failed startup or smoke check. Add fixture cases for a line emitted during action dispatch, old history replay, cancellation, and ambiguous disconnect. Measure agent calls and the size of tool output on the same release using the raw API tools and the runner. The runner's target is a plan and an apply call, one additional wait when apply outlives the request, and concise default output even as the file count grows. This investigation used catalog reads and local checks only. No Minecraft server was deployed, changed, or restarted.
