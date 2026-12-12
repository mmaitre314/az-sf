import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/cli.js';

function harness() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'todo-acc-')), 'todos.json');
  const out = [], err = [];
  const cli = (...argv) => run(argv, { file, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { cli, out, err, file };
}

test('list --json prints one JSON array of the todos', () => {
  const { cli, out } = harness();
  cli('add', 'a'); cli('add', 'b'); cli('done', '2');
  out.length = 0;
  assert.equal(cli('list', '--json'), 0);
  const parsed = JSON.parse(out.join('\n'));
  assert.deepEqual(parsed, [{ id: 1, text: 'a', done: false }, { id: 2, text: 'b', done: true }]);
});

test('list --json on an empty list prints []', () => {
  const { cli, out } = harness();
  assert.equal(cli('list', '--json'), 0);
  assert.deepEqual(JSON.parse(out.join('\n')), []);
});

test('remove deletes the todo and confirms', () => {
  const { cli, out } = harness();
  cli('add', 'a'); cli('add', 'b');
  out.length = 0;
  assert.equal(cli('remove', '1'), 0);
  assert.deepEqual(out, ['Removed 1']);
  out.length = 0;
  cli('list');
  assert.deepEqual(out, ['[ ] 2 b']);
});

test('remove on a missing id fails with the id on stderr', () => {
  const { cli, out, err } = harness();
  cli('add', 'a');
  out.length = 0;
  assert.equal(cli('remove', '99'), 1);
  assert.match(err.join('\n'), /99/);
  assert.deepEqual(out, []);
});

test('ids are not reused after remove', () => {
  const { cli, out } = harness();
  cli('add', 'a'); cli('add', 'b'); cli('add', 'c'); cli('remove', '2');
  out.length = 0;
  cli('add', 'd');
  assert.deepEqual(out, ['Added 4']);
});
