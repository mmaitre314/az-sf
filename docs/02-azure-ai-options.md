# 2. Using Azure AI services in the factory

> **Question:** Could I use Azure AI, Azure SRE Agent, or some other AI service on Azure?

Researched with Claude on 2026-12-12, following on from [note 01](01-factory-plan.md). Prices, quotas and terms change often, so re-check the linked sources before relying on a number.

> **Update, 2026-12-12:** the subscription turned out to have no quota for any GPT-5.x or GPT-6 model, Astra and the Codex models included. [Note 03](03-gpt-oss-120b.md) looks at the best model it can use instead, with quotas and prices.

**Short answer:** yes, a few Azure pieces are worth adding. The best one: the "Astra 6.2" reviewer in the AWS team's dashboard looks like OpenAI's `gpt-6.2-astra`, which Microsoft sells directly in Foundry. That means the AWS pairing could run on the Azure credit, with Claude writing the code and Astra reviewing it. First, though, check that the subscription gets quota for these models.

## Check this first: the quota tier

- **The tier decides which models you get.** Foundry places each subscription in a quota tier (0 to 6) based on its usage, payment history and offer type. Tier 0 only gets a few small models (`gpt-4.1-mini`, `o4-mini`) and can't ask for more. From Tier 1 up, the GPT-6 family, including `gpt-6.2-astra`, starts with 250K tokens per minute. That's plenty for one person. You can look up the tier with the `quotaTiers` API ([quotas and limits](https://learn.microsoft.com/azure/foundry/openai/quotas-limits)).
- **Only models Microsoft sells itself are available.** Visual Studio Enterprise subscriptions can't buy Marketplace offers ([partner models](https://learn.microsoft.com/azure/foundry/foundry-models/concepts/models-from-partners)), so partner models and Claude through Azure are out. Microsoft's own models (the OpenAI GPT family plus selected DeepSeek, Meta, Mistral and xAI models) are billed on Microsoft's meters ([billing concepts](https://learn.microsoft.com/azure/foundry/concepts/billing-concepts)), which is what the credit pays for. Check Cost Management after the first day to confirm the credit is being used.

The GPT-6 models in Foundry as of 2026-12-12 were `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6.2-astra` and `gpt-6.2-sol` ([models sold by Azure](https://learn.microsoft.com/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure)).

## Worth using

- **GPT-6.2 Astra as the second reviewer.** Microsoft's docs describe `gpt-6-sol` as cheaper than Astra but still strong at agentic coding, and `gpt-6-luna` as the cheapest ([GPT-6 descriptions](https://learn.microsoft.com/azure/databricks/machine-learning/foundation-model-apis/supported-models)). Use those for routine reviews and save Astra for big pull requests. A GitHub Action can call any of them.
- **A second coding agent that doesn't use the Claude plan.** Microsoft documents how to run OpenAI's Codex CLI against your own Azure OpenAI deployments, including having it open pull requests by itself ([Codex with Azure OpenAI](https://learn.microsoft.com/azure/foundry/openai/how-to/codex)). Codex has a non-interactive mode (`codex exec`) and can run on a GitHub runner. So a scheduled workflow could work through the `factory:ready` issues overnight, one Codex run per issue, with free compute on a public repo. Codex reads the Azure key from an environment variable.
- **A spending cap.** Put the factory's models in their own Foundry resource and add a cost control (in preview) that blocks requests at a monthly limit ([cost controls](https://learn.microsoft.com/azure/foundry/agents/how-to/manage-hosted-agent-costs)). Then a leaked key or an agent stuck in a loop burns that budget, rather than hitting the $150 limit and shutting down the whole subscription mid-month.
- **Prompt Shields** (part of Azure AI Content Safety). It flags instructions hidden in text, so issues and pull request comments from strangers can be checked before an agent reads them. The repos will be public, so this matters. The free tier is rate-limited but enough for one person's repo ([Content Safety limits](https://learn.microsoft.com/azure/ai-services/content-safety/overview)).

That gives the factory two shifts:

- **Day shift:** you steer Claude on the subscription, and Astra reviews its pull requests.
- **Night shift:** Codex on the Azure credit works through the backlog, and Claude reviews its pull requests with you in the morning.

Each model family checks the other's work, and the Claude plan is only used while you're working.

## Maybe later

- **Foundry hosted agents.** If the night shift outgrows GitHub Actions, these run each session in its own isolated VM and bill per vCPU-hour and GB-hour while it runs. You can write the agent with the Claude Agent SDK (paid with Max API credits), Microsoft's Agent Framework, or the Copilot SDK ([hosted agents](https://learn.microsoft.com/azure/foundry/agents/concepts/hosted-agents)). It's essentially ACA Sandboxes with a managed endpoint and identity added.
- **Foundry Local** on a local machine for free small jobs like labeling issues or summarizing CI logs. The factory's logs can then become training data for distilling prompts down to those smaller models.

## Skip

- **Azure SRE Agent.** Keeping one agent running costs about $292 a month at Microsoft's own example rate of $0.10 per Azure Agent Unit ([billing announcement](https://techcommunity.microsoft.com/blog/appsonazureblog/announcing-a-flexible-predictable-billing-model-for-azure-sre-agent/4427270)). You pay that fee until you delete the agent, and there's no free or dev/test rate ([pricing page](https://azure.microsoft.com/pricing/details/sre-agent/), [pricing and billing docs](https://learn.microsoft.com/azure/sre-agent/pricing-billing)). That's about twice the monthly credit before the agent does any work. It's also built for Azure incidents, while the factory runs on GitHub. Get the useful part another way: write FinOps checks as a Claude Code skill that queries Azure through the Azure MCP Server ([works with Claude Code](https://learn.microsoft.com/azure/sre-agent/mcp-server)) or the `az` command line, and run it as a nightly scheduled task.
- **Azure OpenAI's batch API.** MSDN subscriptions can only queue 90K tokens at a time ([batch quota](https://learn.microsoft.com/azure/foundry/openai/quotas-limits#batch-quota)).

## A starting budget for the $150

These numbers are guesses to adjust once real usage shows up:

- About $90 a month for the Codex night shift.
- About $30 for reviews.
- About $30 left over for sandboxes and anything else.

Per-token prices weren't available when this was researched, because Azure's pricing page didn't load. Check costs after the first week.
