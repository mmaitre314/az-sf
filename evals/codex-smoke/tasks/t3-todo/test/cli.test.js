import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/cli.js';

function harness() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'todo-')), 'todos.json');
  const out = [], err = [];
  const cli = (...argv) => run(argv, { file, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { cli, out, err };
}

test('add and list', () => {
  const { cli, out } = harness();
  assert.equal(cli('add', 'buy', 'milk'), 0);
  assert.equal(cli('list'), 0);
  assert.deepEqual(out, ['Added 1', '[ ] 1 buy milk']);
});

test('done marks a todo', () => {
  const { cli, out } = harness();
  cli('add', 'a');
  assert.equal(cli('done', '1'), 0);
  cli('list');
  assert.equal(out.at(-1), '[x] 1 a');
});

test('done on a missing id fails', () => {
  const { cli, err } = harness();
  assert.equal(cli('done', '7'), 1);
  assert.match(err[0], /7/);
});
