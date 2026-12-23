# 3. gpt-oss-120b as the factory's worker model

> **Question:** gpt-oss-120b is the model this subscription has the most quota for. Is it good enough to write reasonably correct code under Opus' guidance, and how far will $100 a month go?

Researched with Claude on 2026-12-12, from the subscription's own quota data, the Azure price list and published evaluations. Prices, quotas and terms change often, so re-check before relying on a number.

**Short answer:** it's worth using, for narrow jobs. It's the strongest coding model this subscription can deploy, and $100 buys more tokens than one person can review, so money isn't what limits it: quality is. In independent tests it resolves about a quarter of SWE-bench's real GitHub issues on its own, far behind frontier models. Give it small tasks that tests can check, plus reviews as the second model family, and keep Opus for planning, hard changes and final review.

## What the subscription can use

Quotas read from the subscription on 2026-12-12, for pay-as-you-go deployments of text models:

| Model | Deployment type | Tokens/min | Requests/min | Retires |
|---|---|---|---|---|
| `gpt-oss-120b` | Global Standard | 5M | 5K | 2027-09-15 |
| `gpt-4.1-mini` | Global Standard | 200K | 200 | 2027-04-14 |
| Llama 3.3 70B, Llama 4 Scout | Global Standard | 20K each | 20 | none set |
| `mistral-small-2503`, `Codestral-2501` | Global Standard | 20K each | 20 | 2027-02-15 |
| Phi-4 family | Global Standard | 20K each | 20 | 2027-01-17 |
| `gpt-4.1`, `gpt-4.1-mini`, `gpt-4.1-nano` | Batch | 90K tokens queued at a time | | 2027-04-14 |

- **Every GPT-5.x and GPT-6 model has zero quota**, including `gpt-6.2-astra` and the Codex models. So [note 02](02-azure-ai-options.md)'s Astra reviews and Codex night shift on GPT models won't work on this subscription. Claude, Grok, DeepSeek, Kimi and Mistral Large 3 are also at zero.
- **The subscription looks like it's in the Free tier (Tier 0).** Its shared-pool limits match Microsoft's Tier 0 table exactly: 200K for `gpt-4.1-mini`, 100K for `o4-mini` and 0 for `gpt-5-mini` ([quota tiers](https://learn.microsoft.com/azure/foundry/openai/quotas-limits#quota-tiers)). That's an inference: the `quotaTiers` API returned nothing with the read-only quota role. Free-tier subscriptions can't request more quota, but Microsoft upgrades tiers automatically based on usage and payment history.
- `o4-mini` also has quota, but its retirement date (2026-11-19) has passed.
- Larger figures of 250K–500K for the gpt-4.1 family and `o4-mini` apply only to fine-tuned deployments.
- Global Standard quota is one pool for the whole subscription, not one per region.

## Prices

List prices from the Azure Retail Prices API on 2026-12-12, in USD per million tokens:

| Model | Input | Cached input | Output |
|---|---|---|---|
| `gpt-oss-120b` | $0.15 | none listed | $0.60 |
| `gpt-4.1-mini` | $0.40 | $0.10 | $1.60 |
| Llama 4 Scout | $0.16 | none listed | $0.64 |
| Phi-4 | $0.125 | none listed | $0.50 |
| `Codestral-2501` | $0.30 | none listed | $0.90 |
| `gpt-4.1`, batch (its only usable option here) | $1.00 | | $4.00 |

These are Global Standard prices. Data Zone deployments cost about 10% more.

## How good is it at coding?

gpt-oss-120b is an open-weight reasoning model from OpenAI. It's a mixture-of-experts model with 117B parameters, about 5.1B of them active per token, and three reasoning-effort settings ([model card](https://arxiv.org/abs/2508.10925)). On Azure it has a 131K-token context window, function calling and structured outputs, and its training data stops at May 31, 2024 ([Azure model page](https://learn.microsoft.com/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure#gpt-oss)).

| Evaluation | Score | Source |
|---|---|---|
| SWE-bench Verified, OpenAI's own harness, high effort | 62.4% | [model card](https://arxiv.org/abs/2508.10925) |
| SWE-bench Bash Only (independent leaderboard) | 26% | [2026 study](https://arxiv.org/abs/2604.00362), [llmrun.dev](https://llmrun.dev/model/openai-gpt-oss-120b/benchmarks) |
| Terminal-Bench | 18.7% | [llmrun.dev](https://llmrun.dev/model/openai-gpt-oss-120b/benchmarks) (an aggregator) |
| Aider Polyglot | 41.8% (best model tracked: 88%) | [Epoch AI](https://epoch.ai/models/gpt-oss-120b) |

What that means for the factory:

- **Trust the independent numbers.** OpenAI's 62.4% doesn't reproduce in other agent harnesses, according to the 2026 study and [community runs](https://github.com/SWE-agent/mini-swe-agent/issues/798). Unattended, expect something closer to a quarter of realistic issues fixed on the first try.
- **It knows nothing after May 2024.** That includes Foundry's renames, newer Bicep functions like `deployer()`, and recent SDK versions. Tasks need to spell out the APIs it should use.
- **It makes things up more often than OpenAI's larger models.** The model card reports more hallucination than `o4-mini` on OpenAI's factual-accuracy tests. Tests and reviews have to catch it.
- **A strong planner does help.** Aider's architect mode, where one model plans and another writes the edits, set records with pairs like R1 planning and Sonnet editing ([architect mode](https://aider.chat/2024/09/26/architect.html), [R1 and Sonnet](https://aider.chat/2025/01/24/r1-sonnet.html)). The catch is that the more of the solution Opus writes into a task, the more of the Claude plan each task uses. The cheapest tasks are the ones where a test decides whether the code is right.

## Where it fits

Good jobs for it:

- **Second-family reviewer** on every pull request, the role the AWS team gave Astra. It costs under a cent per review.
- **Small, well-specified coding tasks with a test oracle.** Opus writes the issue with the expected behavior and a failing test, gpt-oss writes the code, and CI decides. Any project with a fast test suite can work this way.
- **Several attempts per task.** With 5M tokens a minute, running three attempts and keeping one that passes is cheap.
- **Chores:** labeling issues, summarizing CI logs, writing the 6-hour digest.

Keep these for Claude: design, multi-file refactors, flaky or cross-cutting failures, anything that needs post-2024 APIs, and security-sensitive code.

Guardrails:

- Cap the turns per task, and hand a task to Claude after two failed attempts.
- Keep diffs small, so Opus reviews stay cheap.
- Track the pass rate, the cost per merged pull request and review rejections. Reconsider after about 20 tasks.

## Connecting it to Codex

Tested on 2026-12-12, and with a better shim on 2026-12-22: see [note 04](04-codex-on-azure.md).

- Codex CLI only speaks the Responses API now; its Chat Completions mode was [deprecated](https://github.com/openai/codex/discussions/7782). The gpt-oss model page lists only Chat Completions, but the Responses API works with `gpt-oss-120b`, as Microsoft's Responses API guide says ([supported models](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/generate-responses#supported-foundry-models)).
- Point Codex at the resource's endpoint, `https://<resource>.openai.azure.com/openai/v1`, with `wire_api = "responses"`. The project endpoint answered `DeploymentNotFound`.
- Codex signs in with Entra ID through a token command, so it doesn't need an API key, whatever Microsoft's [Codex page](https://learn.microsoft.com/azure/foundry/openai/how-to/codex#troubleshooting) says.
- Azure loses most of gpt-oss-120b's tool calls, which stalls Codex after a step or two. It drops calls to tools the model was trained with but Codex doesn't offer, `apply_patch` included, and returns most other calls as reasoning text. Chat Completions drops them too, so switching to a harness that uses it, such as OpenCode, wouldn't help. But it can list every token the model wrote, and a small shim between Codex and Azure reads the calls from those.
- Through the Responses API, Azure also doesn't give the model back its reasoning between tool calls, so it plans from scratch at every step. The shim passes it back.
- With the shim, the pair gets three small tasks right every time.

## How far $100 goes

These are estimates. They assume agents resend their whole context on every turn, with no caching discount, since the price list has no cached rate for gpt-oss-120b.

| Job | Tokens | Cost | Per $100 |
|---|---|---|---|
| Pull request review | 30K in, 4K out | under $0.01 | about 14,000 |
| Small coding task | 20 turns averaging 25K tokens of context: 0.5M in, 30K out | about $0.09 | about 1,000 |
| Larger coding task | 60 turns averaging 60K: 3.6M in, 120K out | about $0.61 | about 160 |

- Measured on 2026-12-22, the worker's first four issues cost $0.19 to $0.61 each, with 1.2M to 3.9M tokens in ([note 05](05-worker-pool-and-dashboard.md#rehearsals)).
- Failed attempts cost as much as successful ones, so with a weak model each merged change costs a few attempts' worth. Even so, note 02's $90 night-shift budget covers roughly 150 large or 1,000 small attempts a month, more than one person can review.
- Quota isn't a constraint either: 5M tokens a minute allows about 80 requests a minute at 60K tokens each. The deployment takes 1M of them, which keeps two agents busy.
- So the real limits are the model's quality, the Claude plan's capacity for planning and review, and your attention.

## Other options

- **`gpt-4.1-mini`** is the only other usable OpenAI model. It doesn't reason, its 200K tokens a minute allows only about three 60K-token requests a minute, and it retires in April 2027. It's not worth building on, except as a second reviewer: it finds bugs that gpt-oss-120b misses ([note 08](08-workers-and-trust.md#do-several-reviews-find-more)).
- **Claude through Max's API credit.** If you choose Max, its $100–$200 a month of API credit could pay for a Claude worker, which is stronger than gpt-oss but billed outside Azure ([note 01](01-factory-plan.md)).
- **Qwen 3.8 27B on a rented GPU,** looked at on 2026-12-22 and not tried. This open-weight model from August 2026 should write better code than gpt-oss-120b:
  - Artificial Analysis gives it [52 on its overall index, against 24](https://artificialanalysis.ai/models/comparisons/qwen3-8-27b-vs-gpt-oss-120b). Qwen's own figures are [61.7 on SWE-bench Pro and 73.0 on Terminal-Bench 2.1](https://huggingface.co/Qwen/Qwen3.8-27B). I read those through search excerpts, and nobody seems to have compared the two as coding agents.
  - Foundry lists it for fine-tuning only, so you'd run it yourself. Container Apps rents an A100 by the second: $1.90 an hour for the GPU, and up to $6.35 with [the CPU and memory](https://learn.microsoft.com/azure/container-apps/billing#resource-consumption-charges) around it. That makes $1 to $3 per issue, if one takes 10 to 30 minutes. A pay-as-you-go subscription [has to ask for quota first](https://learn.microsoft.com/azure/container-apps/gpu-serverless-overview#request-serverless-gpu-quota).
  - A CPU can run it, slowly. The worker's first four issues took 40,000 to 167,000 new tokens to read and 17,000 to 121,000 to write. At 4 tokens a second, a guess for 16 cores, that's from an hour to most of a day.
  - It needs a harness of its own, since the shim only speaks gpt-oss-120b's format.
- **A higher quota tier** would unlock the GPT-5 Codex models. Check the subscription's quotas every month or so. On 2026-12-22, they were still at zero.

## Next steps

1. Done: a Foundry resource and project with `gpt-oss-120b` on Global Standard, with API keys turned off ([infra/main.bicep](../infra/main.bicep)).
2. Done: Codex CLI on three small tasks, signed in with Entra ID ([note 04](04-codex-on-azure.md)). With a shim for Azure's lost tool calls, it gets all three right every time.
3. Run 10–20 real issues from a project through Codex and the shim, and record the pass rate, cost and review effort.
