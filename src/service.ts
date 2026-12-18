/** Every Drive operation an agent can request, each checked against .mcp-perm before it runs. */
import { DriveError, type Drive, type Entry } from './backend.js';
import { joinPath, parsePath, ROOT } from './paths.js';
import {
  applyPermFile,
  denyAll,
  parsePermFile,
  PERM_FILE,
  PermFileError,
  toolEnabled,
  type Effective,
  type ToolName,
} from './permissions.js';

const MAX_PERM_BYTES = 64 * 1024;

export class AccessError extends Error {}

interface Folder {
  path: string;
  perms: Effective;
  entries: Entry[];
}

interface Lookup {
  /** The deepest folder that exists along the requested path. */
  folder: Folder;
  /** False when part of the requested folder path does not exist. */
  complete: boolean;
  /** Set when a .mcp-perm on the way could not be applied. */
  problem?: string;
}

const denied = (action: string, path: string) =>
  new AccessError(`Permission denied: ${action} is not allowed at ${path}`);

export class Service {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly drive: Drive,
    readonly maxBytes: number,
  ) {}

  /** One request at a time, so a check and its action are not interleaved with another request. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => {});
    return result;
  }

  /** Lists a folder and layers its .mcp-perm over the inherited rights. */
  private async open(path: string, inherited: Effective): Promise<Folder & { problem?: string }> {
    const entries = await this.drive.list(path);
    const permFiles = entries.filter((e) => e.name === PERM_FILE);
    if (permFiles.length === 0) return { path, perms: inherited, entries };

    try {
      const [file] = permFiles;
      if (permFiles.length > 1 || file!.type !== 'file') throw new PermFileError('must be a single file');
      const data = await this.drive.readFile(`${path}/${PERM_FILE}`, MAX_PERM_BYTES);
      const perms = applyPermFile(inherited, parsePermFile(data.toString('utf8')));
      return { path, perms, entries };
    } catch (error) {
      if (!(error instanceof PermFileError)) throw error;
      return { path, perms: denyAll(), entries, problem: `Invalid ${path}/${PERM_FILE}: ${error.message}` };
    }
  }

  /**
   * Walks from /my-files to the folder, applying each .mcp-perm in turn. An invalid file
   * stops the walk with everything denied, so nothing below it can grant access again.
   */
  private async lookup(segments: readonly string[]): Promise<Lookup> {
    let folder = await this.open(ROOT, denyAll());
    for (const [i, name] of segments.entries()) {
      if (folder.problem) return { folder, complete: false, problem: folder.problem };
      const matches = folder.entries.filter((e) => e.name === name);
      if (matches.length !== 1 || matches[0]!.type !== 'folder') return { folder, complete: false };
      folder = await this.open(joinPath(segments.slice(0, i + 1)), folder.perms);
    }
    return { folder, complete: true, problem: folder.problem };
  }

  /** The folder at `segments`, provided it exists and its rules enable the tool. */
  private async folderFor(tool: ToolName, segments: readonly string[], action: string): Promise<Folder> {
    const { folder, complete, problem } = await this.lookup(segments);
    const path = joinPath(segments);
    if (problem) throw new AccessError(problem);
    if (!complete) {
      // Only say "not found" to an agent that could have listed the parent and seen that for itself.
      if (folder.perms.list) throw new DriveError(`Folder not found: ${path}`);
      throw denied(action, path);
    }
    if (!toolEnabled(folder.perms, tool)) throw denied(`the ${tool} tool`, path);
    return folder;
  }

  private find(folder: Folder, name: string): Entry | undefined {
    const matches = folder.entries.filter((e) => e.name === name);
    if (matches.length > 1) throw new DriveError(`More than one item is named "${name}" in ${folder.path}`);
    return matches[0];
  }

  private split(path: string, action: string): { parent: string[]; name: string } {
    const segments = parsePath(path);
    const name = segments.pop();
    if (name === undefined) throw new AccessError(`Cannot ${action} ${ROOT} itself`);
    return { parent: segments, name };
  }

  private checkSize(data: Buffer): void {
    if (data.length > this.maxBytes) throw new DriveError(`Content is larger than the ${this.maxBytes} byte limit`);
  }

  getPermissions(path: string) {
    return this.serial(async () => {
      const segments = parsePath(path);
      // Missing folders report what they would inherit, so this does not reveal what exists.
      const { folder, problem } = await this.lookup(segments);
      return { path: joinPath(segments), permissions: folder.perms, ...(problem ? { problem } : {}) };
    });
  }

  listDirectory(path: string) {
    return this.serial(async () => {
      const segments = parsePath(path);
      const folder = await this.folderFor('pd_list_directory', segments, 'listing');
      const { list, see } = folder.perms;
      if (!list && !see) throw denied('listing', folder.path);
      const entries = folder.entries
        .filter((e) => e.name.toLowerCase() !== PERM_FILE && (e.type === 'folder' ? list : see))
        .map(({ name, type, size, modified, addressable }) => ({
          name,
          type,
          ...(type === 'file' ? { size, modified } : {}),
          ...(addressable ? {} : { inaccessible: true }),
        }));
      return { path: folder.path, entries };
    });
  }

  stat(path: string) {
    return this.serial(async () => {
      const segments = parsePath(path);
      if (segments.length === 0) {
        const root = await this.folderFor('pd_stat', [], 'seeing');
        if (!root.perms.list) throw denied('listing', ROOT);
        return { path: ROOT, type: 'folder' as const };
      }
      const name = segments.pop()!;
      const folder = await this.folderFor('pd_stat', segments, 'seeing');
      if (!folder.perms.list && !folder.perms.see) throw denied('seeing', path);
      const entry = this.find(folder, name);
      // Items the agent may not see look the same as items that do not exist.
      if (!entry || !(entry.type === 'folder' ? folder.perms.list : folder.perms.see)) {
        throw new DriveError(`Not found or not visible: ${path}`);
      }
      return { path, type: entry.type, size: entry.size, modified: entry.modified };
    });
  }

  readFile(path: string) {
    return this.serial(async () => {
      const { parent, name } = this.split(path, 'read');
      const folder = await this.folderFor('pd_read_file', parent, 'reading');
      if (!folder.perms.read) throw denied('reading', path);
      const entry = this.find(folder, name);
      if (!entry || entry.type !== 'file') throw new DriveError(`File not found: ${path}`);
      if ((entry.size ?? 0) > this.maxBytes) throw new DriveError(`File is larger than the ${this.maxBytes} byte limit`);
      return this.drive.readFile(joinPath([...parent, name]), this.maxBytes);
    });
  }

  createFile(path: string, data: Buffer) {
    return this.serial(async () => {
      this.checkSize(data);
      const { parent, name } = this.split(path, 'create');
      const folder = await this.folderFor('pd_create_file', parent, 'creating');
      if (!folder.perms.create) throw denied('creating', path);
      if (this.find(folder, name)) throw new DriveError(`Already exists: ${path}`);
      await this.drive.createFile(folder.path, name, data);
    });
  }

  writeFile(path: string, data: Buffer) {
    return this.serial(async () => {
      this.checkSize(data);
      const { parent, name } = this.split(path, 'write');
      const folder = await this.folderFor('pd_write_file', parent, 'writing');
      if (!folder.perms.write) throw denied('writing', path);
      if (this.find(folder, name)?.type !== 'file') throw new DriveError(`File not found: ${path}`);
      await this.drive.writeFile(folder.path, name, data);
    });
  }

  createFolder(path: string) {
    return this.serial(async () => {
      const { parent, name } = this.split(path, 'create');
      const folder = await this.folderFor('pd_create_folder', parent, 'creating');
      if (!folder.perms.create) throw denied('creating', path);
      if (this.find(folder, name)) throw new DriveError(`Already exists: ${path}`);
      await this.drive.createFolder(folder.path, name);
    });
  }

  delete(path: string, recursive: boolean) {
    return this.serial(async () => {
      const { parent, name } = this.split(path, 'delete');
      const folder = await this.folderFor('pd_delete', parent, 'deleting');
      const { files, directories } = folder.perms.delete;
      if (!files && directories === 'none') throw denied('deleting', path);
      const entry = this.find(folder, name);
      if (!entry) throw new DriveError(`Not found: ${path}`);
      const target = joinPath([...parent, name]);

      if (entry.type === 'file') {
        if (!files) throw denied('deleting files', path);
      } else {
        // Both the containing folder and the folder itself must allow removing it.
        if (directories === 'none') throw denied('deleting folders', path);
        const own = await this.open(target, folder.perms);
        this.checkRemovable(own, path);
        if (own.entries.length > 0) {
          if (directories !== 'recursive' || own.perms.delete.directories !== 'recursive') {
            throw denied('deleting a folder that is not empty', path);
          }
          if (!recursive) throw new DriveError(`${path} is not empty; pass recursive: true to trash its contents`);
          await this.checkTree(own, path);
        }
      }
      await this.drive.trash(target);
      return { trashed: target };
    });
  }

  private checkRemovable(folder: Folder & { problem?: string }, requested: string): void {
    if (folder.problem || !toolEnabled(folder.perms, 'pd_delete') || folder.perms.delete.directories === 'none') {
      throw denied('deleting folders', requested);
    }
  }

  /** A recursive delete is allowed only if every item inside could have been deleted. */
  private async checkTree(folder: Folder, requested: string): Promise<void> {
    const blocked = new AccessError(`Permission denied: something inside ${requested} may not be deleted`);
    if (folder.perms.delete.directories !== 'recursive') throw blocked;
    for (const entry of folder.entries) {
      if (entry.type === 'file') {
        if (!folder.perms.delete.files && entry.name !== PERM_FILE) throw blocked;
        continue;
      }
      // A folder that cannot be opened cannot be checked for its own rules.
      if (!entry.addressable) throw blocked;
      const child = await this.open(`${folder.path}/${entry.name}`, folder.perms);
      if (child.problem || !toolEnabled(child.perms, 'pd_delete')) throw blocked;
      await this.checkTree(child, requested);
    }
  }
}
