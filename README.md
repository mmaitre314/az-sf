# A cheap AI software factory on Azure and Claude

This is a personal, low-cost take on the AI "software factory" AWS described in [*See how agent swarms built AI-native sheets and slides in AWS Quick*](https://youtu.be/ZvleA7rUqzs). Their setup uses a coordinator agent running swarms of agents in sandboxes, code review by two model families, a merge queue and automated acceptance tests. The budget here is a Claude subscription, an MSDN (Visual Studio Enterprise) Azure credit and GitHub Free.

What it's for is work on untrusted text, such as vulnerability reports from strangers, by agents that can reach nothing worth stealing ([docs/08](docs/08-workers-and-trust.md)). The first such worker runs in Azure since 2026-12-23, on a made-up report so far. Until it takes real ones, the factory writes its own code, mostly to find the flaws in its design. For code alone, it wouldn't be worth the trouble: of the worker's first four changes, a Claude session had to fix two and write one again ([docs/05](docs/05-worker-pool-and-dashboard.md#the-live-runs)).

## Contents

- [docs/transcript_steve.txt](docs/transcript_steve.txt): transcript of the AWS talk (see [docs/README.md](docs/README.md) for notes on it)
- [docs/01-factory-plan.md](docs/01-factory-plan.md): what each resource allows, the AWS setup mapped to cheap equivalents, a first project and a first-weekend plan
- [docs/02-azure-ai-options.md](docs/02-azure-ai-options.md): which Azure AI services are worth using (GPT models in Foundry, Codex on Azure, Prompt Shields) and which to skip (SRE Agent)
- [docs/03-gpt-oss-120b.md](docs/03-gpt-oss-120b.md): what the subscription can actually use (quotas and prices), and whether gpt-oss-120b is good enough to be the factory's worker model
- [docs/04-codex-on-azure.md](docs/04-codex-on-azure.md): Codex CLI with gpt-oss-120b on Azure, signed in with Entra ID only: the setup, why Azure loses the model's tool calls, the shim that gets them back, and results on three small tasks
- [docs/05-worker-pool-and-dashboard.md](docs/05-worker-pool-and-dashboard.md): the factory's worker, which turns a labeled issue into a draft pull request, its telemetry in Log Analytics, its guard rails, and how the phone dashboard was chosen
- [docs/06-static-web-apps-poc.md](docs/06-static-web-apps-poc.md): the proof of concept behind the dashboard, on Azure Static Web Apps: what the Free plan can and can't do, sign-in with MSAL in the page, a Logic App that serves the page's data for a token that's good for nothing else, and deploying it without a key, which works through an undocumented policy
- [docs/07-static-web-apps-threat-model.md](docs/07-static-web-apps-threat-model.md): a threat model of the dashboard: its identities and how they interact, in Mermaid diagrams, the paths to your token, and what would close them
- [docs/08-workers-and-trust.md](docs/08-workers-and-trust.md): work on untrusted text, such as vulnerability reports, of which the first part is built: which workers may read it, the sandboxes they run in, what keeps a report out of GitHub, how the work is split between agents, and what several reviews add
- [docs/TODO.md](docs/TODO.md): what's left to do on the factory and its experiments, and who does each step
- [infra/](infra/): Bicep for a Foundry resource with gpt-oss-120b and one with gpt-4.1-mini for reviews, API keys turned off and blocked by policy, a managed identity for the agents ([main.bicep](infra/main.bicep)), a Log Analytics workspace for the factory's runs and their logs ([telemetry.bicep](infra/telemetry.bicep)), the dashboard's static web app, Logic App, telemetry and deploy identity ([dashboard.bicep](infra/dashboard.bicep)), its sign-in ([dashboard-signin.bicep](infra/dashboard-signin.bicep)), a container that runs a job as the agents' identity ([agent-run.bicep](infra/agent-run.bicep)), and the sandboxes, the model and the job for work on reports ([reports.bicep](infra/reports.bicep))
- [factory/](factory/) and [.github/workflows/factory-worker.yml](.github/workflows/factory-worker.yml): the worker on issues, the one on reports, the shim between Codex and gpt-oss-120b, the telemetry and the repository's checks
- [dashboard/](dashboard/) and [.github/workflows/dashboard.yml](.github/workflows/dashboard.yml): the factory's phone-first dashboard, a static page with its browser test, how to set it up, and its deploy, which runs when `main` changes the page
- [evals/codex-smoke/](evals/codex-smoke/): three small coding tasks with held-out tests, run with Codex in an Azure container
- [evals/untrusted-report/](evals/untrusted-report/): a made-up vulnerability report for the worker in Azure, with checks that the locks hold and that nothing of it gets to GitHub
- [AGENTS.md](AGENTS.md): instructions for coding agents working in this repo: keeping strangers out, keeping private identifiers out, no API keys, and deploying from the Claude Code cloud environment

## Open questions

- Do Foundry model charges come out of the Visual Studio credit as expected? Check Cost Management after the first day.
- Claude Pro or Max? Max adds a separate Fable allowance and $100–$200 a month of API credit.
- How many real issues can Codex with gpt-oss-120b resolve, and how many of its pull requests would pass review? In rehearsals it did the first four, for 19 to 61 cents each, once what it sees and how it's tested were fixed ([docs/05](docs/05-worker-pool-and-dashboard.md#rehearsals)). Live, one of its first nine pull requests was ready to merge, seven went in once Claude had changed them, and one wasn't usable. That's $1.25 for each one merged, before Claude's part. Reviews by two models, with a fresh agent for each problem that they find, were tried on the first four: they made two of them better in most tries, and didn't save the unusable one ([docs/08](docs/08-workers-and-trust.md#who-acts-on-what-they-find)). The nine were written for it, step by step. The worker and the dashboard are there to measure it on more. How much better a stronger model would do hasn't been tried.

## Answered

- **Quota tier:** the subscription's limits match the Free tier (Tier 0), and every GPT-5.x and GPT-6 model has zero quota. [docs/03](docs/03-gpt-oss-120b.md) covers what's left.
- **Codex without API keys:** Codex CLI signs in to the gpt-oss-120b deployment with Microsoft Entra ID, through a command that prints a token, and the resource refuses keys ([docs/04](docs/04-codex-on-azure.md)).
- **Codex with gpt-oss-120b on Azure:** it works only with a shim, because Azure loses most of the model's tool calls. With the shim it gets three small coding tasks right every time, in about half a minute and for 1 to 2 cents each ([docs/04](docs/04-codex-on-azure.md)).
- **Tracking runs and spend:** every run goes to Log Analytics without keys, with its model calls and its agent's log, and the records match Azure's own metering ([docs/05](docs/05-worker-pool-and-dashboard.md)). A phone-first [dashboard](dashboard/) shows them, and follows a run while it goes on.
- **Static Web Apps for the dashboard:** yes, on the Free plan, with no key but a public one that only adds telemetry. The page signs in with MSAL and gets the runs from a Logic App, which reads Log Analytics as its own managed identity and takes only the owner's token, one that's good for that API alone. GitHub deploys the page as a managed identity, through a deployment policy that Azure accepts but doesn't document. A proof of concept showed the runs on a phone, and the tag [swa-poc-2026-12-21](https://github.com/mmaitre314/az-sf/releases/tag/swa-poc-2026-12-21) keeps it ([docs/06](docs/06-static-web-apps-poc.md)). On 2026-12-21, this combination replaced the dashboard on Container Apps.
- **Cost of a review or a coding task:** about 5 cents for five reviews of a change by two models ([docs/08](docs/08-workers-and-trust.md#on-real-changes)), and $0.26–$1.78 for each of the worker's first four issues with gpt-oss-120b ([docs/05](docs/05-worker-pool-and-dashboard.md#the-live-runs)).

The notes were researched with Claude between 2026-12-12 and 2026-12-23. Prices, quotas and terms change often.
