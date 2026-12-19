/** Every Drive operation an agent can request, each checked against .mcp-perm before it runs. */
import { DriveError, type Drive, type Entry } from './backend.js';
import { joinPath, parsePath, ROOT } from './paths.js';
import {
  applyPatch,
  denyAll,
  descend,
  parsePermFile,
  PERM_FILE,
  PermFileError,
  toolEnabled,
  type Effective,
  type Rule,
  type ToolName,
} from './permissions.js';

const MAX_PERM_BYTES = 64 * 1024;

export class AccessError extends Error {}

interface Folder {
  path: string;
  perms: Effective;
  /** Path rules from this folder and above that name something deeper. */
  rules: Rule[];
  entries: Entry[];
  /** Set when this folder's rules could not be applied, which denies everything in it. */
  invalid?: boolean;
}

interface Lookup {
  /** The deepest folder reached along the requested path. */
  folder: Folder;
  /** How many of the requested segments led to it. */
  depth: number;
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

  /** Lists a folder and layers its .mcp-perm over what it was handed from above. */
  private async open(path: string, inherited: { perms: Effective; rules: Rule[] }): Promise<Folder> {
    const { perms, rules } = inherited;
    const entries = await this.drive.list(path);
    const permFiles = entries.filter((e) => e.name === PERM_FILE);
    if (permFiles.length === 0) return { path, perms, rules, entries };

    try {
      const [file] = permFiles;
      if (permFiles.length > 1 || file!.type !== 'file') throw new PermFileError('must be a single file');
      const data = await this.drive.readFile(`${path}/${PERM_FILE}`, MAX_PERM_BYTES);
      const own = parsePermFile(data.toString('utf8'));
      return { path, perms: applyPatch(perms, own), rules: [...rules, ...own.rules], entries };
    } catch (error) {
      if (!(error instanceof PermFileError)) throw error;
      // The reason is for the person running the server, not for the agent.
      console.error(`Invalid ${path}/${PERM_FILE}: ${error.message}`);
      return { path, perms: denyAll(), rules: [], entries, invalid: true };
    }
  }

  /**
   * Walks from the root to the folder, applying each .mcp-perm and path rule in turn. An invalid
   * file stops the walk with everything denied, so nothing below it can grant access again.
   */
  private async lookup(segments: readonly string[]): Promise<Lookup> {
    let folder = await this.open(ROOT, { perms: denyAll(), rules: [] });
    for (const [i, name] of segments.entries()) {
      if (folder.invalid) break;
      const matches = folder.entries.filter((e) => e.name === name);
      if (matches.length !== 1 || matches[0]!.type !== 'folder') return { folder, depth: i };
      folder = await this.open(joinPath(segments.slice(0, i + 1)), descend(folder.perms, folder.rules, name));
    }
    return { folder, depth: segments.length };
  }

  /** The folder at `segments`, provided it exists. */
  private async folderAt(segments: readonly string[], action: string): Promise<Folder> {
    const { folder, depth } = await this.lookup(segments);
    const path = joinPath(segments);
    if (folder.invalid) throw new AccessError(`Permission denied: ${action} is not allowed at ${path}`);
    if (depth < segments.length) {
      // Only say "not found" to an agent that could have seen that for itself in a listing.
      if (descend(folder.perms, folder.rules, segments[depth]!).perms.list) {
        throw new DriveError(`Folder not found: ${path}`);
      }
      throw denied(action, path);
    }
    return folder;
  }

  /** An item and the rights on it, which may differ from those of the folder holding it. */
  private async target(tool: ToolName, parent: readonly string[], name: string, action: string) {
    const folder = await this.folderAt(parent, action);
    const { perms, rules } = descend(folder.perms, folder.rules, name);
    const path = joinPath([...parent, name]);
    if (!toolEnabled(perms, tool)) throw denied(`the ${tool} tool`, path);
    return { folder, path, perms, rules };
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
      // Below the last real folder only path rules apply, whether or not anything is there.
      const { folder, depth } = await this.lookup(segments);
      let at = { perms: folder.perms, rules: folder.rules };
      for (const name of segments.slice(depth)) at = descend(at.perms, at.rules, name);
      return { path: joinPath(segments), permissions: at.perms };
    });
  }

  listDirectory(path: string) {
    return this.serial(async () => {
      const folder = await this.folderAt(parsePath(path), 'listing');
      if (!toolEnabled(folder.perms, 'list_directory')) throw denied('the list_directory tool', folder.path);
      const entries = folder.entries
        .filter((e) => {
          if (e.name.toLowerCase() === PERM_FILE) return false;
          const { perms } = descend(folder.perms, folder.rules, e.name);
          return e.type === 'folder' ? perms.list : perms.see;
        })
        .map(({ name, type, size, modified, addressable }) => ({
          name,
          type,
          ...(type === 'file' ? { size, modified } : {}),
          ...(addressable ? {} : { inaccessible: true }),
        }));
      // A rule can make single items visible in a folder that is otherwise closed.
      if (!folder.perms.list && !folder.perms.see && entries.length === 0) throw denied('listing', folder.path);
      return { path: folder.path, entries };
    });
  }

  stat(path: string) {
    return this.serial(async () => {
      const segments = parsePath(path);
      const name = segments.pop();
      if (name === undefined) {
        const root = await this.folderAt([], 'seeing');
        if (!toolEnabled(root.perms, 'stat')) throw denied('the stat tool', ROOT);
        if (!root.perms.list) throw denied('listing', ROOT);
        return { path: ROOT, type: 'folder' as const };
      }
      const { folder, path: full, perms } = await this.target('stat', segments, name, 'seeing');
      if (!perms.list && !perms.see) throw denied('seeing', full);
      const entry = this.find(folder, name);
      // Items the agent may not see look the same as items that do not exist.
      if (!entry || !(entry.type === 'folder' ? perms.list : perms.see)) {
        throw new DriveError(`Not found or not visible: ${full}`);
      }
      return { path: full, type: entry.type, size: entry.size, modified: entry.modified };
    });
  }

  readFile(path: string) {
    return this.serial(async () => {
      const { parent, name } = this.split(path, 'read');
      const { folder, path: full, perms } = await this.target('read_file', parent, name, 'reading');
      if (!perms.read) throw denied('reading', full);
      const entry = this.find(folder, name);
      if (!entry || entry.type !== 'file') throw new DriveError(`File not found: ${full}`);
      if ((entry.size ?? 0) > this.maxBytes) throw new DriveError(`File is larger than the ${this.maxBytes} byte limit`);
      return this.drive.readFile(full, this.maxBytes);
    });
  }

  createFile(path: string, data: Buffer) {
    return this.serial(async () => {
      this.checkSize(data);
      const { parent, name } = this.split(path, 'create');
      const { folder, path: full, perms } = await this.target('create_file', parent, name, 'creating');
      if (!perms.create) throw denied('creating', full);
      if (this.find(folder, name)) throw new DriveError(`Already exists: ${full}`);
      await this.drive.createFile(folder.path, name, data);
    });
  }

  writeFile(path: string, data: Buffer) {
    return this.serial(async () => {
      this.checkSize(data);
      const { parent, name } = this.split(path, 'write');
      const { folder, path: full, perms } = await this.target('write_file', parent, name, 'writing');
      if (!perms.write) throw denied('writing', full);
      if (this.find(folder, name)?.type !== 'file') throw new DriveError(`File not found: ${full}`);
      await this.drive.writeFile(folder.path, name, data);
    });
  }

  createFolder(path: string) {
    return this.serial(async () => {
      const { parent, name } = this.split(path, 'create');
      const { folder, path: full, perms } = await this.target('create_folder', parent, name, 'creating');
      if (!perms.create) throw denied('creating', full);
      if (this.find(folder, name)) throw new DriveError(`Already exists: ${full}`);
      await this.drive.createFolder(folder.path, name);
    });
  }

  delete(path: string, recursive: boolean) {
    return this.serial(async () => {
      const { parent, name } = this.split(path, 'delete');
      const { folder, path: full, perms, rules } = await this.target('delete', parent, name, 'deleting');
      const { files, directories } = perms.delete;
      if (!files && directories === 'none') throw denied('deleting', full);
      const entry = this.find(folder, name);
      if (!entry) throw new DriveError(`Not found: ${full}`);

      if (entry.type === 'file') {
        if (!files) throw denied('deleting files', full);
      } else {
        // Both the rights on the folder from above and its own .mcp-perm must allow removing it.
        if (directories === 'none') throw denied('deleting folders', full);
        const own = await this.open(full, { perms, rules });
        this.checkRemovable(own, full);
        if (own.entries.length > 0) {
          if (directories !== 'recursive' || own.perms.delete.directories !== 'recursive') {
            throw denied('deleting a folder that is not empty', full);
          }
          if (!recursive) throw new DriveError(`${full} is not empty; pass recursive: true to trash its contents`);
          await this.checkTree(own, full);
        }
      }
      await this.drive.trash(full);
      return { trashed: full };
    });
  }

  private checkRemovable(folder: Folder, requested: string): void {
    if (folder.invalid || !toolEnabled(folder.perms, 'delete') || folder.perms.delete.directories === 'none') {
      throw denied('deleting folders', requested);
    }
  }

  /** A recursive delete is allowed only if every item inside could have been deleted. */
  private async checkTree(folder: Folder, requested: string): Promise<void> {
    const blocked = new AccessError(`Permission denied: something inside ${requested} may not be deleted`);
    if (folder.perms.delete.directories !== 'recursive') throw blocked;
    // Permission files are never trashed along with a folder, so a recursive delete cannot remove them.
    if (folder.entries.some((e) => e.name.toLowerCase() === PERM_FILE)) throw blocked;
    for (const entry of folder.entries) {
      const inner = descend(folder.perms, folder.rules, entry.name);
      if (!toolEnabled(inner.perms, 'delete')) throw blocked;
      if (entry.type === 'file') {
        if (!inner.perms.delete.files) throw blocked;
        continue;
      }
      // A folder that cannot be opened cannot be checked for its own rules.
      if (!entry.addressable || inner.perms.delete.directories !== 'recursive') throw blocked;
      const child = await this.open(`${folder.path}/${entry.name}`, inner);
      if (child.invalid || !toolEnabled(child.perms, 'delete')) throw blocked;
      await this.checkTree(child, requested);
    }
  }
}
