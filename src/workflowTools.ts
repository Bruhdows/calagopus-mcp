import { manageMount, mountEnabled, sshfsTool, type MountArgs } from './sshfs.js';
import { transfer, transferEnabled, transferTools, type TransferArgs, type TransferName } from './transfers.js';
import { uploadFile, uploadTool, type UploadArgs } from './filesUpload.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { Config } from './config.js';
import { consoleActionSchema, runConsoleAction, type ConsoleActionArgs } from './consoleAction.js';
import { filesInspectSchema, inspectFiles, type FilesInspectArgs } from './filesInspect.js';
import type { ToolDef } from './toolgen.js';

export const workflowTools = [
  sshfsTool,
  ...transferTools,
  uploadTool,
  {
    name: 'files_inspect',
    description: 'Inspect up to 25 server paths in one call. Returns metadata and optional SHA-256 and line ranges per path.',
    inputSchema: filesInspectSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'console_run_and_wait',
    description: 'With confirm:true, start or restart a server or send one console command, then wait for specific live output. The watcher is ready before the action.',
    inputSchema: consoleActionSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
] as const;

export function workflowEnabled(config: Config, name: string) {
  if (name === sshfsTool.name) return mountEnabled(config);
  if (name === uploadTool.name || transferTools.some(tool => tool.name === name)) return transferEnabled(config, name);
  return true;
}

const writing = new Set<string>();
const validator = new AjvJsonSchemaValidator();
const validators = new Map<string, ReturnType<AjvJsonSchemaValidator['getValidator']>>(
  workflowTools.map((tool) => [tool.name, validator.getValidator(tool.inputSchema)]),
);

export function workflowError(message: string) {
  return { data: { status: 'error', message }, isError: true };
}

export async function callWorkflow(
  config: Config,
  catalog: ReadonlyMap<string, ToolDef>,
  name: string,
  args: unknown,
  signal: AbortSignal,
): Promise<{ data: Record<string, unknown>; isError: boolean }> {
  const validate = validators.get(name);
  if (!validate) return workflowError(`Unknown workflow tool '${name}'.`);
  const validation = validate(args);
  if (!validation.valid) return workflowError(`Invalid arguments for '${name}': ${validation.errorMessage}`);
  const write = ['deploy', 'files_sync', 'files_upload'].includes(name);
  const target = (args as { server: string }).server.toLowerCase();
  if (write && writing.has(target)) return workflowError('A transfer is already writing to this server.');
  if (write) writing.add(target);
  try {
    if (name === sshfsTool.name) {
      return { data: await manageMount(config, args as MountArgs, signal), isError: false };
    }
    if (transferTools.some(tool => tool.name === name)) {
      const data = await transfer(config, catalog, name as TransferName, args as TransferArgs, signal);
      return { data, isError: !['unchanged', 'complete'].includes(data.status) };
    }
    if (name === uploadTool.name) {
      const data = await uploadFile(config, catalog, args as UploadArgs, signal);
      return { data, isError: data.status !== 'verified' };
    }
    if (name === 'files_inspect') {
      return { data: await inspectFiles(config, catalog, args as FilesInspectArgs, signal), isError: false };
    }
    const data = await runConsoleAction(config, catalog, args as ConsoleActionArgs, signal);
    return { data, isError: data.status !== 'matched' };
  } catch (error) {
    return workflowError(signal.aborted ? 'Request cancelled.' : (error as Error).message);
  } finally {
    if (write) writing.delete(target);
  }
}
