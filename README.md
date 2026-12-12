# az-sf
Playing with a software factory on Azure and Claude

This is a personal, low-cost take on the AI "software factory" AWS described in [*See how agent swarms built AI-native sheets and slides in AWS Quick*](https://youtu.be/ZvleA7rUqzs). Their setup uses a coordinator agent running swarms of agents in sandboxes, code review by two model families, a merge queue and automated acceptance tests. The budget here is a Claude subscription, an MSDN (Visual Studio Enterprise) Azure credit and GitHub Free.

## Contents

- [sources/transcript_steve.txt](sources/transcript_steve.txt): transcript of the AWS talk (see [sources/README.md](sources/README.md) for notes on it)
- [notes/01-factory-plan.md](notes/01-factory-plan.md): what each resource allows, the AWS setup mapped to cheap equivalents, a first project and a first-weekend plan
- [notes/02-azure-ai-options.md](notes/02-azure-ai-options.md): which Azure AI services are worth using (GPT models in Foundry, Codex on Azure, Prompt Shields) and which to skip (SRE Agent)

## Open questions

- Which Azure OpenAI quota tier does the MSDN subscription get? Tier 0 rules out the GPT-6 models.
- Do Foundry model charges come out of the Visual Studio credit as expected? Check Cost Management after the first day.
- Claude Pro or Max? Max adds a separate Fable allowance and $100–$200 a month of API credit.
- What does a review cost, and what does one Codex night-shift task cost?

The notes were researched with Claude on 2026-12-12. Prices, quotas and terms change often.
