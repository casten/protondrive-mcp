/** What the permission layer needs from a Drive. It assumes every read is current, never cached. */

export interface Entry {
  name: string;
  /** Anything that is not a folder (files, documents, photos) is handled as a file. */
  type: 'file' | 'folder';
  /** False when the name could not be decrypted or cannot be written as a path. */
  addressable: boolean;
  size?: number;
  modified?: string;
}

export interface Drive {
  list(folder: string): Promise<Entry[]>;
  readFile(path: string, maxBytes: number): Promise<Buffer>;
  /** Must fail rather than overwrite when the name is already taken. */
  createFile(folder: string, name: string, data: Buffer): Promise<void>;
  /** Adds a new revision to an existing file. */
  writeFile(folder: string, name: string, data: Buffer): Promise<void>;
  createFolder(folder: string, name: string): Promise<void>;
  /** Moves to trash. Nothing is ever permanently deleted. */
  trash(path: string): Promise<void>;
}

export class DriveError extends Error {}
