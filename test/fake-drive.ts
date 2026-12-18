import { DriveError, type Drive, type Entry } from '../src/backend.js';

/** In-memory Drive. Keys ending in "/" are folders. */
export class FakeDrive implements Drive {
  files = new Map<string, Buffer>();
  folders = new Set<string>(['/my-files']);

  constructor(tree: Record<string, string | object> = {}) {
    for (const [key, value] of Object.entries(tree)) {
      const path = `/my-files/${key.replace(/\/$/, '')}`;
      const parts = path.split('/');
      for (let i = 3; i < parts.length; i++) this.folders.add(parts.slice(0, i).join('/'));
      if (key.endsWith('/')) this.folders.add(path);
      else this.files.set(path, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
    }
  }

  async list(folder: string): Promise<Entry[]> {
    if (!this.folders.has(folder)) throw new DriveError('no such folder');
    const child = (p: string) => p.startsWith(`${folder}/`) && !p.slice(folder.length + 1).includes('/');
    const name = (p: string) => p.slice(folder.length + 1);
    return [
      ...[...this.folders].filter(child).map((p) => ({ name: name(p), type: 'folder' as const, addressable: true })),
      ...[...this.files]
        .filter(([p]) => child(p))
        .map(([p, data]) => ({ name: name(p), type: 'file' as const, addressable: true, size: data.length })),
    ];
  }
  async readFile(path: string) {
    const data = this.files.get(path);
    if (!data) throw new DriveError('no such file');
    return data;
  }
  async createFile(folder: string, name: string, data: Buffer) {
    this.files.set(`${folder}/${name}`, data);
  }
  async writeFile(folder: string, name: string, data: Buffer) {
    this.files.set(`${folder}/${name}`, data);
  }
  async createFolder(folder: string, name: string) {
    this.folders.add(`${folder}/${name}`);
  }
  async trash(path: string) {
    const gone = (p: string) => p === path || p.startsWith(`${path}/`);
    for (const p of this.files.keys()) if (gone(p)) this.files.delete(p);
    for (const p of this.folders) if (gone(p)) this.folders.delete(p);
  }
}
