import { load, save, nextId } from './store.js';

const USAGE = 'Usage: todo <add|list|done> ...';

export function run(argv, { file, out = console.log, err = console.error } = {}) {
  const [cmd, ...rest] = argv;
  const todos = load(file);
  switch (cmd) {
    case 'add': {
      const text = rest.join(' ').trim();
      if (!text) { err('Usage: todo add <text>'); return 1; }
      const todo = { id: nextId(todos), text, done: false };
      todos.push(todo);
      save(file, todos);
      out(`Added ${todo.id}`);
      return 0;
    }
    case 'list': {
      for (const t of todos) out(`${t.done ? '[x]' : '[ ]'} ${t.id} ${t.text}`);
      return 0;
    }
    case 'done': {
      const id = Number(rest[0]);
      const todo = todos.find((t) => t.id === id);
      if (!todo) { err(`No todo ${rest[0]}`); return 1; }
      todo.done = true;
      save(file, todos);
      out(`Done ${id}`);
      return 0;
    }
    default:
      err(USAGE);
      return 1;
  }
}
