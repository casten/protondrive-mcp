/** The .mcp-perm format: parsing, inheritance and the resulting effective rights. */
import { isAddressableName, isReservedName, PERM_FILE } from './paths.js';

export { PERM_FILE };

export const TOOL_NAMES = [
  'list_directory',
  'stat',
  'read_file',
  'create_file',
  'write_file',
  'create_folder',
  'delete',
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

/** A change to the rights, made by a folder's file or by one of its path rules. */
export interface Patch {
  inherit: boolean;
  allow: Partial<Record<Flag, boolean>> & {
    delete?: Partial<Effective['delete']>;
  };
  tools: Partial<Record<ToolName, boolean>>;
}

export interface Rule {
  /** Relative to the folder that holds the .mcp-perm. */
  path: string[];
  patch: Patch;
}

export interface PermFile extends Patch {
  version: 1;
  rules: Rule[];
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

function parsePatch(body: Record<string, unknown>, where: string): Patch {
  const at = (key: string) => `"${where}${key}"`;
  const result: Patch = {
    inherit: body.inherit === undefined ? true : boolean(body.inherit, at('inherit')),
    allow: {},
    tools: {},
  };

  if (body.allow !== undefined) {
    const allow = object(body.allow, at('allow'), [...FLAGS, 'delete']);
    for (const flag of FLAGS) {
      if (allow[flag] !== undefined) result.allow[flag] = boolean(allow[flag], at(`allow.${flag}`));
    }
    if (allow.delete === 'none') {
      result.allow.delete = { files: false, directories: 'none' };
    } else if (allow.delete !== undefined) {
      const del = object(allow.delete, `${at('allow.delete')} (or the string "none")`, ['files', 'directories']);
      result.allow.delete = {};
      if (del.files !== undefined) result.allow.delete.files = boolean(del.files, at('allow.delete.files'));
      if (del.directories !== undefined) {
        const mode = DIRECTORY_MODES.find((m) => m === del.directories);
        if (!mode) throw new PermFileError(`${at('allow.delete.directories')} must be "none", "empty" or "recursive"`);
        result.allow.delete.directories = mode;
      }
    }
  }

  if (body.tools !== undefined) {
    const tools = object(body.tools, at('tools'), TOOL_NAMES);
    for (const name of TOOL_NAMES) {
      if (tools[name] !== undefined) result.tools[name] = boolean(tools[name], at(`tools.${name}`));
    }
  }
  return result;
}

function parseRules(value: unknown): Rule[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PermFileError('"rules" must be an object');
  }
  const seen = new Set<string>();
  return Object.entries(value).map(([key, body]) => {
    // A rule that could never match would look like protection while giving none.
    const path = key.replace(/\/$/, '').split('/');
    if (!path.every((name) => isAddressableName(name) && !isReservedName(name))) {
      throw new PermFileError(`"${key}" in "rules" is not a relative path below this folder`);
    }
    if (seen.has(path.join('/'))) throw new PermFileError(`"${key}" appears twice in "rules"`);
    seen.add(path.join('/'));
    const rule = object(body, `"rules.${key}"`, ['inherit', 'allow', 'tools']);
    return { path, patch: parsePatch(rule, `rules.${key}.`) };
  });
}

export function parsePermFile(text: string): PermFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PermFileError('not valid JSON');
  }
  const top = object(raw, 'the file', ['version', 'inherit', 'allow', 'tools', 'rules']);
  if (top.version !== 1) throw new PermFileError('"version" must be 1');
  return { version: 1, ...parsePatch(top, ''), rules: top.rules === undefined ? [] : parseRules(top.rules) };
}

/** Layers a change over what is inherited. Keys it omits are kept. */
export function applyPatch(parent: Effective, patch: Patch): Effective {
  const base = patch.inherit ? parent : denyAll();
  const { delete: del, ...flags } = patch.allow;
  return {
    ...base,
    ...flags,
    delete: { ...base.delete, ...del },
    tools: { ...base.tools, ...patch.tools },
  };
}

/**
 * The rights one level down. `rules` are those still waiting for a deeper item, outermost
 * folder first, so that the closest .mcp-perm has the last word.
 */
export function descend(perms: Effective, rules: readonly Rule[], name: string) {
  const deeper: Rule[] = [];
  for (const { path, patch } of rules) {
    if (path[0] !== name) continue;
    if (path.length === 1) perms = applyPatch(perms, patch);
    else deeper.push({ path: path.slice(1), patch });
  }
  return { perms, rules: deeper };
}

export function toolEnabled(perms: Effective, tool: ToolName): boolean {
  return perms.tools[tool] !== false;
}
