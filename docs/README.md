# Docs

Research notes for the factory, numbered in reading order, and the source material they started from.

| File | What it is |
|---|---|
| [01-factory-plan.md](01-factory-plan.md) | What each resource allows, the AWS setup mapped to cheap equivalents, a first project and a first-weekend plan |
| [02-azure-ai-options.md](02-azure-ai-options.md) | Which Azure AI services are worth using (GPT models in Foundry, Codex on Azure, Prompt Shields) and which to skip (SRE Agent) |
| [03-gpt-oss-120b.md](03-gpt-oss-120b.md) | What the subscription can actually use (quotas and prices), and whether gpt-oss-120b is good enough to be the factory's worker model |
| [04-codex-on-azure.md](04-codex-on-azure.md) | Codex CLI with gpt-oss-120b on Azure, signed in with Entra ID only: the setup, why Azure loses the model's tool calls, a shim that gets them back, and results on three small tasks |
| [05-worker-pool-and-dashboard.md](05-worker-pool-and-dashboard.md) | The factory's worker in GitHub Actions, its telemetry in Log Analytics (checked against Azure's metering), its guard rails, its rehearsals and first four live runs on real issues, and how the phone dashboard was chosen |
| [06-static-web-apps-poc.md](06-static-web-apps-poc.md) | The proof of concept behind the dashboard, on Azure Static Web Apps, since deleted: what the Free plan can and can't do, sign-in with MSAL in the page, a Logic App that serves the page's data for a token that's good for nothing else, deploying it without a key, which works through an undocumented policy, and how to bring it back from its tag |
| [07-static-web-apps-threat-model.md](07-static-web-apps-threat-model.md) | A threat model of the dashboard: its identities and how they interact, in Mermaid diagrams, the paths to your token, and what would close them |
| [08-workers-and-trust.md](08-workers-and-trust.md) | Work on untrusted text, such as vulnerability reports, of which the first part is built: which workers may read it, the sandboxes they run in, what keeps a report out of GitHub, how the work is split between agents, what a detector of attacks is worth, and what several reviews add |
| [TODO.md](TODO.md) | What's left to do on the factory and its experiments, and who does each step |
| [transcript_steve.txt](transcript_steve.txt) | YouTube's auto-generated transcript of the AWS talk [*See how agent swarms built AI-native sheets and slides in AWS Quick*](https://youtu.be/ZvleA7rUqzs), by Steve and Pedrum |

## Other third-party material

The [dashboard](../dashboard/) includes two files from Microsoft's MSAL for JavaScript, in [dashboard/site/vendor/](../dashboard/site/vendor/). They're under Microsoft's MIT license, which is copied beside them, not this repository's.

## About the transcript

The transcript belongs to the speakers and AWS. It's kept here only as reference material for the notes, and this repository's MIT license doesn't cover it.

The auto-captions garble some names:

| Transcript says | Means |
|---|---|
| Russy, RSD, Russia, Russ | Rusty, the coordinator agent |
| Maine | `main`, the main branch |
| stable based / Astrobased | Fable-based / Astra-based: the two model families used for code review |
| Astra 6.2 | Probably OpenAI's `gpt-6.2-astra` (see [02-azure-ai-options.md](02-azure-ai-options.md)) |
| Cliff, Glyph, Glyphy | Probably one UX/design agent, spelled several ways |
| Pedum | Pedrum |
