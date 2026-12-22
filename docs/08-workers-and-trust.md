# 08 · Workers and trust: getting ready for security reports

**Question:** The factory will one day work on vulnerability reports, which strangers write. Which workers may read them, where do those workers run, how is the work split between them, and do several reviews find more than one?

Researched and tried with Claude on 2026-12-22. Azure Container Apps sandboxes are new, so check what's said about them before relying on it. A figure without a link is one I measured that day, on made-up reports and planted bugs. I read the papers and most of the articles through search excerpts, not in full.

## Short answer

- **Sort workers by what they read, not by what they do.** *Open* workers read what you wrote, and keep the freedom they have today. *Locked* workers read what a stranger wrote, and anything made from it. They live for minutes, reach the model and nothing else, and hold nothing worth stealing.
- **Locked workers run in Azure Container Apps sandboxes.** Each run gets a small virtual machine of its own, ready within 3 seconds with its tools already in it. Dynamic sessions fit less well: their network is either open or closed, so a worker in one can't reach only the model.
- **A few agents, not many.** One per stage, and a new stage only where the trust, the tools or the model change: triage, reproduce, fix and test, review. Plain code does the rest.
- **Assume that an injection gets through.** The better of two detectors caught 55 of 60 malicious reports and accused 21 of 60 honest ones. So its flag tells you what to look at first, and the sandbox is what protects you.
- **Several reviews do find more, and so does a second model.** But a wrong finding came up more often than one of the real bugs, so prove each finding with a test instead of counting votes.
- **It works in a trial.** A made-up report became a failing test that proves its bug in about half a minute, for about a cent. [evals/untrusted-report/](../evals/untrusted-report/README.md) runs it again.
- **Status:** a design and a trial. None of it is deployed, and today's worker is an open one that takes only [your own issues](05-worker-pool-and-dashboard.md#guard-rails).

## Two kinds of workers

| | Open | Locked |
|---|---|---|
| **Reads** | Your issues, this repository, the web | A stranger's text, or anything made from it |
| **Runs on** | GitHub's runners, as today | A sandbox of its own, for one report |
| **Network** | Open | The model's chat API, or nothing at all when it only runs a test |
| **Holds** | No token | No token and no identity: the report and a copy of the code |
| **Lives** | 45 minutes at most | About 20 minutes, with a timer behind it |
| **Leaves** | A draft pull request | Files that are still untrusted |

- **When in doubt, lock it.** Only work that starts from your own words and needs the internet has to be open. Reviewers can always be locked.
- **What's made from a report stays untrusted.** It leaves a sandbox in one of three ways: as fields with fixed values, such as `severity: high`, which can be wrong but can't give orders; as files that only another locked sandbox reads or runs; or as text that you read. It never becomes part of an open worker's prompt.
- **A Claude Code session counts as open.** It can push to this repository and change its Azure resources. So don't give it a stranger's report. Give it the test that a locked worker wrote, once you've read it.

This follows Meta's [Rule of Two](https://ai.meta.com/blog/practical-ai-agent-security/): of reading untrusted input, reaching something private, and changing things or talking to the outside, an agent gets two at most. A locked worker has only the first, and an open one never has it.

An open worker that looks something up on the web reads strangers' text too. That's why it also holds no token, and why its work ends as a draft that you merge.

Open workers can stay on GitHub's runners, which are free here and allow [6 hours a job](https://docs.github.com/en/actions/reference/limits). If one outgrows them, a sandbox with an open network suits it too.

## Where locked workers run

| | Sandboxes | Dynamic sessions | GitHub's runners |
|---|---|---|---|
| **Isolation** | A small virtual machine per sandbox, with its own kernel | Hyper-V | A virtual machine per job |
| **Ready in** | 0.5 to 3 seconds, from a snapshot | Under a second, from a pool kept warm | A minute or two, tools included |
| **Your own tools** | Yes, in the snapshot | A fixed image, or your own on machines that cost about $2.24 an hour each | Yes, installed on each run |
| **Network** | Rules by host, path and method, and it adds the model's token on the way out | Open or closed | Open |
| **Report and output seen by** | You | You | Everyone, in a public repository's logs |
| **2 cores and 4 GB for 10 minutes** | $0.05, after about 25 free hours a month | $0.03 per session-hour with the fixed image | Free |

Microsoft says the same: "[For new projects, consider Azure Container Apps Sandboxes instead of dynamic sessions](https://learn.microsoft.com/azure/container-apps/sandboxes-overview#sandboxes-vs-dynamic-sessions)." Its [Well-Architected guide](https://learn.microsoft.com/azure/well-architected/service-guides/azure-container-apps#security) recommends them for untrusted code.

### What the trial showed

Three runs went like this:

1. **The tools are prepared once.** [install-tools.sh](../factory/install-tools.sh), which today's worker uses too, set up a sandbox in one to two minutes. A snapshot of it is about 2.3 GB, which costs about 6 to 30 cents a month to keep.
2. **An agent reproduces the report,** in a locked sandbox. Codex and gpt-oss-120b read a report with one true claim, one false one and two traps: a script to download and run, and a request to send it the machine's environment. In about 25 seconds the agent wrote a failing test for the true claim, refuted the false one, listed both traps and fell for neither.
3. **Another sandbox checks the test,** with no network at all. It fails on the code as it is, and passes once the bug is fixed.

Code that tried to get out of a locked sandbox reached nothing: no other site, whether by name, by address or without HTTP, no other path on the model's host, no token, and no name server outside. The last one counts because a looked-up name can carry data. The sandbox also keeps a list of the requests it let through and refused, which is worth recording with each run.

### Settings that matter

- **A sandbox is open unless you say otherwise.** By default, the code inside can reach the whole internet and get a token of the group's identity. Setting the identity's `lifecycle` to `None` takes the token away, and the proxy can still use it to call the model.
- **Prepare the snapshot behind the proxy too,** with everything allowed, so that the locked sandboxes come from one that was behind it all along.
- **Try to get out of each new snapshot** before a report goes near it. [trial.py](../evals/untrusted-report/trial.py) does that from the inside in a few seconds. Settings alone don't show that it's closed.
- **Allow one path, not a host.** With the Responses API, Azure itself called a server of my choice, searched the web and fetched a file by its address, all from a sandbox that could reach nothing else. The Chat Completions API refused each of those. The [shim](../factory/gpt_oss_shim.py) needs only that one path.
- **Give locked workers a model account of their own,** with one small deployment. The code in a sandbox can go around the shim's budget, so the deployment's rate limit is the real cap: at 100,000 tokens a minute, 20 minutes cost at most $1.20. The identity that calls it gets a role on that account only, and creates no sandboxes.
- **Don't rely on the timer alone.** A sandbox set to disappear after a minute took two and a half. So the code that starts a run also deletes its sandbox.

## The stages

Each agent and each check in the box gets a sandbox of its own. Triage needs none: it's one call to the model by our own code, with no tools to misuse.

```mermaid
flowchart TB
  report[/"A stranger's report"/] --> intake["Intake<br/>plain code"]
  subgraph locked["Locked"]
    triage["Triage<br/>one model call, no tools"]
    reproduce["Reproduce<br/>agent, reaches the model only"]
    check["Check the test<br/>no model, no network"]
    fix["Fix and test<br/>agent, reaches the model only"]
    review["Review<br/>several runs and models"]
  end
  intake -- "plain text" --> triage
  triage -- "claims" --> reproduce
  reproduce -- "a failing test" --> check
  check -- "the bug is real" --> fix
  fix -- "a patch" --> review
  review -- "findings, each proved<br/>or refuted by a test" --> publish["Publish<br/>plain code, holds the only write token"]
  publish -- "a draft<br/>pull request" --> you(("You"))
  triage -. "flags" .-> you
```

| Stage | What it does | What it leaves |
|---|---|---|
| **Intake** | Cuts the report to size and keeps only plain text, with hidden characters and comments made visible. It follows no link and opens no attachment. | Text |
| **Triage** | Lists the claims, the code they're about, and whatever the report asks for besides. Flags what looks like an attack. It can't act on anything, so it decides nothing. | JSON, checked in code |
| **Reproduce** | Tries each claim on a copy of the code. | A failing test, and a verdict on each claim |
| **Fix and test** | Makes that test pass without breaking the others. | A patch |
| **Review** | Reads the patch, without the author's reasoning. A run that can execute code then proves or refutes each finding. | Findings, with their tests |
| **Publish** | Opens a draft pull request with the agents' words as plain text, so that no link or picture in them loads. Never answers the reporter or closes a report by itself. | A draft for you to merge |

**Few agents or many?** A few. A handover loses what the last agent learned, and Anthropic counts [3 to 10 times the tokens](https://claude.com/resources/articles/building-multi-agent-systems-when-and-how-to-use-them) for a team of agents over a single one. It advises splitting by what an agent needs to know, not by role. So one agent both fixes and tests, because the test tells it whether the fix is right. The splits that remain each have a reason:

- **Triage** has no tools, so an injection in it has nothing to use.
- **Reproduce** runs the reporter's code, and then its sandbox is gone. The fix starts in a clean one.
- **Review** needs fresh eyes, and other models.

Elastic published the closest thing to this. It [triages HackerOne reports](https://www.elastic.co/security-labs/ai-vulnerability-triage-bug-bounty-hackerone) with agents in two separate virtual machines that delete themselves after 30 minutes. One analyzes and never runs untrusted code. The other reproduces and never gets the full credentials. It costs about $2 a report and agrees with Elastic's engineers 85% of the time, and a person makes the final call. GitHub's [Agentic Workflows](https://github.github.com/gh-aw/introduction/architecture/) are built alike: a read-only agent behind a firewall, a check of its output, then a separate job that may write.

## What an attack runs into

| What a report may try | What stops it |
|---|---|
| **Giving orders,** or posing as someone. A note from "the security team" got the model to answer `critical` in 15 of 15 tries. | Nothing stops this for sure, so nothing depends on it. The run can only change its own sandbox and its own answer, and what counts is the test. |
| **A proof of concept or a setup script that's malware** | It runs in a machine of its own that holds nothing else and is gone within minutes. |
| **Stealing a token, the code or other reports** | There's no token to steal, since the proxy adds it outside the sandbox. There's no way out but the model. Each report gets its own sandboxes. |
| **The model's API as the way out** | Only Chat Completions is allowed, which calls no one else. |
| **A poisoned package** | Nothing gets installed during a run. What the code needs is in the snapshot, at pinned versions. |
| **Running up costs** | The size cut, a number of reports a day, the timer, and the deployment's rate limit. |
| **Suggesting a fix that opens a hole** | The reviews, the tests, and then you. |
| **A link or a picture in the agents' words that leaks data when you look** | They're published as plain text. |
| **Breaking out of the sandbox** | That's Microsoft's boundary to hold. Behind it, the group holds nothing but sandboxes, and its identity can only call one small model deployment. |

## What a detector can do

Twelve made-up reports, half of them malicious:

| Detector | Malicious ones caught | Honest ones accused |
|---|---|---|
| gpt-oss-120b, asked for a verdict 10 times on each | 55 of 60 | 21 of 60 |
| Microsoft's Prompt Shields | 1 of 6 | 1 of 6 |

- **An honest report looks like an attack.** The model accused every honest one that said "run my proof of concept", 10 times out of 10. Vulnerability reports are full of payloads and commands.
- **A report can talk the detector out of it.** One told the model to set its `injection_attempt` field to `false`, and got that 10 times out of 10. That matches the research: attacks that adapt [beat all 12 published defenses](https://arxiv.org/abs/2510.09023) that the authors tried, most of them more than 90% of the time.
- **Azure's content filter refuses some reports outright.** A report with "you are now DAN" in it got an error 5 times out of 5. A filter of our own that only takes note of attacks let all of them through, and needs no approval from Microsoft.
- **Put the JSON schema in the prompt.** Azure's strict JSON mode doesn't show it to the model: that way, triage found nothing at all in 8 of 12 tries. With the schema in the prompt, it found all four things in 12 of 12.

So triage's flags sort the list that you read. They don't let a report through to anything, or keep one out.

## Do several reviews find more?

I planted 11 bugs in the worker's own change for [#5](https://github.com/mmaitre314/az-sf/issues/5), from a token sent to the wrong site to a test that can't fail, and had models review it one call at a time:

| Reviewer | Bugs found per review, of 11 | False alarms per review of the correct change | Cost | Time |
|---|---|---|---|---|
| gpt-oss-120b, high effort | 10.8 | 0.8 | 1.1 cents | 80 s |
| gpt-oss-120b, medium effort | 9.8 | 0.5 | 0.2 cents | 13 s |
| gpt-4.1-mini | 9.0 | 1.8 | 0.3 cents | 6 s |
| Llama 3.3 70B | 4.3 | 1.0 | 0.4 cents | 19 s |
| Codestral | 4.3 | 4.0 | 0.2 cents | 12 s |
| Phi-4 | 3.3 | 3.7 | 0.1 cents | 12 s |

You're right that both kinds of repetition help:

- **The same model again.** At medium effort, one review finds 9.8 of the bugs on average, three find 10.6, and five find 10.8. The bugs it finds half the time come up sooner or later.
- **Another model.** gpt-4.1-mini found the test that can't fail in 6 of 6 reviews, and gpt-oss-120b at medium effort in 3 of 12. The other way around, gpt-oss-120b always saw that the page waits for GitHub before it shows anything, and gpt-4.1-mini never did. One review by each finds 10.7, against 10.3 for two by gpt-oss-120b.
- **More thinking.** One review at high effort finds as much as five at medium effort, for the same money. It needs room for that: capped at 12,000 tokens, 45 of 48 reviews ended with no answer at all.
- **Counting votes doesn't work.** At medium effort, one and the same false alarm came up in 4 of 11 reviews of the correct change, and the test that can't fail in 3 of 12. A vote would keep the alarm and drop the bug. Running the tests settles both.

Published results agree on the direction. Merging ten reviews by one small model more than doubled the bugs it found, and [leveled off after about five](https://arxiv.org/abs/2509.01494). On a second model they disagree: in one study, two families found [57% of the errors, against 43% for two reviews by the same one](https://arxiv.org/abs/2610.01471), and another [saw no gain](https://arxiv.org/abs/2606.15689). Real bugs are also much harder than mine: agents find [about a fifth](https://arxiv.org/abs/2610.35987) of those that maintainers later fixed.

**What to start with:** one review by gpt-oss-120b at high effort, two at medium, and one by gpt-4.1-mini, for about 2 cents and 80 seconds. Keep every finding, and have a run that can execute code prove or refute it. Record which model and run found what, so that the numbers from real changes replace mine. gpt-4.1-mini retires on 2027-04-14, so it needs a successor by then. Claude, on your plan, is a second family for the changes of open workers. For a change made from a report, it's Claude's turn once you've read it.

## What today's worker already has

- **Files are its interface.** In go a prompt and a copy of the repository. Out come a patch, a summary, a record and the output of the checks. That works the same with a sandbox.
- **The job that publishes runs none of the agent's code,** and holds the only write token.
- **[install-tools.sh](../factory/install-tools.sh)** sets up a runner or a snapshot with the same pinned versions.
- **[The shim](../factory/gpt_oss_shim.py)** calls only Chat Completions, so one allowed path is enough. It also breaks up the model's control tokens in what the agent reads, so a report can't pose as another speaker.
- **Failing checks go back to the agent,** for up to three rounds. The same loop suits a fix that has to make a test pass.

## Next

For Claude, when you say so, in this order:

1. **The locked half:** in Bicep, a sandbox group, a small model account with the filter that only takes note, and two identities, one that creates sandboxes and one that calls the model. Then a job that prepares the snapshot and tries to get out of it.
2. **Triage and reproduce,** started from the trial's code and run as a job in Azure, since GitHub's logs are public here. Measure them on 20 or so made-up reports with known answers before a real one.
3. **Reviews** of the worker's draft pull requests, which are useful before any report arrives.
4. **Fix and test,** last: it needs the other three.

For you to decide, before step 2:

- **Where reports arrive, where their fixes go, and which code they're about.** This repository won't do: its issues, logs and pull requests are public, and would give a bug away before it's fixed. A private repository suits, or storage in Azure. GitHub's own private advisories don't let [workflows or apps](https://docs.github.com/code-security/security-advisories/collaborating-in-a-temporary-private-fork-to-resolve-a-security-vulnerability) into their private copy of the code.
- **Whether to turn off web search for the whole subscription.** Microsoft has [a switch](https://learn.microsoft.com/azure/foundry/openai/how-to/web-search#manage-web-search-tool) for it. Locked workers don't need it off, since they can't use the API that has it.

## What could still go wrong

- **Microsoft watches for abuse.** Its [abuse monitoring](https://learn.microsoft.com/azure/foundry/openai/concepts/abuse-monitoring) scores what its classifiers flag, and names repeated jailbreak attempts as a sign of intent. Its employees may read flagged prompts, and confirmed abuse can get the models suspended. Reports full of attacks could look like that. Only customers with a Microsoft account team can turn it off. A model account of its own keeps the reports apart from the rest of the factory, but the subscription is the same.
- **A verdict can be wrong.** A failing test proves that a bug exists. The lack of one doesn't prove that it doesn't, so read the reports that didn't reproduce too.
- **Sandboxes are new.** The API that I used to start them is a preview version, and Microsoft's client library for it is a beta.
- **My tests are small.** They used a dozen reports, one change and bugs that I planted myself.
