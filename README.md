# A cheap AI software factory on Azure and Claude

This is a personal, low-cost take on the AI "software factory" AWS described in [*See how agent swarms built AI-native sheets and slides in AWS Quick*](https://youtu.be/ZvleA7rUqzs). Their setup uses a coordinator agent running swarms of agents in sandboxes, code review by two model families, a merge queue and automated acceptance tests. The budget here is a Claude subscription, an MSDN (Visual Studio Enterprise) Azure credit and GitHub Free.

## Contents

- [docs/transcript_steve.txt](docs/transcript_steve.txt): transcript of the AWS talk (see [docs/README.md](docs/README.md) for notes on it)
- [docs/01-factory-plan.md](docs/01-factory-plan.md): what each resource allows, the AWS setup mapped to cheap equivalents, a first project and a first-weekend plan
- [docs/02-azure-ai-options.md](docs/02-azure-ai-options.md): which Azure AI services are worth using (GPT models in Foundry, Codex on Azure, Prompt Shields) and which to skip (SRE Agent)
- [docs/03-gpt-oss-120b.md](docs/03-gpt-oss-120b.md): what the subscription can actually use (quotas and prices), and whether gpt-oss-120b is good enough to be the factory's worker model
- [AGENTS.md](AGENTS.md): instructions for coding agents working in this repo, including how to keep private identifiers out of it

## Open questions

- Do Foundry model charges come out of the Visual Studio credit as expected? Check Cost Management after the first day.
- Claude Pro or Max? Max adds a separate Fable allowance and $100–$200 a month of API credit.
- Does Codex CLI work with gpt-oss-120b through a Foundry project endpoint, and how many of its pull requests pass review? See [docs/03](docs/03-gpt-oss-120b.md).

## Answered

- **Quota tier:** the subscription's limits match the Free tier (Tier 0), and every GPT-5.x and GPT-6 model has zero quota. [docs/03](docs/03-gpt-oss-120b.md) covers what's left.
- **Cost of a review or a coding task:** with gpt-oss-120b, estimated at under a cent per review and roughly $0.10–$0.60 per coding attempt ([docs/03](docs/03-gpt-oss-120b.md)).

The notes were researched with Claude on 2026-12-12. Prices, quotas and terms change often.
