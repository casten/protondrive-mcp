/** Strict validation of Drive paths, so a path cannot reach a folder other than the one it spells. */
export const PERM_FILE = '.mcp-perm';

/** What the agent sees. The backend maps it to the real Drive folder. */
export const ROOT = '/drive';

/** The Proton CLI treats a segment of this shape as a node ID and jumps straight to that node. */
const NODE_UID = /^([a-zA-Z0-9=_-]{88,108}|[a-zA-Z0-9_-]{22})~([a-zA-Z0-9=_-]{88,108}|[a-zA-Z0-9_-]{22})$/;

export class PathError extends Error {}

export function isAddressableName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    // A backslash would escape the following "/" in the CLI's path syntax.
    !/[\\/\u0000-\u001f\u007f]/.test(name) &&
    !NODE_UID.test(name)
  );
}

export function isReservedName(name: string): boolean {
  return name.toLowerCase() === PERM_FILE;
}

/** Returns the segments below the root; an empty array is the root itself. */
export function parsePath(path: string): string[] {
  const trimmed = path.length > 1 ? path.replace(/\/$/, '') : path;
  const [empty, root, ...segments] = trimmed.split('/');
  if (empty !== '' || `/${root}` !== ROOT) {
    throw new PathError(`Paths must start with ${ROOT}`);
  }
  for (const segment of segments) {
    if (!isAddressableName(segment)) throw new PathError(`Invalid path segment in "${path}"`);
    // Deliberately vague: agents are not told which names the server keeps for itself.
    if (isReservedName(segment)) throw new PathError('That name is not allowed');
  }
  return segments;
}

export function joinPath(segments: readonly string[]): string {
  return [ROOT, ...segments].join('/');
}
