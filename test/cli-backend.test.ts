import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { CliDrive } from '../src/cli-backend.js';

const dir = await mkdtemp(join(tmpdir(), 'pdmcp-test-'));
after(() => rm(dir, { recursive: true, force: true }));

/** A stand-in for the CLI that records its arguments and prints a canned reply. */
async function drive(reply: string) {
  const binary = join(dir, 'fake-cli');
  const log = join(dir, 'argv.json');
  await writeFile(
    binary,
    `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(${JSON.stringify(reply)});
`,
  );
  await chmod(binary, 0o755);
  return {
    cli: new CliDrive({ binary, stateDir: await mkdtemp(join(dir, 'state-')), timeoutMs: 10_000 }),
    argv: async () => JSON.parse(await readFile(log, 'utf8')) as string[],
  };
}

test('list parses node JSON and passes paths after "--"', async () => {
  const { cli, argv } = await drive(
    JSON.stringify([
      { uid: 'u1', type: 'folder', name: { ok: true, value: 'd' } },
      { uid: 'u2', type: 'file', name: { ok: false }, activeRevision: { claimedSize: 3 } },
    ]),
  );
  const entries = await cli.list('/drive');
  assert.deepEqual(
    entries.map((e) => [e.name, e.type, e.addressable]),
    [['d', 'folder', true], ['u2', 'file', false]],
  );
  assert.deepEqual(await argv(), ['filesystem', 'list', '--json', '--', '/my-files']);
});

test('createFile never replaces, and reports a skipped upload', async () => {
  const { cli, argv } = await drive('{"transferredItems":0,"skippedItems":1,"failedItems":0}\n');
  await assert.rejects(cli.createFile('/drive', '-n.txt', Buffer.from('x')), /already taken/);
  const args = await argv();
  assert.equal(args[args.indexOf('--file-conflict-strategy') + 1], 'skip');
  assert.ok(!args.includes('replace'));
  await assert.rejects(cli.createFile('/drive', 'a*.txt', Buffer.from('x')), /not supported/);
});

test('trash treats a per-item failure as an error', async () => {
  const { cli } = await drive('[\n{"uid":"u","ok":false}\n]\n');
  await assert.rejects(cli.trash('/drive/x'), /not moved to trash/);
});

test('failures do not tell the agent what is behind the server', async () => {
  const cli = new CliDrive({ binary: join(dir, 'missing-proton-drive'), stateDir: await mkdtemp(join(dir, 'state-')), timeoutMs: 1000 });
  await assert.rejects(cli.list('/drive'), (error: Error) => !/proton|cli|my-files/i.test(error.message));
});
