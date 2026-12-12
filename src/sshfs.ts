import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { Config } from './config.js';

const execute = promisify(execFile);
const pending = new Set<string>();

export const sshfsTool = {
  name: 'files_sshfs',
  description: 'Most efficient workflow for repeated live edits on this host. Mount a configured server via SSHFS, use local shell/editor tools at the returned path, then unmount. Defaults to read-write. Writes affect the live server immediately.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['server', 'action'],
    properties: {
      server: { type: 'string', format: 'uuid' },
      action: { type: 'string', enum: ['mount', 'status', 'unmount'] },
      mode: { type: 'string', enum: ['rw', 'ro'] },
      confirm: { type: 'boolean', const: true },
    },
    if: { properties: { action: { const: 'status' } } },
    else: { required: ['confirm'] },
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
};

export interface MountArgs {
  server: string;
  action: 'mount' | 'status' | 'unmount';
  mode?: 'rw' | 'ro';
}

export function mountEnabled(config: Config) {
  return process.platform === 'linux' && config.transport === 'stdio' &&
    !!config.mountDir && isAbsolute(config.mountDir) && !!config.sshHosts;
}

// Consult the kernel even across CLI invocations. Never unmount unrelated filesystems.
export async function mountState(path: string, label: string) {
  const lines = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n');
  const matches = lines.filter(line =>
    line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))) === path);
  if (!matches.length) return 'unmounted';
  if (matches.length !== 1 || !matches[0].includes(' - fuse.sshfs ' + label + ' ')) return 'conflict';
  return matches[0].split(' ')[5].split(',').includes('ro') ? 'ro' : 'rw';
}

export async function manageMount(config: Config, args: MountArgs, signal: AbortSignal) {
  if (!mountEnabled(config)) throw new Error('SSHFS requires Linux stdio, MCP_MOUNT_DIR and MCP_SSH_HOSTS.');
  const server = args.server.toLowerCase();
  let host: unknown;
  try { host = JSON.parse(config.sshHosts!)[server]; } catch { /* invalid mapping */ }
  if (typeof host !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(host)) {
    throw new Error('No valid SSH alias configured for this server in MCP_SSH_HOSTS.');
  }
  if (pending.has(server)) throw new Error('Mount operation already running.');
  pending.add(server);
  try {
    const root = await realpath(config.mountDir!);
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
      throw new Error('Use an owner-only mount root.');
    }
    const path = join(root, server);
    const label = 'calagopus-' + server + '-' + host;
    const mode = args.mode ?? 'rw';
    const current = await mountState(path, label);
    if (current === 'conflict') throw new Error('Another filesystem owns this mountpoint.');
    const mounted = current !== 'unmounted';
    if (args.action === 'status' || (args.action === 'mount' && mounted) || (args.action === 'unmount' && !mounted)) {
      if (args.action === 'mount' && current !== mode) throw new Error('Unmount before switching modes.');
      return mounted ? { status: 'mounted', path, mode: current } : { status: 'unmounted', path };
    }
    const options = { signal, timeout: 20_000, maxBuffer: 16_384, env: {
      PATH: process.env.PATH, HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    } };
    if (args.action === 'mount') {
      await mkdir(path, { mode: 0o700, recursive: true });
      const dir = await lstat(path);
      if (!dir.isDirectory() || dir.uid !== stat.uid || (dir.mode & 0o077) || (await readdir(path)).length) {
        throw new Error('Mountpoint must be a private, empty directory.');
      }
      const flags = [mode, 'nodev', 'nosuid', 'noexec', 'contain_symlinks', 'fsname=' + label,
        'BatchMode=yes', 'StrictHostKeyChecking=yes', 'ConnectTimeout=10',
        'ServerAliveInterval=15', 'ServerAliveCountMax=3', 'dcache_timeout=1'];
      await execute('sshfs', [host + ':/', path, '-o', flags.join(',')], options);
    } else {
      await execute('fusermount3', ['-u', path], options);
    }
    const after = await mountState(path, label);
    if (after !== (mounted ? 'unmounted' : mode)) throw new Error('Mount state changed.');
    return mounted ? { status: 'unmounted', path } : { status: 'mounted', path, mode };
  } catch (error) {
    if (error instanceof Error && !('code' in error)) throw error;
    throw new Error('SSHFS operation failed. Check status, private mount root, SSH alias, host key, agent and open handles.');
  } finally {
    pending.delete(server);
  }
}
