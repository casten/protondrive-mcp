<p align="center">
  <img src="assets/logo.svg" width="180" alt="A pug in sunglasses and a suit standing guard in front of a manila folder">
</p>

# protondrive-mcp

An [MCP](https://modelcontextprotocol.io) server that lets an agent work with files in Proton Drive,
limited per folder by `.mcp-perm` files. Unofficial; not affiliated with Proton.

It drives the official [Proton Drive CLI](https://proton.me/download/drive/cli/index.html), which
handles sign-in and encryption. This server never sees your password.

> **Status:** built against the CLI's published source (0.9.0 era). Unit tests use a stand-in CLI.
> On a real Proton account, listing folders and applying a `.mcp-perm` have been checked. Reading,
> creating, writing, creating folders and deleting have not. Try those on a scratch folder first.

## Purpose

This gives agents an MCP interface to Proton Drive, with an extra layer of protection in case the
agent misbehaves. Common uses:

- Letting the agent only read
- Not letting the agent delete files
- Hiding sensitive files from the agent

An agent can still bypass these protections and use the Proton Drive CLI directly. Using this server
increases safety quite a bit, but it is a safeguard, not a guarantee. See
[Keeping the agent from going around the server](#keeping-the-agent-from-going-around-the-server)
for how to close that gap.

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
   claude mcp add files -- node /absolute/path/to/protondrive-mcp/dist/src/index.js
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
    "create_folder": false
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
by default but still need the matching right. Names: `list_directory`, `stat`, `read_file`,
`create_file`, `write_file`, `create_folder`, `delete`.

### Inheritance

Starting from nothing allowed, each `.mcp-perm` from `/drive` down to the folder is applied in
turn. A child overrides only the keys it names, and can grant as well as restrict.
`"inherit": false` discards everything inherited and starts again from nothing.

```
/drive                      no .mcp-perm      nothing allowed
/drive/Agent                list, see, read
/drive/Agent/inbox          create            list, see, read, create
/drive/Agent/private        read: false       list, see
/drive/Agent/sandbox        inherit: false    only what this file grants
```

An invalid file (bad JSON, unknown key, wrong type) denies everything in its folder **and below**,
so a typo never widens access. Agents only see "Permission denied"; the reason is written to the
server's log (run `claude --debug`). The file name must be exactly `.mcp-perm`; anything else is ignored.

### Rules for single files and paths

`rules` sets rights on particular items below the folder, without putting a file in each one:

```json
{
  "version": 1,
  "allow": { "list": true, "see": true, "read": true },
  "rules": {
    "todo.txt": { "allow": { "write": true } },
    "Reports/final.pdf": { "allow": { "see": false, "read": false } },
    "Projects/private": { "inherit": false }
  }
}
```

- A key is a path relative to the folder holding the `.mcp-perm`, with no leading slash. Names match
  exactly, including case. There are no wildcards.
- A rule takes `allow`, `tools` and `inherit`, with the same meaning as above.
- A rule on a folder covers everything below it. A rule may name something that does not exist yet.
- **The more specific path wins.** A rule naming `Reports/final.pdf` still applies when
  `Reports/.mcp-perm` grants `read` to the whole folder.
- **For the same item, the closer file wins:** a `.mcp-perm` deeper down can override a rule from
  above by naming the same item, and a folder's own `.mcp-perm` overrides rules naming that folder.
  `"inherit": false` in a folder does not cancel rules from above that name items inside it.
- On a file or folder, the rule decides `read`, `write`, `see`, `create` and deletion for that item,
  even where the folder's own setting differs.
- Rules follow names, not files. **Renaming or moving an item in Drive detaches its rule.** To protect
  a set of files robustly, put them in a folder that denies by default.

### Deletion

- Deleting moves to the Proton Drive **trash**. There is no permanent delete or empty-trash tool.
- A file needs `delete.files`, from its folder or a rule naming it.
- A folder needs `delete.directories` both from above (its parent, or a rule naming it) and from its
  own `.mcp-perm`, if it has one.
- A non-empty folder needs `"recursive"` on both, plus `recursive: true` in the call. Every folder
  inside must also allow it, and `delete.files` wherever there are files. One protected subfolder
  blocks the whole delete.
- A folder containing a `.mcp-perm`, at any depth, cannot be deleted through the server, so a
  recursive delete can never remove one. Delete such folders in Proton Drive itself.

## Tools

| Tool | Needs |
|---|---|
| `get_permissions` | always available |
| `list_directory` | `list` or `see` |
| `stat` | `list` (folder) or `see` (file) |
| `read_file` | `read` |
| `create_file` | `create` |
| `write_file` | `write` |
| `create_folder` | `create` |
| `delete` | `delete` |

There is no move or rename: moving a folder would change which rules it inherits.

## What this protects, and what it does not

- Agents cannot read, list, write or delete `.mcp-perm` files through this server, and its listings
  and errors do not mention them.
- **The limits apply only to this server.** An agent that can also run shell commands on the same
  machine can call `proton-drive` directly and ignore them.
- **Anyone who can edit a folder can change its `.mcp-perm`**, including people you share it with,
  and a child file can grant more than its parent. Do not grant agent access above folders that
  others can write to.
- Only My files is exposed, shown to agents as `/drive`. "Shared with me", devices and photos are not.
- Another client changing Drive between a permission check and the action is not detected.

## Keeping the agent from going around the server

Tool names, paths and error messages do not mention Proton, so an agent has little reason to look
for another route. **This is not a security boundary.** An agent with a shell can still find the CLI
in the MCP client's configuration or the process list.

To actually prevent it, the agent must not be able to reach the Proton session. One way, on Linux
(not yet tested):

1. Create a separate user, and sign in to the Proton CLI as that user with
   `PROTON_DRIVE_CREDENTIALS_STORE=pass`.
2. Write a root-owned launcher script that sets the environment and starts this server from a
   root-owned install directory.
3. Allow your user to run only that script as the new user, with a `sudoers` rule.
4. Register `sudo -n -u <user> /path/to/launcher` as the MCP command.

The agent can then use the tools, but cannot read the session or edit the server. This holds only if
the agent's account has no other way to become root or that user.

## Limitations

- Every request walks the path from `/drive` with fresh, uncached CLI calls, so that a changed
  `.mcp-perm` takes effect immediately. Deep paths and large folders are slow.
- New and overwritten file names cannot contain `* ? [ {` (the CLI treats them as patterns).
- Proton Docs and Sheets cannot be read.

## Development

```sh
npm test
```

## License

[MIT](LICENSE)
