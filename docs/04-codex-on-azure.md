# 4. Codex and gpt-oss-120b on Azure, without API keys

> **Question:** Can Codex CLI drive the gpt-oss-120b deployment with Microsoft Entra ID only, no API keys, and how well does the pair code?

Tested with Claude on 2026-12-12: Codex CLI 0.177.3, gpt-oss-120b version 1 on Global Standard in westus2, and a Foundry resource with keys turned off ([infra/main.bicep](../infra/main.bicep)). Codex ran in an Azure container signed in as a managed identity ([evals/codex-smoke](../evals/codex-smoke/)). Codex and Azure both change fast, so re-run the smoke test before relying on this.

**Short answer:** signing in works, coding doesn't yet. Codex gets an Entra token by running a command, and the resource refuses keys. But Azure loses many of gpt-oss-120b's tool calls, so Codex stops after a step or two. A shim that recovers the lost calls keeps the agent going for minutes, but in the first test it read the code over and over and never changed it. Testing continues.

## Signing in without keys

Codex can get its bearer token from a command, so it never needs a key. Microsoft's [Codex page](https://learn.microsoft.com/azure/foundry/openai/how-to/codex#troubleshooting) says Entra ID isn't supported, which is out of date for this version of Codex. On your own computer, after `az login`:

```toml
model = "gpt-oss-120b"
model_provider = "azure"
model_reasoning_effort = "high"
web_search = "disabled"

[model_providers.azure]
name = "Azure AI Foundry (Entra ID)"
base_url = "https://<resource>.openai.azure.com/openai/v1"
wire_api = "responses"

[model_providers.azure.auth]
command = "az"   # az.cmd on Windows
args = ["account", "get-access-token", "--resource", "https://cognitiveservices.azure.com", "--query", "accessToken", "--output", "tsv"]
refresh_interval_ms = 1800000

[features]
goals = false
multi_agent = false

[analytics]
enabled = false
```

- Codex sends the token as `Authorization: Bearer`, with no `api-key` header, and runs the command again when a request gets a 401. Checked against a mock server.
- In Azure, [bin/entra-token](../evals/codex-smoke/bin/entra-token) gets the token from the managed identity instead. The container's identity was let in on the first try.
- Use the resource's endpoint, `https://<resource>.openai.azure.com/openai/v1`. The project endpoint, `.../api/projects/<project>/openai/v1`, answered `DeploymentNotFound`.
- Callers need a data-plane role on the resource. [main.bicep](../infra/main.bicep) gives Cognitive Services OpenAI User, which can call models but can't list keys, to the agents' managed identity and to whoever deploys the template, if that's a person. Run the deployment yourself once to get the role: when Claude Code deploys from the cloud, the deployer is its service principal, which doesn't get it.
- The settings under `[features]` and `web_search` keep the tool list short for a smaller model. `[analytics]` stops Codex sending usage data to OpenAI.

Azure accepted everything else Codex sends, too: `store: false` with encrypted reasoning, `client_metadata`, `prompt_cache_key`, and its `namespace` tool type. A two-turn tool call round trip worked.

## Problem: Azure loses gpt-oss-120b's tool calls

Out of the box, Codex stopped within seconds on every task, having changed nothing. A logging proxy showed why. Azure answered the first request with a reasoning item ("First, explore repository.") followed by an empty message instead of a tool call, and Codex took the empty message as the end of the turn. There turned out to be two causes.

### 1. Calls to tools Codex doesn't offer are dropped

Replaying Codex's first request, unchanged and with one change at a time, found the cause:

| Request | Tool calls |
|---|---|
| Codex's request, 11 variants: no streaming, no reasoning summary, no namespace tool, instructions in `instructions`, simpler tool schema, one tool only, medium effort | 20 of 44 |
| The same request through Chat Completions | 3 of 12 |
| Reasoning effort low, medium, high | 2, 4 and 4 of 6 |
| Plus an instruction naming the real tools and saying there's no `repo_browser`, `container` or `python` tool | 6 of 8 (baseline that round: 3 of 8) |
| Plus tools named `repo_browser.print_tree`, `open_file` and `search`, and `container.exec` | 7 of 8, all to `repo_browser.print_tree` |

In a coding session gpt-oss-120b reaches for tools it was trained with, `repo_browser.*` above all. Codex doesn't offer them, and Azure silently drops calls to tools that aren't in the request. Retrying doesn't fix it: with a shim that only retried empty replies, every task stalled on its second step after eight empty replies in a row.

### 2. Some calls come back as reasoning text

With the trained tools offered, the first step worked on every task, and the second still came back empty six times in a row. This time the call was in the reply, but as the end of the reasoning text, with the tool's name gone:

> We see the repository: durations/\_\_init\_\_.py, tests/test_durations.py. Open durations/\_\_init\_\_.py.`{"path":"durations/__init__.py","line_start":1,"line_end":400}`

gpt-oss writes its reasoning on an *analysis* channel and function calls on a *commentary* channel. But, as the [harmony format guide](https://developers.openai.com/cookbook/articles/openai-harmony) puts it, "built-in tools will normally be triggered on the analysis channel", and the model most likely treated `repo_browser` as one of them. Azure apparently only parses the commentary channel for calls, so this one came back as reasoning text. Other agent frameworks hit similar failures with this model ([LangChain forum](https://forum.langchain.com/t/harmony-response-format-sometimes-outputted-when-using-gpt-oss-120b-as-an-agent/2554)).

### The fix

[shim/gpt_oss_shim.py](../evals/codex-smoke/shim/gpt_oss_shim.py) is a small local proxy between Codex and Azure. It does three things:

1. It adds the trained tools to each request, and rewrites calls to them as the equivalent `exec_command` shell commands (`find`, `cat -n | sed`, `grep`), which Codex runs.
2. When a reply has no call and no text, it turns a JSON object at the end of the reasoning back into a call. It guesses the tool from the argument names: `cmd` means a command, `line_start` a file to open, `depth` a tree to print.
3. It sends a reply that is still empty again, up to six times.

Either way, the model then sees its calls as `exec_command` calls with their output.

Without the shim, Codex's `developer_instructions` setting can carry the instruction from the table, which halves the misses on the first step. It was only measured on that step, and does nothing for the second problem.

## Results

Tests passing after the agent's turn, out of 23 for `t1-durations` and 5 held-out tests for the others:

| Setup | t1-durations | t2-orders | t3-todo | Commands run per task |
|---|---|---|---|---|
| Code left as it was | 0 | 2 | 1 | |
| Codex out of the box | 0 | 2 | 1 | 0–1 |
| Shim that only retries empty replies | 0 | 2 | 1 | 1 |
| Shim that also offers the trained tools | 0 | 2 | 1 | 1 |
| Shim that also recovers calls from reasoning | 0 | running | running | 10 |

With the full shim, `t1-durations` ran for four and a half minutes and $0.02. The agent listed the files, read the module and its tests, then listed and re-read them several more times without writing anything, until a reply came back empty six times in a row. Every other run so far ended within 20 seconds, for under $0.002 a task.

## What it means for the factory

Too early to tell. The sign-in setup is ready to reuse, but whether gpt-oss-120b can do the factory's routine coding through Codex depends on runs still going.

## Reproducing it

```bash
evals/codex-smoke/run-in-azure.sh
```

It needs `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP` and the `main` deployment, takes 10–30 minutes and costs a few cents. See [evals/codex-smoke/README.md](../evals/codex-smoke/README.md).
