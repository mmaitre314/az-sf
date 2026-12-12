# 1. A personal software factory: first plan

> **Question:** I watched a YouTube video from AWS about an AI software factory ([transcript](../sources/transcript_steve.txt)) and I'd like to build my own personal version. It needs to be much cheaper and simpler, since I don't have the resources Steve's team had. I have a Claude subscription, an MSDN Azure subscription and GitHub (free). Brainstorm what I could do with that.

Researched with Claude on 2026-12-12. Prices, quotas and terms change often, so re-check the linked sources before relying on a number.

## The main difference from the AWS setup

Steve's team was short on judgment and coordination. A personal factory will be short on Claude usage and on your own attention, since compute is nearly free. So aim for a few agents working in shifts that you steer, with GitHub as the record of what's been done. Everything outside the Claude plan fits in GitHub's free tier plus the Azure credit.

## What each resource allows

### Claude subscription
- Run everything the plan pays for through Claude Code itself: the terminal app, `claude -p` (its non-interactive mode), the GitHub Action, and scheduled tasks. Plan limits assume one person's ordinary use, and third-party tools can't run on a plan's login ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)). A swarm running around the clock on a subscription goes against the terms and will hit the limits quickly.
- Most plans have a five-hour session limit and a weekly cap. Max and Ultra also give Fable its own weekly limit ([usage limits and credits](https://support.claude.com/en/articles/12429409)). Fable is the model the AWS team used to write code, so save it for the coordinator and the hard problems.
- Non-interactive runs don't get a separate allowance when you're signed in with your plan: `claude -p` and the Agent SDK draw on the same limits ([Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540)).
- Max also includes $100–$200 a month of API credit, with no card needed. It covers API and Agent SDK calls made with an API key, but not Claude Code ([API credits for Max and Team](https://platform.claude.com/docs/about-claude/api-credits-for-subscribers), [support article](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans)). That's the clean way to pay for any orchestrator you write yourself. Pro doesn't get these credits.

### Azure (MSDN credit)
- With the Visual Studio Enterprise benefit, you get $150 a month for dev/test only. The subscription shuts off when the credit runs out, which is a free hard stop against a runaway agent. Microsoft can also suspend any machine that runs more than 120 hours straight, so don't leave a coordinator VM running all the time ([credits](https://learn.microsoft.com/visualstudio/subscriptions/vs-azure-eligibility), [subscriber FAQ](https://learn.microsoft.com/visualstudio/subscriptions/faq/subscriber/azure/)).
- You can't use the credit for Claude through Azure: credit-only subscriptions aren't eligible ([Claude in Microsoft Foundry](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-claude#subscription-type-and-region-support)). Microsoft's own models, such as the GPT family in Azure OpenAI, should draw from the credit. That gives you the second model family the AWS team used for reviews. See [02-azure-ai-options.md](02-azure-ai-options.md).
- Azure Container Apps (ACA) Sandboxes are the closest match to AWS's sealed agent sandboxes. They're generally available and run on the same infrastructure as GitHub Copilot's cloud sandboxes ([Ignite 2026 update](https://techcommunity.microsoft.com/blog/AppsonAzureBlog/whats-new-in-azure-container-apps-at-ignite26/4573042), [GA announcement](https://techcommunity.microsoft.com/blog/appsonazureblog/azure-container-apps-sandboxes-now-generally-available/4559125)). Each sandbox is a hardware-isolated microVM with its own kernel. A proxy outside the VM allows only the hosts you list and adds secrets to outgoing requests, so the agent never holds your GitHub token. Outbound traffic is unrestricted until you set a policy. You pay per second at standard Container Apps rates, and a stopped sandbox costs nothing for compute ([overview](https://learn.microsoft.com/azure/container-apps/sandboxes-overview), [pricing](https://azure.microsoft.com/en-us/pricing/details/container-apps/)).
- A free Azure Data Explorer (ADX) cluster doesn't need a subscription at all. It holds about 100 GB and is free a year at a time ([free cluster](https://learn.microsoft.com/azure/data-explorer/start-for-free)). It's a natural place for the factory dashboard.

### GitHub Free
- Actions are free on public repos (standard runners) and on runners you host yourself. Private repos get $12 a month of included compute, about 2,000 Linux minutes ([Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), [plans](https://docs.github.com/get-started/learning-about-github/githubs-products), [runner pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing)). The fee GitHub announced for self-hosted runners in December 2025 is on hold ([changelog](https://github.blog/changelog/2025-12-16-coming-soon-simpler-pricing-and-a-better-experience-for-github-actions/)).
- The merge queue only works on public repos owned by an organization, or on Enterprise Cloud ([managing a merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)). So create a free GitHub organization and keep the factory's repos public. That also matches the AWS team's habit of working in the open.
- **Correction (made while copying these notes from chat):** the chat suggested GitHub Models for small free jobs like labeling issues. GitHub Models was retired on July 30, 2026 ([GitHub docs](https://docs.github.com/en/github-models/use-github-models/prototyping-with-ai-models)). Use a small Azure OpenAI model on the credit instead.

## The loop

```mermaid
flowchart TD
    you(["You<br/>phone or terminal"]) --> issues["Issues and spec<br/>labeled factory:ready"]
    issues --> lead["Lead session<br/>your Rusty, in shifts"]
    lead --> lanes["Parallel agents<br/>isolated worktrees"]
    lanes -.-|optional, unattended| sandboxes["ACA Sandboxes"]
    lanes --> review["Two-model review<br/>Claude + Azure OpenAI"]
    review --> mq["Merge queue<br/>fast required checks"]
    mq --> main["Main branch<br/>red allowed, briefly"]
    main --> nightly["Nightly battery<br/>files new issues"]
    nightly -.->|new issues| issues
    digest["Digest every 6h<br/>screenshots to you"] -.-> you
    command["Command center<br/>ADX free cluster"]

    classDef claude fill:#EEEDFE,stroke:#534AB7,color:#3C3489
    classDef github fill:#E1F5EE,stroke:#0F6E56,color:#085041
    classDef azure fill:#EFEFEF,stroke:#5E5E5E,color:#444444
    class lead,lanes,review,nightly,digest claude
    class issues,mq,main github
    class sandboxes,command azure
```

Colors show who pays: purple is the Claude subscription, green is GitHub Free, gray is the Azure credit or a free Azure tier.

## The AWS setup, rebuilt cheaply

| AWS piece | Personal version |
|---|---|
| Rusty in a Slack channel | An interactive Claude Code session as coordinator, with agent teams turned on. That feature is experimental, works best with 3–5 helper agents, and includes message inboxes and a shared task list. Steer it from your phone with Remote Control, or connect Telegram or Discord through Channels. A channel can also push CI failures straight into the session. |
| Hundreds of parallel agents | A saved dynamic workflow, say `/factory-shift`. It's a script Claude writes that runs up to 16 agents at once by default, each in its own copy of the repo. In an interactive session it waits out a usage limit instead of failing. |
| Sealed sandbox behind a proxy | Locally, a dev container with outbound traffic locked down. Claude Code's built-in sandbox isn't designed as a security boundary. On Azure, ACA Sandboxes. |
| Build machines | GitHub's hosted runners, free on public repos. For private repos or heavy builds, throwaway self-hosted runners as Container Apps jobs. |
| Reviews from two model families | Claude's code-review plugin through the GitHub Action, plus a GPT reviewer on Azure OpenAI. Connect GitHub to Azure with OIDC so no key is stored in the repo. |
| Quick check before merging, full tests after | Fast required checks in the merge queue. A nightly scheduled task runs the full test suite plus recorded Playwright browser tests (the AWS "labs") and opens issues for anything that fails. |
| Progress video every 6 hours | A scheduled task posts a summary issue with Playwright screenshots. |
| Command center dashboard | Claude Code's usage telemetry plus GitHub events, loaded into the free ADX cluster. |
| Who can give instructions | The GitHub Action already ignores requests from people without write access and from bots. Also have the factory work only on issues you've labeled, and treat anyone else's issue text as untrusted. |
| Rules turned into code | Claude Code hooks (scripts that run automatically at set points): one blocks pushes to main and edits to test expectations, one won't let a task close until tests pass, one keeps idle helper agents working. |
| Factory improving itself | A weekly task reviews CI failures and rejected reviews, then opens a pull request to update the instructions, hooks or workflow. Later, the factory's own logs can train smaller, cheaper models for simple jobs like sorting issues, using GEPA or DSPy. |

## Three ways to run it

1. **Shift mode (start here).** You work alongside the coordinator in a few focused sessions a week, and GitHub automation covers the time in between. The plan is priced for interactive use, so you get the most work out of it this way. You'll also be steering in real time, which the AWS team said mattered most.
2. **Unattended mode.** Claude Code's cloud scheduled tasks can start on a GitHub event, such as you adding a `factory:ready` label to an issue. They run on Anthropic's servers, so your laptop can be off. They're in research preview, available from Pro up, and count against your plan like interactive use.
3. **Night shift (later).** Agents run in sandboxes overnight without using the Claude plan. [Note 02](02-azure-ai-options.md) refines this into Codex on the Azure credit, launched from GitHub Actions. Only add it once your checks are reliable, because a bad rule at swarm scale burns tokens fast.

## First project to try: duckdb-kql

[duckdb-kql](https://github.com/mmaitre314/duckdb-kql) has the three things this kind of setup needs:

- **A spec:** the public KQL documentation.
- **A reference to test against:** the Kusto emulator, which Microsoft says suits automated testing better than the free cluster ([emulator vs. free cluster](https://learn.microsoft.com/azure/data-explorer/kusto-emulator-overview#kusto-emulator-vs-free-cluster)). Each missing operator becomes an issue, and its test runs the same query on the emulator and on duckdb-kql and compares the results.
- **A scoreboard:** a table showing which operators and functions work. That's the equivalent of the AWS team's calculation-function compatibility tab.

Before starting, check that the emulator's license allows using it in CI. Also, `duckdb-kql serve` could display the factory's own telemetry, so the project would power its own dashboard.

## A first weekend

1. Create the GitHub organization and a public repo. Turn on the merge queue and required checks.
2. Add a `spec/` folder, a short `CLAUDE.md` and the three hooks.
3. Add the Azure OpenAI reviewer next to the Claude review on pull requests.
4. Have Claude write `/factory-shift`. It takes each issue labeled `factory:ready`, builds it in a separate copy of the repo, runs the checks, has a second agent try to find problems, and opens a pull request. Save it and run one shift.
5. Set up the nightly test run and the 6-hour summary as scheduled tasks. Leave pay-as-you-go overage off so plan limits stay a hard stop. Also cap agent turns, workflow run time and the number of runs at once.

## Claude Code docs used

- [Agent teams](https://code.claude.com/docs/en/agent-teams)
- [Dynamic workflows](https://code.claude.com/docs/en/workflows)
- [Scheduled tasks](https://code.claude.com/docs/en/routines)
- [GitHub Actions](https://code.claude.com/docs/en/github-actions)
- [Sandboxing](https://code.claude.com/docs/en/sandboxing)
- [Channels](https://code.claude.com/docs/en/channels)
- [Remote Control](https://code.claude.com/docs/en/remote-control)
