# protondrive-mcp

An [MCP](https://modelcontextprotocol.io) server that lets an agent work with files in Proton Drive,
limited per folder by `.mcp-perm` files. Unofficial; not affiliated with Proton.

It drives the official [Proton Drive CLI](https://proton.me/download/drive/cli/index.html), which
handles sign-in and encryption. This server never sees your password.

> **Status:** built against the CLI's published source (0.9.0 era) and tested with a stand-in CLI.
> It has not yet been run against a real Proton account. Try it on a scratch folder first.

## Setup

1. Install the Proton Drive CLI and put `proton-drive` on your `PATH` (or set `PROTON_DRIVE_BIN`).
2. Sign in once: `proton-drive auth login`
3. Build:

   ```sh
   npm install
   npm run build
   ```

4. Register it with your MCP client, for example:

   ```sh
   claude mcp add protondrive -- node /absolute/path/to/protondrive-mcp/dist/src/index.js
   ```

5. In Proton Drive, add a `.mcp-perm` file to a folder the agent may use. **Until you do, everything
   is denied.**

| Environment variable | Default | Meaning |
|---|---|---|
| `PROTON_DRIVE_BIN` | `proton-drive` | Path to the Proton CLI |
| `PROTONDRIVE_MCP_MAX_BYTES` | `1048576` | Largest file that can be read or written |
| `PROTONDRIVE_MCP_TIMEOUT_MS` | `300000` | Timeout for one CLI command |

## The `.mcp-perm` format

JSON. A file applies to its folder and everything below it.

```json
{
  "version": 1,
  "inherit": true,
  "allow": {
    "list": true,
    "see": true,
    "read": true,
    "create": true,
    "write": false,
    "delete": { "files": true, "directories": "empty" }
  },
  "tools": {
    "pd_create_folder": false
  }
}
```

Only `version` is required.

| Key | Grants |
|---|---|
| `list` | Seeing subfolders in a listing |
| `see` | Seeing files in a listing, and their size and date |
| `read` | Reading file contents |
| `create` | Creating new files and folders |
| `write` | Replacing the contents of existing files |
| `delete.files` | Trashing files |
| `delete.directories` | `"none"`, `"empty"` (only empty folders) or `"recursive"` |

`"delete": "none"` is shorthand for no deletion at all.

The flags are independent: `read` without `see` lets an agent open a file it already knows the name
of, but not discover it.

`tools` switches individual tools off (`false`) or back on in a child folder (`true`). Tools are on
by default but still need the matching right. Names: `pd_list_directory`, `pd_stat`, `pd_read_file`,
`pd_create_file`, `pd_write_file`, `pd_create_folder`, `pd_delete`.

### Inheritance

Starting from nothing allowed, each `.mcp-perm` from `/my-files` down to the folder is applied in
turn. A child overrides only the keys it names, and can grant as well as restrict.
`"inherit": false` discards everything inherited and starts again from nothing.

```
/my-files                      no .mcp-perm      nothing allowed
/my-files/Agent                list, see, read
/my-files/Agent/inbox          create            list, see, read, create
/my-files/Agent/private        read: false       list, see
/my-files/Agent/sandbox        inherit: false    only what this file grants
```

An invalid file (bad JSON, unknown key, wrong type) denies everything in its folder **and below**,
so a typo never widens access. The file name must be exactly `.mcp-perm`; anything else is ignored.

### Deletion

- Deleting moves to the Proton Drive **trash**. There is no permanent delete or empty-trash tool.
- A file needs `delete.files` on its folder.
- A folder needs `delete.directories` on both its parent and itself.
- A non-empty folder needs `"recursive"` on both, plus `recursive: true` in the call. Every folder
  inside must also allow it, and `delete.files` wherever there are files. One protected subfolder
  blocks the whole delete.
- A folder containing its own `.mcp-perm` does not count as empty.

## Tools

| Tool | Needs |
|---|---|
| `pd_get_permissions` | always available |
| `pd_list_directory` | `list` or `see` |
| `pd_stat` | `list` (folder) or `see` (file) |
| `pd_read_file` | `read` |
| `pd_create_file` | `create` |
| `pd_write_file` | `write` |
| `pd_create_folder` | `create` |
| `pd_delete` | `delete` |

There is no move or rename: moving a folder would change which rules it inherits.

## What this protects, and what it does not

- Agents cannot read, list, write or delete `.mcp-perm` files through this server.
- **The limits apply only to this server.** An agent that can also run shell commands on the same
  machine can call `proton-drive` directly and ignore them.
- **Anyone who can edit a folder can change its `.mcp-perm`**, including people you share it with,
  and a child file can grant more than its parent. Do not grant agent access above folders that
  others can write to.
- Only `/my-files` is exposed. "Shared with me", devices and photos are not.
- Another client changing Drive between a permission check and the action is not detected.

## Limitations

- Every request walks the path from `/my-files` with fresh, uncached CLI calls, so that a changed
  `.mcp-perm` takes effect immediately. Deep paths and large folders are slow.
- New and overwritten file names cannot contain `* ? [ {` (the CLI treats them as patterns).
- Proton Docs and Sheets cannot be read.

## Development

```sh
npm test
```
