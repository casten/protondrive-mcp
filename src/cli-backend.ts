/** Drive implementation on top of the official Proton Drive CLI, which owns login and encryption. */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DriveError, type Drive, type Entry } from './backend.js';
import { isAddressableName } from './paths.js';

/** The CLI expands local upload paths containing these as glob patterns. */
const GLOB_CHARS = /[*?[{]/;

export interface CliOptions {
  binary: string;
  /** Private to this process: it is wiped before every command. */
  stateDir: string;
  timeoutMs: number;
}

export function toEntry(node: any): Entry {
  const name: unknown = node?.name?.ok ? node.name.value : undefined;
  const known = typeof name === 'string' && name !== '';
  return {
    name: known ? name : String(node?.uid),
    type: node?.type === 'folder' ? 'folder' : 'file',
    addressable: known && isAddressableName(name),
    size: node?.activeRevision?.claimedSize,
    modified: node?.activeRevision?.claimedModificationTime ?? node?.modificationTime,
  };
}

export class CliDrive implements Drive {
  constructor(private readonly options: CliOptions) {}

  /** Callers must not run two commands at once; the service serialises its requests. */
  private async run(command: string, options: string[], args: string[]): Promise<string> {
    await this.dropCache();
    const argv = ['filesystem', command, '--json', ...options, '--', ...args];
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.options.binary,
        argv,
        {
          timeout: this.options.timeoutMs,
          maxBuffer: 64 * 1024 * 1024,
          env: {
            ...process.env,
            PROTON_DRIVE_CACHE_DIR: this.options.stateDir,
            PROTON_DRIVE_LOG_LEVEL: 'WARNING',
          },
        },
        (error, stdout, stderr) => {
          if (!error) return resolve(stdout);
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return reject(new DriveError(`Proton Drive CLI not found: ${this.options.binary}`));
          }
          const detail = (stderr || stdout).trim().slice(-500) || error.message;
          reject(new DriveError(`Proton Drive CLI ${command} failed: ${detail}`));
        },
      );
      child.stdin?.end();
    });
  }

  /**
   * The CLI can serve file metadata from its local cache, which would let an outdated
   * .mcp-perm stay in force. Starting empty makes every command read current data.
   */
  private async dropCache(): Promise<void> {
    const names = await readdir(this.options.stateDir);
    await Promise.all(
      names
        .filter((n) => n.startsWith('cache-') || n.startsWith('events'))
        .map((n) => rm(join(this.options.stateDir, n), { recursive: true, force: true })),
    );
  }

  private parse(command: string, text: string): any {
    try {
      return JSON.parse(text);
    } catch {
      throw new DriveError(`Unexpected output from Proton Drive CLI ${command}`);
    }
  }

  private async withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'pdmcp-io-'));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async list(folder: string): Promise<Entry[]> {
    const nodes = this.parse('list', await this.run('list', [], [folder]));
    if (!Array.isArray(nodes)) throw new DriveError('Unexpected output from Proton Drive CLI list');
    return nodes.map(toEntry);
  }

  async readFile(path: string, maxBytes: number): Promise<Buffer> {
    return this.withTempDir(async (dir) => {
      await this.run('download', [], [path, dir]);
      const [file, ...others] = await readdir(dir);
      if (!file || others.length > 0) {
        throw new DriveError('Nothing downloadable at that path (Proton Docs and Sheets cannot be downloaded)');
      }
      const info = await stat(join(dir, file));
      if (!info.isFile()) throw new DriveError('Not a regular file');
      if (info.size > maxBytes) throw new DriveError(`File is larger than the ${maxBytes} byte limit`);
      return readFile(join(dir, file));
    });
  }

  private async upload(folder: string, name: string, data: Buffer, strategy: 'skip' | 'create-new-revision') {
    if (GLOB_CHARS.test(name)) {
      throw new DriveError('File names containing * ? [ or { cannot be uploaded through the Proton CLI');
    }
    return this.withTempDir(async (dir) => {
      const local = join(dir, name);
      await writeFile(local, data, { flag: 'wx', mode: 0o600 });
      const output = await this.run(
        'upload',
        ['--file-conflict-strategy', strategy, '--folder-conflict-strategy', 'skip', '--skip-thumbnails'],
        [local, folder],
      );
      const summary = this.parse('upload', output.trim().split('\n').at(-1) ?? '');
      if (summary.failedItems !== 0) throw new DriveError('Upload failed');
      return summary as { transferredItems: number; skippedItems: number };
    });
  }

  async createFile(folder: string, name: string, data: Buffer): Promise<void> {
    const summary = await this.upload(folder, name, data, 'skip');
    if (summary.transferredItems !== 1) throw new DriveError('Not created: that name is already taken');
  }

  async writeFile(folder: string, name: string, data: Buffer): Promise<void> {
    // A skip here means the content was already identical, which is a success.
    await this.upload(folder, name, data, 'create-new-revision');
  }

  async createFolder(folder: string, name: string): Promise<void> {
    await this.run('create-folder', [], [folder, name]);
  }

  async trash(path: string): Promise<void> {
    const results = this.parse('trash', await this.run('trash', [], [path]));
    // The CLI exits 0 even when an individual item fails.
    if (!Array.isArray(results) || results.length !== 1 || results[0]?.ok !== true) {
      throw new DriveError('Proton Drive did not move the item to trash');
    }
  }
}
