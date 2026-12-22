# 4. Codex and gpt-oss-120b on Azure, without API keys

> **Question:** Can Codex CLI drive the gpt-oss-120b deployment with Microsoft Entra ID only, no API keys, and how well does the pair code?

Tested with Claude on 2026-12-12, and again on 2026-12-22 with a new shim: Codex CLI 0.177.3, gpt-oss-120b version 1 on Global Standard in westus2, and a Foundry resource with keys turned off ([infra/main.bicep](../infra/main.bicep)). Codex ran in an Azure container signed in as a managed identity ([evals/codex-smoke](../evals/codex-smoke/)). Codex and Azure both change fast, so re-run the smoke test before relying on this.

**Short answer:** yes, with a shim. Codex signs in with Entra ID, and the resource refuses keys. Out of the box it can't code here: Azure drops most of gpt-oss-120b's tool calls, and doesn't give the model its reasoning back between steps. But Azure's Chat Completions API can list every token the model wrote, dropped calls included, and it has a way to pass the reasoning back. A small local proxy that uses both gets every small task right in about half a minute, for 1 to 2 cents each. It also gets the agent through real issues of this repo. The proxy works around how Azure serves the model, so it's fragile.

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
plugins = false
apps = false

[agents]
enabled = false

[analytics]
enabled = false
```

- Codex sends the token as `Authorization: Bearer`, with no `api-key` header, and runs the command again when a request gets a 401. Checked against a mock server.
- In Azure, [factory/bin/entra-token](../factory/bin/entra-token) gets the token from the managed identity instead. The container's identity was let in on the first try.
- Use the resource's endpoint, `https://<resource>.openai.azure.com/openai/v1`. The project endpoint, `.../api/projects/<project>/openai/v1`, answered `DeploymentNotFound`.
- Callers need a data-plane role on the resource. [main.bicep](../infra/main.bicep) gives Cognitive Services OpenAI User, which can call models but can't list keys, to the agents' managed identity and to whoever deploys the template, if that's a person. Run the deployment yourself once to get the role: when Claude Code deploys from the cloud, the deployer is its service principal, which doesn't get it.
- `web_search`, `goals` and `[agents]` keep the tool list short for a smaller model. `[analytics]` stops Codex sending usage data to OpenAI. Without `plugins` and `apps`, Codex doesn't look for plugins on GitHub and chatgpt.com each time it starts, which it did even with this model.

Azure accepted everything else Codex sends, too: `store: false` with encrypted reasoning, `client_metadata`, `prompt_cache_key`, and its `namespace` tool type.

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

[probes/memory.py](../evals/codex-smoke/probes/memory.py) checks whether that works. The model picks a secret number in its reasoning, calls a tool, then states the number. Through the Responses API it doesn't work in any form. Azure accepts the encrypted items, but the model said its number in 1 of 5 tries, and that was one it picks again and again. With a summary only, it was 0 of 5. Plain reasoning text is refused with a 400.

## What gets them back

The first shim, from 2026-12-12, stayed with the Responses API. It offered the trained tools too, guessed the lost calls from the end of the reasoning text, and asked again when a reply was empty. That was enough for the three small tasks. But when the worker was rehearsed on a real issue of this repo, Azure dropped the call from six replies in a row, and the agent stopped before it had changed anything.

So the tests of 2026-12-22 looked for a way around Azure's parser, and found one in the Chat Completions API:

- **Every token comes back with `logprobs: true`**, control tokens included, whatever Azure's parser made of them. A dropped call looks like this in there:

  ```
  <|channel|>analysis to=functions.repo_browser.open_file code<|message|>{"path":"notes.py"}<|call|>
  ```

  It holds the tool's name, which the Responses API loses. Asked this way, Azure's own parser dropped every single call of the three tasks, and all of them were in the tokens.
- **The reasoning reaches the model as the `content` of the assistant message that holds the `tool_calls`.** The same conversation then takes 502 tokens instead of 175, and the model repeated a number that was only in its reasoning 8 of 8 times. Sent as `reasoning_content`, `reasoning` or `thinking`, it's ignored: 0 of 8.

Other surprises on the way, all of which the shim takes care of:

- **Only the first system or developer message counts.** Azure drops the others without an error. Codex sends two.
- **How a file's lines are numbered decides whether the patches fit.** Tool outputs reach the model as JSON strings, with `\t` for a tab. After a number and a tab, as in `cat -n`, it took the tab for indentation, and all 4 patches moved the code to the right. After `12: `, 5 of 13 patches to a query moved its lines by one space. After `12|`, 8 of 8 doubled the `|` that the query's lines start with. With `12:text`, as `grep -n` has it, all 29 patches to a script, a query and a table kept the lines in place.
- **Now and then a block of a patch is still a few spaces off,** and Codex applies it like that.
- **Azure refuses a request over the model's control tokens,** such as `<|end|>`, in any message: HTTP 400, "Jailbreak". An agent that reads a file with one in it, such as this note, would be stuck.
- **Strict JSON output hides the schema from the model.** [Note 08](08-workers-and-trust.md) has the numbers.

### The shim

[factory/gpt_oss_shim.py](../factory/gpt_oss_shim.py) is a small local proxy. Codex speaks the Responses API to it, and it speaks Chat Completions to Azure:

1. It offers the model the tools it was trained with, and only those, and reads the reply from its tokens. It hands each call to Codex as an `exec_command` call. Reads become `find`, `awk` or `grep`. Edits become an `apply_patch` heredoc, which Codex spots and applies itself. A call that can't work becomes a command that says why.
2. It gives the model its reasoning back with each call, until it's done.
3. When a command takes long, Codex hands back what it has printed so far, and expects the model to ask for more. The shim does that itself, for up to 5 minutes, without a model call.
4. It keeps what the model has read of each file, and moves a block of a patch that's a few spaces off back to where it belongs.
5. It asks again when a reply is empty. When Azure is busy, it waits, for up to 4 minutes, then gives Codex a 503. Codex asks again after a 503, but gives up after a 429.
6. It breaks up the model's control tokens in what the model reads.
7. It can sign the requests, count the model calls and stop at a limit, which the worker uses ([docs/05](05-worker-pool-and-dashboard.md)).

It sends Azure nothing but chat requests that it builds itself, to one address. That matters for agents that read untrusted text: Azure's Responses API can call other servers on the model's behalf, and Chat Completions can't ([docs/08](08-workers-and-trust.md)).

## Results

Tests passing after the agent's turn, out of 23 for `t1-durations` and 5 held-out tests for the others:

| Setup | t1-durations | t2-orders | t3-todo | Commands run per task |
|---|---|---|---|---|
| Code left as it was | 0 | 2 | 1 | |
| Codex out of the box | 0 | 2 | 1 | 0–1 |
| First shim, with retries of empty replies only | 0 | 2 | 1 | 1 |
| ... and the trained tools to read files | 0 | 2 | 1 | 1 |
| ... and calls recovered from the reasoning text | 0 | 2 | 1 | 10–11 |
| ... and `apply_patch`: two runs | **23**, **23** | **5**, **5** | **5**, **5** | 4–31 |
| Today's shim: three runs | **23** each time | **5** each time | **5** each time | 4–12 |

The two shims that get through, run by run:

| Task | Time, first shim | Today's | Requests to Azure, first shim | Today's | Cost, first shim | Today's |
|---|---|---|---|---|---|---|
| t1-durations | 90 and 198 s | 22, 20 and 34 s | 14 and 37 | 6, 6 and 8 | $0.007 and $0.033 | $0.007, $0.007 and $0.009 |
| t2-orders | 258 and 72 s | 27, 23 and 21 s | 47 and 21 | 16, 9 and 9 | $0.061 and $0.018 | $0.019, $0.012 and $0.010 |
| t3-todo | 96 and 78 s | 24, 32 and 26 s | 20 and 13 | 10, 13 and 10 | $0.021 and $0.017 | $0.013, $0.018 and $0.012 |

The costs count the tokens at $0.15 per million input tokens and $0.60 per million output. The first shim's leave out its retries: it sent 152 requests for the 99 replies Codex used. Today's shim asked again once in 86 calls.

The code, reviewed as pull requests, is right every time, and was with both shims. What's left to say about it is style:

- **t1-durations:** it rewrites the docstring unasked, imports `re` inside the function, and keeps branches it says can't be reached. The first shim's run once left a debugging file behind. That hasn't happened again.
- **t2-orders:** a small fix for both bugs, with a regression test that has the customer's numbers. Sometimes a guard that nobody asked for.
- **t3-todo:** in the style of the existing commands, with three focused tests.
- **Everywhere:** chatty comments that describe the change instead of the code. The worker's prompt now asks for fewer ([factory/prompts/worker.md](../factory/prompts/worker.md)).

On real issues of this repo, the worker did four of four in rehearsals, each in 5 to 12 minutes and for 19 to 61 cents. [docs/05](05-worker-pool-and-dashboard.md#rehearsals) has the figures, and what went wrong before that.

## What it means for the factory

- **gpt-oss-120b can do small, well-specified coding tasks through Codex**, for a few cents each, but only with the shim. The shim works around how Azure serves the model, so a Codex or Azure update can break it: re-run the smoke test after upgrading either.
- **It depends on how well the issue is written.** The model does what it's told, step by step, and little else. The issues that worked name the files, the texts on the page and the tests.
- **Review its pull requests as you would a stranger's.** The tests say whether it works. The style, and what it did unasked, take a reader.
- **Two agents at a time fit the deployment.** Each uses about 0.4 million tokens a minute, of the 1 million it allows, because every call sends the whole conversation again. Four at once ran into the limit, and one of them ended after six refusals in 20 seconds. That's when the shim learned to wait. The limit is also a brake on spending, so I'd leave it there.
- **A long conversation isn't a problem.** At about 112,000 tokens, Codex has the model sum it up and goes on from there, with its instructions intact. That also works through the shim.
- **A newer version of the model doesn't help.** Azure lists versions 1 to 4 and doesn't say what changed. Version 4 stops as early without the shim, and does as well with it.
- **The sign-in setup carries over** to any model on the Foundry resource, with or without the shim.

## Reproducing it

```bash
evals/run-in-azure.sh codex-smoke
```

It needs `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP` and the `main` deployment, takes about 4 minutes and costs about 5 cents, container included. See [evals/codex-smoke/README.md](../evals/codex-smoke/README.md).
