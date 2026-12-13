# Codex smoke test

Three small coding tasks for checking how well an agent and a model work together, run in an Azure container that signs in with Microsoft Entra ID. No API keys anywhere. Results and findings are in [docs/04](../../docs/04-codex-on-azure.md).

| Task | Kind | The agent gets | Graded by |
|---|---|---|---|
| `t1-durations` | Implement a Python function from its docstring | 23 failing tests | the same tests, which it mustn't change |
| `t2-orders` | Fix a Python pricing bug from a customer's report | the report and 3 passing tests | 5 held-out tests |
| `t3-todo` | Add two commands to a Node.js CLI, with tests | a feature request and 3 passing tests | 5 held-out tests |

The prompts are in [prompts/](prompts/), and the held-out tests in [hidden/](hidden/). The script moves the held-out tests out of the agent's reach before it starts.

## Running it

Deploy [infra/main.bicep](../../infra/main.bicep) first: it creates the agents' managed identity and lets it call the models. Then:

```bash
evals/codex-smoke/run-in-azure.sh
```

The script starts a container from [infra/agent-run.bicep](../../infra/agent-run.bicep) with this folder and [factory/](../../factory) in it, waits for [run.sh](run.sh) to finish, prints the log, and deletes the container and its deployment record. It uses the Azure CLI when it's installed, and plain `curl` otherwise, as in the Claude Code cloud environment. A run takes about 10 minutes and costs about 15 cents, container included.

Settings go in a `run.env` file next to `run.sh`:

- `ONLY="t2-orders"`: run some of the tasks.
- `SHIM=`: turn off the shim (see below), to see Codex fail without it.
- `SHIM_ATTEMPTS=6`: how many times the shim sends a request whose reply comes back empty.
- `DEBUG=1`: log every request and response between Codex and Azure, without headers, and print a digest after each task, with the end of the reasoning text of each reply that came back empty.
- `MEMORY=1`: before the tasks, check whether the model gets its own reasoning back between tool calls, with [probes/memory.py](probes/memory.py). `ONLY=none` runs the probes alone.

## How the pieces fit

- [factory/bin/entra-token](../../factory/bin/entra-token) gets a token for `https://cognitiveservices.azure.com` from the container's managed identity. Codex runs it through the `auth` table in [factory/codex-config.toml](../../factory/codex-config.toml), so it never sees a key.
- [factory/gpt_oss_shim.py](../../factory/gpt_oss_shim.py) sits between Codex and Azure and works around two ways Azure loses gpt-oss-120b's tool calls, each of which leaves an empty reply that makes Codex stop:
  - In coding sessions the model calls tools it was trained with, `repo_browser.print_tree`, `open_file`, `search` and `container.exec`, which Codex doesn't offer, and Azure drops calls to tools that aren't in the request. The shim adds those tools to every request and rewrites calls to them as the equivalent `exec_command` shell commands.
  - Some calls come back as the end of the model's reasoning text, with the tool's name lost. The shim turns that trailing JSON back into a call, guessing the tool from the argument names: `cmd` means a command, `line_start` a file to open, `depth` a tree to print, and so on.

  A reply that still comes back empty is sent again. The shim's log counts each kind of fix, and the script prints the counts after each task.
- [debug/](debug/) has the logging proxy and digest used to find those problems. With `DEBUG=1` and the shim both on, the shim's requests go through the logging proxy, so the digest shows every try.
- After each task, [factory/telemetry.py](../../factory/telemetry.py) records the run, and each model call from the shim's log, in the factory's Log Analytics workspace ([infra/telemetry.bicep](../../infra/telemetry.bicep)). `RESULT` lines and the `FactoryRuns_CL` table give each task the same outcome: `passed`, `failed`, `no_change` or `timeout`.

The task sources and tests are this repo's own and fall under its MIT license.
