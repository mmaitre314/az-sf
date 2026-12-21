# A cheap AI software factory on Azure and Claude

This is a personal, low-cost take on the AI "software factory" AWS described in [*See how agent swarms built AI-native sheets and slides in AWS Quick*](https://youtu.be/ZvleA7rUqzs). Their setup uses a coordinator agent running swarms of agents in sandboxes, code review by two model families, a merge queue and automated acceptance tests. The budget here is a Claude subscription, an MSDN (Visual Studio Enterprise) Azure credit and GitHub Free.

## Contents

- [docs/transcript_steve.txt](docs/transcript_steve.txt): transcript of the AWS talk (see [docs/README.md](docs/README.md) for notes on it)
- [docs/01-factory-plan.md](docs/01-factory-plan.md): what each resource allows, the AWS setup mapped to cheap equivalents, a first project and a first-weekend plan
- [docs/02-azure-ai-options.md](docs/02-azure-ai-options.md): which Azure AI services are worth using (GPT models in Foundry, Codex on Azure, Prompt Shields) and which to skip (SRE Agent)
- [docs/03-gpt-oss-120b.md](docs/03-gpt-oss-120b.md): what the subscription can actually use (quotas and prices), and whether gpt-oss-120b is good enough to be the factory's worker model
- [docs/04-codex-on-azure.md](docs/04-codex-on-azure.md): Codex CLI with gpt-oss-120b on Azure, signed in with Entra ID only: the setup, why Azure loses the model's tool calls, the shim that works around it, and results on three small tasks
- [docs/05-worker-pool-and-dashboard.md](docs/05-worker-pool-and-dashboard.md): the factory's worker, which turns a labeled issue into a draft pull request, its telemetry in Log Analytics, its guard rails, and a phone dashboard
- [docs/06-static-web-apps-poc.md](docs/06-static-web-apps-poc.md): a proof of concept of the dashboard on Azure Static Web Apps: what the Free plan can and can't do, sign-in with MSAL in the page, a Logic App that serves the page's data for a token that's good for nothing else, and deploying it without a key, which works through an undocumented policy
- [docs/07-static-web-apps-threat-model.md](docs/07-static-web-apps-threat-model.md): a threat model of the Static Web Apps proof of concept: its identities and how they interact, in Mermaid diagrams, the paths to your token, and what would close them
- [docs/TODO.md](docs/TODO.md): what's left to do on the factory and its experiments, and who does each step
- [infra/](infra/): Bicep for a Foundry resource with gpt-oss-120b, API keys turned off and blocked by policy, a managed identity for the agents ([main.bicep](infra/main.bicep)), a Log Analytics workspace for the factory's runs ([telemetry.bicep](infra/telemetry.bicep)), the dashboard on Container Apps ([dashboard.bicep](infra/dashboard.bicep), [dashboard-signin.bicep](infra/dashboard-signin.bicep)), a container that runs a job as the agents' identity ([agent-run.bicep](infra/agent-run.bicep)), and the Static Web Apps proof of concept ([swa-poc.bicep](infra/swa-poc.bicep), [swa-poc-signin.bicep](infra/swa-poc-signin.bicep))
- [factory/](factory/) and [.github/workflows/factory-worker.yml](.github/workflows/factory-worker.yml): the worker, the shim between Codex and gpt-oss-120b, the telemetry and the repository's checks
- [dashboard/](dashboard/): the factory's phone-first dashboard, one Python file with its tests
- [poc/swa/](poc/swa/) and [.github/workflows/swa-poc.yml](.github/workflows/swa-poc.yml): the dashboard as a static page that gets the runs from a Logic App with your token, its managed functions, its deploy as a managed identity that the workflow signs in as without a secret, started by hand, a browser test of its sign-in and its call to the Logic App, and a repro of the AzureAccessToken policy's misleading errors for Microsoft
- [evals/codex-smoke/](evals/codex-smoke/): three small coding tasks with held-out tests, run with Codex in an Azure container
- [AGENTS.md](AGENTS.md): instructions for coding agents working in this repo: keeping private identifiers out of it, no API keys, and deploying from the Claude Code cloud environment

## Open questions

- Do Foundry model charges come out of the Visual Studio credit as expected? Check Cost Management after the first day.
- Claude Pro or Max? Max adds a separate Fable allowance and $100–$200 a month of API credit.
- How many real issues can Codex with gpt-oss-120b resolve, and how many of its pull requests would pass review? It gets small, well-specified tasks right ([docs/04](docs/04-codex-on-azure.md)), but forgets its reasoning between steps. The worker and the dashboard ([docs/05](docs/05-worker-pool-and-dashboard.md)) are there to measure it.

## Answered

- **Quota tier:** the subscription's limits match the Free tier (Tier 0), and every GPT-5.x and GPT-6 model has zero quota. [docs/03](docs/03-gpt-oss-120b.md) covers what's left.
- **Codex without API keys:** Codex CLI signs in to the gpt-oss-120b deployment with Microsoft Entra ID, through a command that prints a token, and the resource refuses keys ([docs/04](docs/04-codex-on-azure.md)).
- **Codex with gpt-oss-120b on Azure:** it works only with a shim, because Azure loses most of the model's tool calls. With the shim it got three small coding tasks right in both of two runs, for a few cents each ([docs/04](docs/04-codex-on-azure.md)).
- **Tracking runs and spend:** every run and model call goes to Log Analytics without keys, and the records match Azure's own metering. A phone-first dashboard on Container Apps shows them ([docs/05](docs/05-worker-pool-and-dashboard.md)).
- **Static Web Apps for the dashboard:** the page signs in with MSAL and gets the runs from a Logic App, which reads Log Analytics as its own managed identity, for a token that's good for that one API. Tested from Azure, the Logic App answers browsers' CORS checks itself and refuses calls without a matching Entra token, with its signed URL off. The page passes a browser test against fakes of Entra and the Logic App, and shows the runs after a real sign-in, from a computer and from a phone. The route that Microsoft documents for blocking GitHub's built-in sign-in works only for the path in lower case. The service takes files only from its own client, which needs the deployment token, a key, at least to find the server. Two policies take GitHub's ID token or an Entra token in its place. The first takes it only from a workflow named after the site, which would publish the site's address. The second is undocumented, and works: a GitHub workflow signs in as a managed identity with no secret and deploys the page and its functions with the identity's Entra token, given a custom role on the site that can only upload to it and read it. GitHub's tokens name this repository by its numeric IDs, which the identity's federated credential has to match. This combination will replace the dashboard on Container Apps, and the tag [swa-poc-2026-12-21](https://github.com/mmaitre314/az-sf/releases/tag/swa-poc-2026-12-21) keeps the proof of concept ([docs/06](docs/06-static-web-apps-poc.md)).
- **Cost of a review or a coding task:** with gpt-oss-120b, estimated at under a cent per review and roughly $0.10–$0.60 per coding attempt ([docs/03](docs/03-gpt-oss-120b.md)).

The notes were researched with Claude on 2026-12-12 and 2026-12-13. Prices, quotas and terms change often.
