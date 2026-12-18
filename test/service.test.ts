import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Service } from '../src/service.js';
import { FakeDrive } from './fake-drive.js';

const perm = (allow: object, extra: object = {}) => ({ version: 1, allow, ...extra });
const all = { list: true, see: true, read: true, create: true, write: true };
const recursive = { files: true, directories: 'recursive' };
const setup = (tree: Record<string, string | object>) => {
  const drive = new FakeDrive(tree);
  return { drive, service: new Service(drive, 1000) };
};
const buf = (s: string) => Buffer.from(s);

test('nothing is allowed without a .mcp-perm', async () => {
  const { service } = setup({ 'a/x.txt': 'x' });
  await assert.rejects(service.listDirectory('/my-files/a'), /Permission denied/);
  await assert.rejects(service.readFile('/my-files/a/x.txt'), /Permission denied/);
  await assert.rejects(service.createFile('/my-files/a/y', buf('y')), /Permission denied/);
  await assert.rejects(service.writeFile('/my-files/a/x.txt', buf('y')), /Permission denied/);
  await assert.rejects(service.createFolder('/my-files/a/d'), /Permission denied/);
  await assert.rejects(service.delete('/my-files/a/x.txt', false), /Permission denied/);
});

test('rights inherit downward and children override in both directions', async () => {
  const { service } = setup({
    'a/.mcp-perm': perm({ read: true }),
    'a/b/c/x': 'deep',
    'a/private/.mcp-perm': perm({ read: false }),
    'a/private/x': 'secret',
    'a/private/shared/.mcp-perm': perm({ read: true }),
    'a/private/shared/x': 'ok',
  });
  assert.equal(String(await service.readFile('/my-files/a/b/c/x')), 'deep');
  await assert.rejects(service.readFile('/my-files/a/private/x'), /Permission denied/);
  assert.equal(String(await service.readFile('/my-files/a/private/shared/x')), 'ok');
});

test('list shows folders, see shows files, and .mcp-perm is never shown', async () => {
  const tree = (allow: object) => ({ 'a/.mcp-perm': perm(allow), 'a/d/': '', 'a/f': '1' });
  const names = async (allow: object) =>
    (await setup(tree(allow)).service.listDirectory('/my-files/a')).entries.map((e) => e.name);
  assert.deepEqual(await names({ list: true }), ['d']);
  assert.deepEqual(await names({ see: true }), ['f']);
  assert.deepEqual(await names({ list: true, see: true }), ['d', 'f']);
});

test('create and write are separate, and tools can be switched off', async () => {
  const { service, drive } = setup({
    'a/.mcp-perm': perm({ create: true }),
    'a/f': 'old',
    'w/.mcp-perm': perm({ write: true, create: true }, { tools: { pd_create_folder: false } }),
    'w/f': 'old',
  });
  await service.createFile('/my-files/a/new', buf('n'));
  await assert.rejects(service.writeFile('/my-files/a/f', buf('n')), /Permission denied/);
  await assert.rejects(service.createFile('/my-files/a/f', buf('n')), /Already exists/);
  await service.writeFile('/my-files/w/f', buf('new'));
  assert.equal(String(drive.files.get('/my-files/w/f')), 'new');
  await assert.rejects(service.createFolder('/my-files/w/d'), /pd_create_folder/);
});

test('an invalid .mcp-perm denies its whole subtree', async () => {
  const { service } = setup({
    '.mcp-perm': perm(all),
    'a/.mcp-perm': '{ oops',
    'a/b/.mcp-perm': perm(all),
    'a/b/x': 'x',
  });
  await assert.rejects(service.readFile('/my-files/a/b/x'), /Invalid .*a\/\.mcp-perm/);
});

test('delete modes: none, empty, recursive', async () => {
  const tree = (del: object | string) => ({
    'a/.mcp-perm': perm({ delete: del }),
    'a/empty/': '',
    'a/full/f': '1',
    'a/f': '1',
  });
  const none = setup(tree('none')).service;
  await assert.rejects(none.delete('/my-files/a/f', false), /Permission denied/);
  await assert.rejects(none.delete('/my-files/a/empty', false), /Permission denied/);

  const empty = setup(tree({ directories: 'empty' })).service;
  await empty.delete('/my-files/a/empty', false);
  await assert.rejects(empty.delete('/my-files/a/full', true), /not empty/);
  await assert.rejects(empty.delete('/my-files/a/f', false), /deleting files/);

  const { service, drive } = setup(tree(recursive));
  await assert.rejects(service.delete('/my-files/a/full', false), /recursive: true/);
  await service.delete('/my-files/a/full', true);
  assert.equal(drive.files.has('/my-files/a/full/f'), false);
});

test('recursive delete respects stricter rules anywhere inside', async () => {
  for (const strict of [{ delete: 'none' }, { delete: { files: false } }, { delete: { directories: 'empty' } }]) {
    const { service, drive } = setup({
      '.mcp-perm': perm({ delete: recursive }),
      'a/b/keep/.mcp-perm': perm(strict),
      'a/b/keep/f': '1',
    });
    await assert.rejects(service.delete('/my-files/a', true), /Permission denied/);
    assert.ok(drive.files.has('/my-files/a/b/keep/f'));
  }
});

test('a folder holding its own .mcp-perm is not empty', async () => {
  const { service } = setup({
    '.mcp-perm': perm({ delete: { directories: 'empty' } }),
    'a/.mcp-perm': perm({}),
  });
  await assert.rejects(service.delete('/my-files/a', false), /not empty/);
});

test('agents cannot touch .mcp-perm or probe for hidden folders', async () => {
  const { service } = setup({ '.mcp-perm': perm({ ...all, delete: recursive }), 'a/.mcp-perm': perm({ list: false, see: false }), 'a/real/': '' });
  for (const call of [
    service.readFile('/my-files/a/.mcp-perm'),
    service.writeFile('/my-files/.mcp-perm', buf('x')),
    service.createFile('/my-files/new/.mcp-perm', buf('x')),
    service.delete('/my-files/a/.mcp-perm', false),
  ]) {
    await assert.rejects(call, /not accessible/);
  }
  const message = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.message.replace(/real|fake/, 'X'));
  assert.equal(
    await message(service.listDirectory('/my-files/a/real')),
    await message(service.listDirectory('/my-files/a/fake')),
  );
});

test('size limit applies to writes', async () => {
  const { service } = setup({ '.mcp-perm': perm(all) });
  await assert.rejects(service.createFile('/my-files/big', Buffer.alloc(1001)), /limit/);
});
