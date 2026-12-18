/** The .mcp-perm format: parsing, inheritance and the resulting effective rights. */

export const PERM_FILE = '.mcp-perm';

export const TOOL_NAMES = [
  'pd_list_directory',
  'pd_stat',
  'pd_read_file',
  'pd_create_file',
  'pd_write_file',
  'pd_create_folder',
  'pd_delete',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const FLAGS = ['list', 'see', 'read', 'create', 'write'] as const;
export type Flag = (typeof FLAGS)[number];

const DIRECTORY_MODES = ['none', 'empty', 'recursive'] as const;
export type DirectoryDeleteMode = (typeof DIRECTORY_MODES)[number];

export interface Effective {
  list: boolean;
  see: boolean;
  read: boolean;
  create: boolean;
  write: boolean;
  delete: { files: boolean; directories: DirectoryDeleteMode };
  tools: Partial<Record<ToolName, boolean>>;
}

export interface PermFile {
  version: 1;
  inherit: boolean;
  allow: Partial<Record<Flag, boolean>> & {
    delete?: Partial<Effective['delete']>;
  };
  tools: Partial<Record<ToolName, boolean>>;
}

/** Everything is denied until a .mcp-perm grants it. */
export function denyAll(): Effective {
  return {
    list: false,
    see: false,
    read: false,
    create: false,
    write: false,
    delete: { files: false, directories: 'none' },
    tools: {},
  };
}

export class PermFileError extends Error {}

function object(value: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PermFileError(`${where} must be an object`);
  }
  // Unknown keys are errors so that a typo cannot silently drop a restriction.
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new PermFileError(`unknown key "${key}" in ${where}`);
  }
  return value as Record<string, unknown>;
}

function boolean(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') throw new PermFileError(`${where} must be true or false`);
  return value;
}

export function parsePermFile(text: string): PermFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PermFileError('not valid JSON');
  }
  const top = object(raw, 'the file', ['version', 'inherit', 'allow', 'tools']);
  if (top.version !== 1) throw new PermFileError('"version" must be 1');

  const result: PermFile = {
    version: 1,
    inherit: top.inherit === undefined ? true : boolean(top.inherit, '"inherit"'),
    allow: {},
    tools: {},
  };

  if (top.allow !== undefined) {
    const allow = object(top.allow, '"allow"', [...FLAGS, 'delete']);
    for (const flag of FLAGS) {
      if (allow[flag] !== undefined) result.allow[flag] = boolean(allow[flag], `"allow.${flag}"`);
    }
    if (allow.delete === 'none') {
      result.allow.delete = { files: false, directories: 'none' };
    } else if (allow.delete !== undefined) {
      const del = object(allow.delete, '"allow.delete" (or the string "none")', ['files', 'directories']);
      result.allow.delete = {};
      if (del.files !== undefined) result.allow.delete.files = boolean(del.files, '"allow.delete.files"');
      if (del.directories !== undefined) {
        const mode = DIRECTORY_MODES.find((m) => m === del.directories);
        if (!mode) throw new PermFileError('"allow.delete.directories" must be "none", "empty" or "recursive"');
        result.allow.delete.directories = mode;
      }
    }
  }

  if (top.tools !== undefined) {
    const tools = object(top.tools, '"tools"', TOOL_NAMES);
    for (const name of TOOL_NAMES) {
      if (tools[name] !== undefined) result.tools[name] = boolean(tools[name], `"tools.${name}"`);
    }
  }
  return result;
}

/** Layers a child folder's file over what it inherits. Keys the child omits are kept. */
export function applyPermFile(parent: Effective, file: PermFile): Effective {
  const base = file.inherit ? parent : denyAll();
  const { delete: del, ...flags } = file.allow;
  return {
    ...base,
    ...flags,
    delete: { ...base.delete, ...del },
    tools: { ...base.tools, ...file.tools },
  };
}

export function toolEnabled(perms: Effective, tool: ToolName): boolean {
  return perms.tools[tool] !== false;
}
