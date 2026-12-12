# 4. Codex and gpt-oss-120b on Azure, without API keys

> **Question:** Can Codex CLI drive the gpt-oss-120b deployment with Microsoft Entra ID only, no API keys, and how well does the pair code?

Tested with Claude on 2026-12-12: Codex CLI 0.177.3, gpt-oss-120b version 1 on Global Standard in westus2, and a Foundry resource with keys turned off ([infra/main.bicep](../infra/main.bicep)). Codex ran in an Azure container signed in as a managed identity ([evals/codex-smoke](../evals/codex-smoke/)). Codex and Azure both change fast, so re-run the smoke test before relying on this.

**Short answer:** yes, with a shim. Codex signs in with Entra ID, and the resource refuses keys. Out of the box it can't code here: Azure loses most of gpt-oss-120b's tool calls, and doesn't give the model back its reasoning between steps. With a small local proxy that recovers the lost calls, the pair got all three small tasks right in both of two runs, in 1 to 4.5 minutes and for under 10 cents each, and most of the code was ready to merge. The proxy works around how Azure serves the model, so it's fragile, and longer tasks will suffer from the lost reasoning.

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

Azure accepted everything else Codex sends, too: `store: false` with encrypted reasoning, `client_metadata`, `prompt_cache_key`, and its `namespace` tool type. A two-turn tool call round trip worked, though, as problem 3 below shows, the model never sees the reasoning sent back.

## Problem: Azure loses gpt-oss-120b's tool calls, and its reasoning

Out of the box, Codex stopped within seconds on every task, having changed nothing. A logging proxy showed why. Azure answered the first request with a reasoning item ("First, explore repository.") followed by an empty message instead of a tool call, and Codex took the empty message as the end of the turn. Working through it turned up three separate problems.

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

The same goes for editing. Codex used to offer gpt-oss a JSON `apply_patch` tool, but version 0.177.3 offers this model none, only `exec_command` and a few others. Every time the agent got as far as an edit, its reasoning ended at "Now apply patch." and the reply came back empty: the call to the missing tool was dropped.

### 2. Some calls come back as reasoning text

With the trained tools offered, the first step worked on every task, and the second still came back empty six times in a row. This time the call was in the reply, but as the end of the reasoning text, with the tool's name gone:

> We see the repository: durations/\_\_init\_\_.py, tests/test_durations.py. Open durations/\_\_init\_\_.py.`{"path":"durations/__init__.py","line_start":1,"line_end":400}`

gpt-oss writes its reasoning on an *analysis* channel and function calls on a *commentary* channel. But, as the [harmony format guide](https://developers.openai.com/cookbook/articles/openai-harmony) puts it, "built-in tools will normally be triggered on the analysis channel", and the model most likely treated `repo_browser` as one of them. Azure apparently only parses the commentary channel for calls, so this one came back as reasoning text. After each task's first step almost every call went this way: 26 of the 29 calls in one run of the three tasks. Other agent frameworks hit similar failures with this model ([LangChain forum](https://forum.langchain.com/t/harmony-response-format-sometimes-outputted-when-using-gpt-oss-120b-as-an-agent/2554)).

### 3. The model doesn't get its reasoning back

With calls flowing, the agent ran 10 or 11 commands per task, but restarted its reasoning at every step ("We need to implement parse_duration...") and re-read the same files. gpt-oss is meant to see its earlier reasoning until it gives its final answer. Codex sends the reasoning back as encrypted items, as the Responses API asks when nothing is stored on the server.

[probes/memory.py](../evals/codex-smoke/probes/memory.py) checks whether that works. The model picks a secret number in its reasoning, calls a tool, then states the number. It never matched, in 6 usable trials: Azure accepts the encrypted items, and a summary-only form, but the model doesn't see them. Plain reasoning text is refused with a 400. So on Azure gpt-oss-120b plans from scratch after every tool call, and no request format tried changes that.

### The shim

[shim/gpt_oss_shim.py](../evals/codex-smoke/shim/gpt_oss_shim.py) is a small local proxy between Codex and Azure, for the first two problems. It does three things:

1. It adds the trained tools to each request, `apply_patch` included, and rewrites calls to them as `exec_command` calls. Reads become `find`, `cat -n | sed` or `grep`. Edits become an `apply_patch` heredoc, which Codex spots and applies itself.
2. When a reply has no call and no text, it turns a JSON object or a patch at the end of the reasoning back into a call. It guesses the tool from the argument names: `cmd` means a command, `line_start` a file to open, `depth` a tree to print, `input` a patch.
3. It sends a reply that is still empty again, up to six times.

Either way, the model then sees its calls as `exec_command` calls with their output. Nothing in the shim can fix the third problem.

Without the shim, Codex's `developer_instructions` setting can carry the instruction from the table, which halves the misses on the first step. It was only measured on that step, and does nothing for the other problems.

## Results

Tests passing after the agent's turn, out of 23 for `t1-durations` and 5 held-out tests for the others:

| Setup | t1-durations | t2-orders | t3-todo | Commands run per task |
|---|---|---|---|---|
| Code left as it was | 0 | 2 | 1 | |
| Codex out of the box | 0 | 2 | 1 | 0–1 |
| Shim that only retries empty replies | 0 | 2 | 1 | 1 |
| Shim that also offers the trained tools | 0 | 2 | 1 | 1 |
| Shim that also recovers calls from reasoning | 0 | 2 | 1 | 10–11 |
| The full shim, which also offers `apply_patch`: two runs | **23**, **23** | **5**, **5** | **5**, **5** | 4–31 |

With the full shim, in the two runs:

| Task | Time | Requests to Azure | Cost |
|---|---|---|---|
| t1-durations | 1.5 and 3.3 min | 14 and 37 | $0.007 and $0.033 |
| t2-orders | 4.3 and 1.2 min | 47 and 21 | $0.061 and $0.018 |
| t3-todo | 1.6 and 1.3 min | 20 and 13 | $0.021 and $0.017 |

The costs count the tokens of the replies Codex used, at $0.15 per million input tokens and $0.60 per million output. The shim's retries are billed too: it sent 152 requests for the 99 replies Codex used, so the real cost is up to half as much again.

The code, reviewed as pull requests:

- **t1-durations:** correct both times, but each time it would need a tidy-up. It rewrote the docstring unasked, imported `re` inside the function, and kept branches it says can't be reached. The second time it also left behind a debugging `conftest.py` that prints `sys.path` on every test run. The first time, its last step, running the tests, was lost to six empty replies, so it stopped without running them or summarizing.
- **t2-orders:** a minimal fix for both bugs, a regression test with the customer's numbers, and a clear summary, both times. The first time it ran `pytest` instead of `python3 -m pytest` as asked, and added a `conftest.py` to work around the import error that caused. The second fix was ready to merge.
- **t3-todo:** clean both times, in the style of the existing commands, with three focused tests. Nothing to change but some chatty comments.

The agent read the same files again and again on every task, which is what problem 3 predicts: it doesn't remember having read them.

## What it means for the factory

- **gpt-oss-120b can do small, well-specified coding tasks through Codex**, for a few cents each, but only with the shim. The shim works around how Azure serves the model, so a Codex or Azure update can break it: re-run the smoke test after upgrading either.
- **Longer tasks will struggle.** The model plans from scratch after every tool call, so it spends tokens re-reading, and the longer a task, the more steps it has to get right without its earlier thinking.
- **Single calls without tools avoid all three problems.** Reviews, summaries and triage, which note 03 already gives this model, don't depend on any of this.
- The sign-in setup carries over to any model on the Foundry resource, with or without the shim.

## Reproducing it

```bash
evals/codex-smoke/run-in-azure.sh
```

It needs `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP` and the `main` deployment, takes about 10 minutes and costs about 15 cents, container included. See [evals/codex-smoke/README.md](../evals/codex-smoke/README.md).
