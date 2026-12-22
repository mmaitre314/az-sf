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
evals/run-in-azure.sh codex-smoke
```

[The script](../run-in-azure.sh) starts a container from [infra/agent-run.bicep](../../infra/agent-run.bicep) with this folder and [factory/](../../factory) in it, waits for [run.sh](run.sh) to finish, prints the log, and deletes the container and its deployment record. It uses the Azure CLI when it's installed, and plain `curl` otherwise, as in the Claude Code cloud environment. A run takes about 4 minutes and costs about 5 cents, container included.

Settings go in a `run.env` file next to `run.sh`:

- `ONLY="t2-orders"`: run some of the tasks.
- `SHIM=`: turn off the shim (see below), to see Codex fail without it.
- `SHIM_ATTEMPTS=6`: how many times the shim sends a request whose reply comes back empty.
- `DEBUG=1`: after each task, print what the model wrote in each reply, control tokens included. Without the shim, print a digest of the requests and responses between Codex and Azure instead.
- `MEMORY=1`: before the tasks, check whether the model gets its own reasoning back between tool calls, through Chat Completions as the shim asks, and through the Responses API, with [probes/memory.py](probes/memory.py). `ONLY=none` runs the probes alone.

## How the pieces fit

- [factory/bin/entra-token](../../factory/bin/entra-token) gets a token for `https://cognitiveservices.azure.com` from the container's managed identity. Codex runs it through the `auth` table in [factory/codex-config.toml](../../factory/codex-config.toml), so it never sees a key.
- [factory/gpt_oss_shim.py](../../factory/gpt_oss_shim.py) sits between Codex and Azure. Codex speaks the Responses API to it. It asks Azure through Chat Completions, which can list every token the model wrote, and reads the model's tool calls and reasoning from those: Azure's own parser drops both. [docs/04](../../docs/04-codex-on-azure.md) has the whole story. The script prints what the shim did after each task.
- [debug/](debug/) has the logging proxy and the digest used to find those problems, for runs without the shim.
- After each task, [factory/telemetry.py](../../factory/telemetry.py) records the run, and each model call from the shim's log, in the factory's Log Analytics workspace ([infra/telemetry.bicep](../../infra/telemetry.bicep)). `RESULT` lines and the `FactoryRuns_CL` table give each task the same outcome: `passed`, `failed`, `no_change` or `timeout`.

The task sources and tests are this repo's own and fall under its MIT license.
