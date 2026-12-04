// ABOUTME: Owns one OpenSSH multiplexed connection per session: safe control paths, centralized spawning, cleanup.
// ABOUTME: The process boundary is injectable so unit tests never run a live ssh client.
import { spawn, type StdioOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';

const CONTROL_PATH_MAX_BYTES = 100;
const PRIVATE_DIR_PREFIX = 'pi-r-';
const TARGET_HASH_LENGTH = 16;
const SERVER_ALIVE_INTERVAL = '15';
const SERVER_ALIVE_COUNT_MAX = '3';
const CONNECT_TIMEOUT = '15';
const CONNECTION_ATTEMPTS = '2';
// Never open /dev/tty for passwords or host-key prompts — the Pi TUI owns the keyboard.
const BATCH_MODE = 'yes';
// Accept unknown host keys on first connect; still reject changed keys.
const STRICT_HOST_KEY_CHECKING = 'accept-new';

export const CONTROL_PERSIST = '10m';

export interface SshControlPath {
  directory: string;
  socketPath: string;
}

export type SshChildProcess = import('node:child_process').ChildProcessByStdio<
  null,
  Readable,
  Readable
>;

export interface SshRuntimeDependencies {
  env?: NodeJS.ProcessEnv;
  processId?: number;
  getUid?: () => number | undefined;
  temporaryDirectory?: string;
  spawnProcess?: typeof spawn;
  platform?: NodeJS.Platform;
}

function readProcessUid(): number | undefined {
  const getUid = process.getuid;
  return typeof getUid === 'function' ? getUid.call(process) : undefined;
}

function resolveUid(dependencies: SshRuntimeDependencies): number | undefined {
  if (dependencies.getUid) return dependencies.getUid();
  return readProcessUid();
}

/** Windows reports every directory as mode 0666 and uid 0, so those checks cannot be enforced. */
function enforcesUnixOwnership(dependencies: SshRuntimeDependencies): boolean {
  return dependencies.getUid !== undefined || typeof process.getuid === 'function';
}

async function isSafeRuntimeDir(
  dir: string,
  uid: number | undefined,
  enforceUnixOwnership: boolean
): Promise<boolean> {
  if (!dir || !path.isAbsolute(dir)) return false;
  try {
    const directoryStats = await stat(dir);
    if (!directoryStats.isDirectory()) return false;
    if (!enforceUnixOwnership) return true;
    // Reject group/other write bits so a peer cannot tamper with the socket.
    if ((directoryStats.mode & 0o022) !== 0) return false;
    if (uid === undefined || directoryStats.uid !== uid) return false;
    return true;
  } catch {
    return false;
  }
}

export async function createSshControlPath(
  remote: string,
  dependencies: SshRuntimeDependencies = {}
): Promise<SshControlPath> {
  const env = dependencies.env ?? process.env;
  const processId = dependencies.processId ?? process.pid;
  const uid = resolveUid(dependencies);
  const enforceUnixOwnership = enforcesUnixOwnership(dependencies);
  const temporaryDirectory = dependencies.temporaryDirectory ?? os.tmpdir();

  const bases: string[] = [];
  const xdg = env.XDG_RUNTIME_DIR;
  if (typeof xdg === 'string' && (await isSafeRuntimeDir(xdg, uid, enforceUnixOwnership))) {
    bases.push(xdg);
  }
  if (temporaryDirectory) bases.push(temporaryDirectory);

  for (const base of [...new Set(bases)]) {
    try {
      return await createPrivateControlPath(base, remote, processId, uid);
    } catch {
      // A rejected base already removed any partial directory; move on to the next.
    }
  }
  throw new Error('Unable to create a safe SSH ControlPath within 100 bytes');
}

export class SshConnection {
  readonly remote: string;
  // Null when the local ssh client cannot multiplex; every command then gets its own transport.
  readonly controlPath: string | null;
  private readonly directory: string | null;
  private readonly spawnProcess: typeof spawn;
  private readonly port: number | undefined;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private spawnedAny = false;

  constructor(
    remote: string,
    controlPath: SshControlPath | null,
    spawnProcess: typeof spawn,
    port?: number
  ) {
    this.remote = remote;
    this.controlPath = controlPath?.socketPath ?? null;
    this.directory = controlPath?.directory ?? null;
    this.spawnProcess = spawnProcess;
    this.port = port;
  }

  spawn(command: string): SshChildProcess {
    if (this.closed) throw new Error('SSH connection is closed');
    const muxOpts =
      this.controlPath === null
        ? []
        : [
            '-o',
            'ControlMaster=auto',
            '-o',
            `ControlPersist=${CONTROL_PERSIST}`,
            '-o',
            `ControlPath=${this.controlPath}`,
          ];
    const opts = [
      ...muxOpts,
      '-o',
      `ServerAliveInterval=${SERVER_ALIVE_INTERVAL}`,
      '-o',
      `ServerAliveCountMax=${SERVER_ALIVE_COUNT_MAX}`,
      '-o',
      `ConnectTimeout=${CONNECT_TIMEOUT}`,
      '-o',
      `ConnectionAttempts=${CONNECTION_ATTEMPTS}`,
      '-o',
      `BatchMode=${BATCH_MODE}`,
      '-o',
      `StrictHostKeyChecking=${STRICT_HOST_KEY_CHECKING}`,
    ];
    const portOpts = this.port !== undefined ? ['-p', String(this.port)] : [];
    const child = this.spawnSsh([...opts, ...portOpts, this.remote, command], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Start a new session so ProxyJump/ProxyCommand children cannot prompt on Pi's /dev/tty.
      detached: true,
    });
    this.spawnedAny = true;
    return child;
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closed = true;
      this.closePromise = this.performClose();
    }
    return this.closePromise;
  }

  private spawnSsh(
    args: string[],
    options: { stdio: StdioOptions; detached?: boolean }
  ): SshChildProcess {
    return this.spawnProcess('ssh', args, options) as SshChildProcess;
  }

  private async performClose(): Promise<void> {
    const controlPath = this.controlPath;
    try {
      if (controlPath !== null && this.spawnedAny) {
        await new Promise<void>((resolve) => {
          let child: SshChildProcess;
          try {
            child = this.spawnSsh(['-o', `ControlPath=${controlPath}`, '-O', 'exit', this.remote], {
              stdio: 'ignore',
            });
          } catch {
            resolve();
            return;
          }
          let settled = false;
          const once = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          child.on('error', once);
          child.on('close', once);
        });
      }
    } finally {
      // Best-effort: a failed local removal must not reject session shutdown.
      const directory = this.directory;
      if (directory !== null) {
        await rm(directory, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}

// Win32-OpenSSH accepts ControlPath but cannot pass descriptors over its emulated Unix
// sockets, so a multiplexed client dies before connecting ("getsockname failed: Not a socket").
function supportsMultiplexing(dependencies: SshRuntimeDependencies): boolean {
  return (dependencies.platform ?? process.platform) !== 'win32';
}

export async function createSshConnection(
  remote: string,
  dependencies: SshRuntimeDependencies = {},
  port?: number
): Promise<SshConnection> {
  const spawnProcess = dependencies.spawnProcess ?? spawn;
  // Key the control path on remote+port so same-host/different-port targets get distinct sockets.
  const controlRemote = port !== undefined ? `${remote}#${port}` : remote;
  const controlPath = supportsMultiplexing(dependencies)
    ? await createSshControlPath(controlRemote, dependencies)
    : null;
  return new SshConnection(remote, controlPath, spawnProcess, port);
}

async function createPrivateControlPath(
  base: string,
  remote: string,
  processId: number,
  uid: number | undefined
): Promise<SshControlPath> {
  const directory = await mkdtemp(path.join(base, `${PRIVATE_DIR_PREFIX}${processId}-`));
  try {
    await chmod(directory, 0o700);
    if (uid !== undefined) {
      const directoryStats = await stat(directory);
      if (directoryStats.uid !== uid) {
        throw new Error('private control path directory has an unexpected owner');
      }
    }
    const basename = createHash('sha256').update(remote).digest('hex').slice(0, TARGET_HASH_LENGTH);
    const socketPath = path.join(directory, basename);
    if (Buffer.byteLength(socketPath, 'utf8') > CONTROL_PATH_MAX_BYTES) {
      throw new Error('socket path exceeds the OpenSSH byte limit');
    }
    return { directory, socketPath };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
