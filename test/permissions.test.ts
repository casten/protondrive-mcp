import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { parsePath } from '../src/paths.js';
import { applyPatch, denyAll, parsePermFile } from '../src/permissions.js';

const perm = (body: object) => parsePermFile(JSON.stringify({ version: 1, ...body }));

test('child overrides only the keys it names', () => {
  const parent = applyPatch(denyAll(), perm({ allow: { read: true, delete: { files: true, directories: 'empty' } } }));
  const child = applyPatch(parent, perm({ allow: { read: false, delete: { directories: 'recursive' } } }));
  assert.equal(child.read, false);
  assert.deepEqual(child.delete, { files: true, directories: 'recursive' });
});

test('inherit: false starts from deny-all, and "none" turns off all deletion', () => {
  const parent = applyPatch(denyAll(), perm({ allow: { read: true, delete: { files: true } }, tools: { stat: false } }));
  const reset = applyPatch(parent, perm({ inherit: false, allow: { list: true } }));
  assert.deepEqual([reset.read, reset.list, reset.tools], [false, true, {}]);
  assert.deepEqual(applyPatch(parent, perm({ allow: { delete: 'none' } })).delete, { files: false, directories: 'none' });
});

test('typos and bad values are rejected', () => {
  for (const bad of [
    'nope',
    '{"allow":{}}',
    '{"version":1,"alow":{}}',
    '{"version":1,"allow":{"raed":true}}',
    '{"version":1,"allow":{"read":"false"}}',
    '{"version":1,"allow":{"delete":{"directories":"all"}}}',
    '{"version":1,"tools":{"read":false}}',
  ]) {
    assert.throws(() => parsePermFile(bad), bad);
  }
});

test('rule paths that could never match are rejected', () => {
  for (const key of ['', '/a', 'a//b', '../a', 'a/.mcp-perm']) {
    assert.throws(() => perm({ rules: { [key]: {} } }), key);
  }
  assert.throws(() => perm({ rules: { a: {}, 'a/': {} } }), /twice/);
  assert.throws(() => perm({ rules: { a: { alow: {} } } }), /unknown key/);
  assert.throws(() => perm({ rules: { a: { rules: {} } } }), /unknown key/);
});

test('the shipped example parses', () => {
  parsePermFile(readFileSync('examples/.mcp-perm', 'utf8'));
});

test('paths that could escape their folder are rejected', () => {
  const uid = `${'a'.repeat(22)}~${'b'.repeat(22)}`;
  for (const bad of [
    'drive/a',
    '/driveX/a',
    '/trash/a',
    '/drive//a',
    '/drive/a/../b',
    '/drive/a\\/b',
    `/drive/${uid}`,
    '/drive/a/.mcp-perm',
    '/drive/a/.MCP-PERM',
  ]) {
    assert.throws(() => parsePath(bad), bad);
  }
  assert.deepEqual(parsePath('/drive/a b/c.txt/'), ['a b', 'c.txt']);
});
