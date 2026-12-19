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
  await assert.rejects(service.listDirectory('/drive/a'), /Permission denied/);
  await assert.rejects(service.readFile('/drive/a/x.txt'), /Permission denied/);
  await assert.rejects(service.createFile('/drive/a/y', buf('y')), /Permission denied/);
  await assert.rejects(service.writeFile('/drive/a/x.txt', buf('y')), /Permission denied/);
  await assert.rejects(service.createFolder('/drive/a/d'), /Permission denied/);
  await assert.rejects(service.delete('/drive/a/x.txt', false), /Permission denied/);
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
  assert.equal(String(await service.readFile('/drive/a/b/c/x')), 'deep');
  await assert.rejects(service.readFile('/drive/a/private/x'), /Permission denied/);
  assert.equal(String(await service.readFile('/drive/a/private/shared/x')), 'ok');
});

test('list shows folders, see shows files, and .mcp-perm is never shown', async () => {
  const tree = (allow: object) => ({ 'a/.mcp-perm': perm(allow), 'a/d/': '', 'a/f': '1' });
  const names = async (allow: object) =>
    (await setup(tree(allow)).service.listDirectory('/drive/a')).entries.map((e) => e.name);
  assert.deepEqual(await names({ list: true }), ['d']);
  assert.deepEqual(await names({ see: true }), ['f']);
  assert.deepEqual(await names({ list: true, see: true }), ['d', 'f']);
});

test('create and write are separate, and tools can be switched off', async () => {
  const { service, drive } = setup({
    'a/.mcp-perm': perm({ create: true }),
    'a/f': 'old',
    'w/.mcp-perm': perm({ write: true, create: true }, { tools: { create_folder: false } }),
    'w/f': 'old',
  });
  await service.createFile('/drive/a/new', buf('n'));
  await assert.rejects(service.writeFile('/drive/a/f', buf('n')), /Permission denied/);
  await assert.rejects(service.createFile('/drive/a/f', buf('n')), /Already exists/);
  await service.writeFile('/drive/w/f', buf('new'));
  assert.equal(String(drive.files.get('/drive/w/f')), 'new');
  await assert.rejects(service.createFolder('/drive/w/d'), /create_folder/);
});

test('an invalid .mcp-perm denies its whole subtree', async () => {
  const { service } = setup({
    '.mcp-perm': perm(all),
    'a/.mcp-perm': '{ oops',
    'a/b/.mcp-perm': perm(all),
    'a/b/x': 'x',
  });
  await assert.rejects(service.readFile('/drive/a/b/x'), (e: Error) => /Permission denied/.test(e.message) && !e.message.includes('mcp'));
  assert.deepEqual(Object.keys(await service.getPermissions('/drive/a/b')), ['path', 'permissions']);
});

test('delete modes: none, empty, recursive', async () => {
  const tree = (del: object | string) => ({
    'a/.mcp-perm': perm({ delete: del }),
    'a/empty/': '',
    'a/full/f': '1',
    'a/f': '1',
  });
  const none = setup(tree('none')).service;
  await assert.rejects(none.delete('/drive/a/f', false), /Permission denied/);
  await assert.rejects(none.delete('/drive/a/empty', false), /Permission denied/);

  const empty = setup(tree({ directories: 'empty' })).service;
  await empty.delete('/drive/a/empty', false);
  await assert.rejects(empty.delete('/drive/a/full', true), /not empty/);
  await assert.rejects(empty.delete('/drive/a/f', false), /deleting files/);

  const { service, drive } = setup(tree(recursive));
  await assert.rejects(service.delete('/drive/a/full', false), /recursive: true/);
  await service.delete('/drive/a/full', true);
  assert.equal(drive.files.has('/drive/a/full/f'), false);
});

test('a recursive delete never removes a permission file', async () => {
  const blocked = (e: Error) => /Permission denied/.test(e.message) && !e.message.includes('mcp');
  const { service, drive } = setup({
    '.mcp-perm': perm({ delete: recursive }),
    'own/.mcp-perm': perm({ delete: recursive }),
    'own/f': '1',
    'deep/x/.mcp-perm': perm({ delete: recursive }),
    'deep/x/f': '1',
    'only/.mcp-perm': perm({ delete: recursive }),
    'plain/f': '1',
  });
  for (const dir of ['own', 'deep', 'only']) {
    await assert.rejects(service.delete(`/drive/${dir}`, true), blocked);
  }
  assert.equal(drive.files.has('/drive/own/.mcp-perm'), true);
  assert.equal(drive.files.has('/drive/deep/x/.mcp-perm'), true);
  await service.delete('/drive/plain', true);
  assert.equal(drive.files.has('/drive/plain/f'), false);
});

test('recursive delete respects stricter rules anywhere inside', async () => {
  for (const strict of [{ delete: 'none' }, { delete: { files: false } }, { delete: { directories: 'empty' } }]) {
    const { service, drive } = setup({
      '.mcp-perm': perm({ delete: recursive }),
      'a/b/keep/.mcp-perm': perm(strict),
      'a/b/keep/f': '1',
    });
    await assert.rejects(service.delete('/drive/a', true), /Permission denied/);
    assert.ok(drive.files.has('/drive/a/b/keep/f'));
  }
});

test('a folder holding its own .mcp-perm is not empty', async () => {
  const { service } = setup({
    '.mcp-perm': perm({ delete: { directories: 'empty' } }),
    'a/.mcp-perm': perm({}),
  });
  await assert.rejects(service.delete('/drive/a', false), /not empty/);
});

test('agents cannot touch .mcp-perm or probe for hidden folders', async () => {
  const { service } = setup({ '.mcp-perm': perm({ ...all, delete: recursive }), 'a/.mcp-perm': perm({ list: false, see: false }), 'a/real/': '' });
  for (const call of [
    service.readFile('/drive/a/.mcp-perm'),
    service.writeFile('/drive/.mcp-perm', buf('x')),
    service.createFile('/drive/new/.mcp-perm', buf('x')),
    service.delete('/drive/a/.mcp-perm', false),
  ]) {
    await assert.rejects(call, (e: Error) => /not allowed/.test(e.message) && !e.message.includes('mcp'));
  }
  const message = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.message.replace(/real|fake/, 'X'));
  assert.equal(
    await message(service.listDirectory('/drive/a/real')),
    await message(service.listDirectory('/drive/a/fake')),
  );
});

test('size limit applies to writes', async () => {
  const { service } = setup({ '.mcp-perm': perm(all) });
  await assert.rejects(service.createFile('/drive/big', Buffer.alloc(1001)), /limit/);
});

const rules = (allow: object, entries: object) => perm(allow, { rules: entries });

test('a rule can restrict or grant a single file', async () => {
  const { service } = setup({
    '.mcp-perm': rules(
      { list: true, see: true, read: true },
      { 'a/secret': { allow: { see: false, read: false } }, 'a/todo': { allow: { write: true } } },
    ),
    'a/secret': 's',
    'a/todo': 't',
    'a/other': 'o',
  });
  assert.deepEqual((await service.listDirectory('/drive/a')).entries.map((e) => e.name), ['todo', 'other']);
  await assert.rejects(service.readFile('/drive/a/secret'), /Permission denied/);
  await assert.rejects(service.stat('/drive/a/secret'), /not visible/);
  await service.writeFile('/drive/a/todo', buf('new'));
  await assert.rejects(service.writeFile('/drive/a/other', buf('new')), /Permission denied/);
});

test('a rule opens one file in an otherwise closed folder', async () => {
  const { service } = setup({
    '.mcp-perm': rules({}, { 'a/b/x': { allow: { see: true, read: true } } }),
    'a/b/x': 'x',
    'a/b/y': 'y',
  });
  assert.equal(String(await service.readFile('/drive/a/b/x')), 'x');
  assert.deepEqual((await service.listDirectory('/drive/a/b')).entries.map((e) => e.name), ['x']);
  await assert.rejects(service.readFile('/drive/a/b/y'), /Permission denied/);
  await assert.rejects(service.listDirectory('/drive/a'), /Permission denied/);
});

test('the more specific path wins, then the closer file', async () => {
  const { service } = setup({
    '.mcp-perm': rules({ read: true }, { 'a/x': { allow: { read: false } }, 'a/y': { allow: { read: false } } }),
    'a/.mcp-perm': rules({ read: true }, { y: { allow: { read: true } } }),
    'a/x': 'x',
    'a/y': 'y',
  });
  // a's blanket grant does not undo a rule naming the file; a rule of its own does.
  await assert.rejects(service.readFile('/drive/a/x'), /Permission denied/);
  assert.equal(String(await service.readFile('/drive/a/y')), 'y');
});

test('a folder rule covers its subtree, and tools can be set per path', async () => {
  const { service } = setup({
    '.mcp-perm': rules({ list: true, see: true, read: true }, {
      'p': { allow: { list: false, see: false, read: false } },
      'f': { tools: { read_file: false } },
    }),
    'p/deep/x': 'x',
    f: '1',
  });
  await assert.rejects(service.readFile('/drive/p/deep/x'), /Permission denied/);
  await assert.rejects(service.readFile('/drive/f'), /read_file tool/);
  assert.deepEqual((await service.listDirectory('/drive')).entries.map((e) => e.name), ['f']);
  const message = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.message);
  const hidden = await message(service.listDirectory('/drive/p'));
  const { service: without } = setup({ '.mcp-perm': rules({ list: true }, { p: { allow: { list: false } } }) });
  assert.equal(await message(without.listDirectory('/drive/p')), hidden);
});

test('rules apply to paths that do not exist yet', async () => {
  const { service } = setup({ '.mcp-perm': rules({}, { 'inbox/log': { allow: { create: true } } }), 'inbox/': '' });
  await assert.rejects(service.createFile('/drive/inbox/other', buf('1')), /Permission denied/);
  await service.createFile('/drive/inbox/log', buf('1'));
  assert.equal((await service.getPermissions('/drive/inbox/log')).permissions.create, true);
});

test('a protected file blocks a recursive delete and cannot be deleted', async () => {
  const { service, drive } = setup({
    '.mcp-perm': rules({ delete: recursive }, { 'a/b/keep': { allow: { delete: 'none' } } }),
    'a/b/keep': '1',
    'a/b/other': '1',
  });
  for (const path of ['/drive/a', '/drive/a/b', '/drive/a/b/keep']) {
    await assert.rejects(service.delete(path, true), /Permission denied/);
  }
  await service.delete('/drive/a/b/other', false);
  assert.ok(drive.files.has('/drive/a/b/keep'));
});

test('a rule can allow deleting one particular folder', async () => {
  const { service } = setup({ '.mcp-perm': rules({}, { tmp: { allow: { delete: recursive } } }), 'tmp/x': '1', 'y': '1' });
  await assert.rejects(service.delete('/drive/y', false), /Permission denied/);
  await service.delete('/drive/tmp', true);
});
