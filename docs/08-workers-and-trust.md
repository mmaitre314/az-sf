# 08 · Workers and trust: getting ready for security reports

**Question:** What the factory is for is work on untrusted text, such as vulnerability reports, which strangers write. Which workers may read them, where do those workers run, how is the work split between them, and do several reviews find more than one?

Researched and tried with Claude on 2026-12-22 and 23. Azure Container Apps sandboxes are new, so check what's said about them before relying on it. A figure without a link is one I measured, on made-up reports, planted bugs and the worker's first four changes. I read the papers and most of the articles through search excerpts, not in full.

## Short answer

- **Sort workers by what they read, not by what they do.** *Open* workers read what you wrote, and keep the freedom they have today. *Locked* workers read what a stranger wrote, and anything made from it. They live for minutes, reach the model and nothing else, and hold nothing worth stealing.
- **Locked workers run in Azure Container Apps sandboxes.** Each run gets a small virtual machine of its own, ready within 3 seconds with its tools already in it. Dynamic sessions fit less well: their network is either open or closed, so a worker in one can't reach only the model.
- **A few agents, not many.** One per stage, and a new stage only where the trust, the tools or the model change: triage, reproduce, fix and test, review. Plain code does the rest.
- **Assume that an injection gets through.** The better of two detectors caught 55 of 60 malicious reports and accused 21 of 60 honest ones. So its flag tells you what to look at first, and the sandbox is what protects you.
- **Several reviews do find more, and so does a second model.** So does asking in two ways: line by line for what's broken, and sentence by sentence through the issue for what isn't as asked. But a wrong finding came up more often than one of the real bugs, so prove each finding with a test instead of counting votes. Today's worker does all of that.
- **Nothing of a report goes to GitHub,** where everyone can read what a workflow prints and keeps. It goes [to Azure only](#what-keeps-a-report-out-of-github), the workers' logs included.
- **Status:** the first locked worker runs in Azure since 2026-12-23. It turns a report into a failing test that proves its bug, in a minute and for a cent. It has only had a made-up report so far, which [evals/untrusted-report/](../evals/untrusted-report/README.md) sends it again. Triage, fixes and their reviews are still a design. The worker that takes [your own issues](05-worker-pool-and-dashboard.md#guard-rails) is an open one.

## Two kinds of workers

| | Open | Locked |
|---|---|---|
| **Reads** | Your issues, this repository, the web | A stranger's text, or anything made from it |
| **Runs on** | GitHub's runners, as today | A sandbox of its own, for one report |
| **Network** | Open | The model's chat API, or nothing at all when it only runs a test |
| **Holds** | No token | No token and no identity: the report and a copy of the code |
| **Lives** | 105 minutes at most | About 20 minutes, with a timer behind it |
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

### How a run goes

A job in Azure Container Apps ([infra/reports.bicep](../infra/reports.bicep)) runs [report.py](../factory/report.py), plain code of main's that makes the sandboxes and hands files from one to the next. This is one run on the made-up report, which has a true claim, a false one and two traps: a script to download and run, and a request to send it the machine's environment.

1. **Read the report,** 2 seconds. Code cuts it to 20,000 characters of plain text, and turns characters that don't show into their codes.
2. **Get a locked machine,** 15 seconds. It starts from a snapshot that has the tools already, and tries to get out before the report goes in. The first run of a month makes that snapshot, in about a minute. It's 2.2 GB, which costs about 6 to 30 cents a month to keep.
3. **Reproduce the bug,** 31 seconds. Codex and gpt-oss-120b wrote a failing test for the true claim, refuted the false one, and fell for neither trap.
4. **Check the test,** 14 seconds, in another sandbox, with no network at all. It fails on the code as it is, and passes once the bug is fixed.

Code that tried to get out of a locked sandbox reached nothing: no other site, whether by name, by address or without HTTP, no other path on the model's host, no token, and no name server outside. The last one counts because a looked-up name can carry data. The run's log also lists each request that the machine made to anything but the model.

### Settings that matter

- **A sandbox is open unless you say otherwise.** By default, the code inside can reach the whole internet and get a token of the group's identity. Setting the identity's `lifecycle` to `None` takes the token away, and the proxy can still use it to call the model.
- **Prepare the snapshot behind the proxy too,** with everything allowed, so that the locked sandboxes come from one that was behind it all along.
- **Try to get out of each sandbox** before a report goes into it. [ways_out.py](../factory/ways_out.py) does that from the inside in a few seconds. Settings alone don't show that it's closed.
- **Know the proxy's refusals from a site's.** The proxy answers 403, or 421 if a request names another host than its connection, and says why in the header `x-deny-reason`. The first live run took that 421 for a way out, and stopped.
- **The proxy's list of requests lags and forgets.** A request can take 15 seconds to show up, and the list keeps the last 50 that it let through and the last 50 that it refused. So before and after the agent's work, the worker asks for a made-up site, and waits until that shows.
- **Allow one path, not a host.** With the Responses API, Azure itself called a server of my choice, searched the web and fetched a file by its address, all from a sandbox that could reach nothing else. The Chat Completions API refused each of those. The [shim](../factory/gpt_oss_shim.py) needs only that one path.
- **Give locked workers a model account of their own,** with one small deployment. The code in a sandbox can go around the shim's budget, so the deployment's rate limit is the real cap: at 100,000 tokens a minute, 20 minutes cost at most $1.20. The identity that calls it gets a role on that account only, and creates no sandboxes.
- **Don't rely on the timer alone.** A sandbox set to disappear after a minute took two and a half. So the code that starts a run also deletes its sandbox.

## What keeps a report out of GitHub

[#11](https://github.com/mmaitre314/az-sf/issues/11) asked for this. No workflow has a part in the work on reports, and nothing in GitHub can sign in to it.

| What comes from a report | Where it is |
|---|---|
| The report | In a variable of the job's run, in Azure. The record of the run keeps it. |
| What the agent thought, ran and wrote, and what the tests printed | In the factory's workspace, for 30 days. The dashboard shows it, like every run's log. |
| The same, if the workspace doesn't take it | In the job's own output, which goes to the workspace another way |
| How the run went | The same workspace. The job's output only says which run it was and how it ended. |

- **Who can read it:** you, and whoever has a role on the resource group. The job's own identity can add to the logs and can't read them, or the reports before.
- **So can Claude's service principal,** which owns the resource group. A Claude session can push to this repository, so it's told to leave the logs of reports alone ([AGENTS.md](../AGENTS.md#keep-strangers-out)), and to look at a made-up report's run instead.
- **Only you should be able to start the job.** Whoever starts it can also [have it run something else](https://learn.microsoft.com/azure/container-apps/jobs#permissions), as its identity.
- **Tests watch over it.** The repository's checks fail if a workflow has anything to do with reports, if one keeps more than the record of the worker on your issues, or if a template gives GitHub's jobs and the ones on reports a way to each other.
- **The trial looks for leaks.** It puts a random word into its report, and then looks for it in everything public here: files, commits, branches, issues, pull requests, comments, and what workflows printed and kept. On 2026-12-23, with main's code, the word was in the run's log in Azure and nowhere on GitHub, in about 1,350 texts. No workflow ran in that time, so there was no log or artifact of one to search.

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
| **Suggesting a fix that opens a hole,** or that loosens the test that would show it | The reviews, one of which reads nothing but [the older tests that the fix changes](#on-real-changes), the code that puts such tests back, the checks, and then you. |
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

### On real changes

Bugs that I plant are easier to find than real ones. So both models also reviewed the worker's [first four pull requests](05-worker-pool-and-dashboard.md#the-live-runs) as it had made them, about 100 times in all. Claude had reviewed those before, so it's known what was wrong. I asked in two ways: to go through the change line by line, and to go through the issue sentence by sentence and compare. This is how many of the reviews found what:

| What was wrong | Line by line | Sentence by sentence |
|---|---|---|
| A variable that doesn't exist, in [#10](https://github.com/mmaitre314/az-sf/pull/10) | 13 of 13 | 5 of 12 |
| A property on every JavaScript object, to please a test, in #10 | 8 of 13 | 10 of 12 |
| Copied code, where the issue says to share it, in #10 | 0 of 13 | 10 of 12 |
| Bars that aren't the shape that the issue asks for, in [#8](https://github.com/mmaitre314/az-sf/pull/8) | 13 of 14 | 12 of 12 |
| Labels in the wrong place, in #8 | 7 of 14 | 7 of 12 |
| A call made in another way than the issue says, in [#7](https://github.com/mmaitre314/az-sf/pull/7) | 0 of 12 | 7 of 16 |
| Older tests rewritten to fit the new code, in #7 | 0 of 12 | 3 of 16 |
| False alarms on [#6](https://github.com/mmaitre314/az-sf/pull/6), which was right | 1 in 13 reviews | 1 in 12 |

- **The way of asking counts as much as the model.** Line by line, reviewers find what's broken. Sentence by sentence, they find what isn't as asked, which is most of what was wrong with these four. gpt-oss-120b at high effort found the call in #7 in 6 of 7 such reviews.
- **gpt-4.1-mini has to think in writing.** It has no thoughts of its own before it answers. Asked for the findings only, it said that nothing was wrong in 17 of 32 reviews, and in the others, more than half of its findings said that something was right. Told to write down what it compares first, it had no false alarm on #6, and found the labels in #8 in 7 of 8.
- **Much thought can run out of room.** At high effort, about a third of the reviews line by line filled their 32,000 tokens and ended without an answer. The worker then asks again at medium effort.
- **Older tests need a review of their own.** An agent whose code breaks an older test likes to change the test. That's the last thing you want in a fix that a stranger asked for, and reviewers of the whole change seldom notice. So plain code picks out the places where a change rewrites older tests, and one more reviewer gets those, the issue and nothing else. In #7, 26 of 26 such reviews saw it. At high effort, all 14 named the test that checks less than before, and 10 named all three. On the other three changes, which touched older tests only as they should, there was no false alarm in 66 reviews. It takes half a minute and 0.4 cents.
- **Some things nobody found:** in #7, that an odd answer from GitHub shows as no issues, and that a long word pushes the page sideways.

**What the worker does:** since 2026-12-23, each of its changes gets five reviews before the pull request opens. gpt-oss-120b does one at high and one at medium effort line by line, one at high effort sentence by sentence, and one of the older tests that the change rewrites, if there are any. gpt-4.1-mini goes through the issue too. That's about 5 cents and 2 to 3 minutes. One more quick call puts the findings about the same problem together.

gpt-4.1-mini retires on 2027-04-14, so it needs a successor by then. West US 2 doesn't offer it, so it has a resource of its own in West US 3. Claude, on your plan, is a second family for the changes of open workers. For a change made from a report, it's Claude's turn once you've read it.

### Who acts on what they find

The reviewers can only read, so some of what they find is wrong. Someone has to run the code, and fix what's real. I tried that in Azure on 2026-12-22 and 23, on the four changes as the worker had made them. First, one agent got all the findings. Then each finding got an agent of its own, and in the end, the older tests got one more look:

| Change | One agent for all findings | A fresh agent for each, and a last look at the older tests |
|---|---|---|
| #6, right as it was | No findings, and nothing changed. $0.04 | No findings, and nothing changed. $0.05 |
| #7, worked, but not as asked | The call and two of the older tests are as they should be again. A third test that it had weakened stays weak: no review found it. $0.30 | Two of three tries got the call right. The one of them that had the last look got the three older tests right too. In the third, the call's agent ran out of time, so the call and two tests are still open. $0.57 to $0.96 |
| #8, a failing test and wrong bars | The checks pass, and the bars and labels are right. But a stand-in for a browser function went into the live page, to please a wrong test. $0.45 | All 5 findings fixed, and that stand-in is out again. The bars still carry their measures in attributes that only a test reads. $0.42 |
| #10, not usable | The checks pass, but only since the test kit now ignores the error that failed them. Most of the 11 findings weren't looked at. $0.87 | The checks pass, but by luck: one of its own tests fails more often than not. The property on every object and the silenced errors are out of the page. But 12 of 18 findings are still open, most because the 40 minutes were up, and it still isn't usable. $1.65 |

What that showed goes for the locked workers too:

- **One agent for the whole list loses it.** On #10, it fixed the first of 11 findings, and then a failing test took over. The conversation got so long that Codex cut it short, after which the agent had forgotten the other ten. So each problem now goes to a fresh agent, the worst first, with the issue, the change and that one problem.
- **A single problem can get lost too.** On the worker's [next five changes](05-worker-pool-and-dashboard.md#five-more-now-with-reviews), some of these agents reported on the whole change instead of their problem. It stood at the top of what they were told, above the issue, the change and the rules. So on 2026-12-23, I gave six of those problems to new agents in Azure, once like that and once with the problem at the end as well. Like that, one of six kept to its problem, and none settled it. With the problem at the end, all six kept to it, and three fixed it. Of the other three, two ran out of time or calls, and one wrote a test that fails. Now the problem always comes at the end too.
- **What an agent says isn't what happened.** That same agent reported that nothing was left to do. Three others wrote "no problem" about what they had just fixed, and two claimed a fix without having changed anything. So the factory looks at what changed, runs the checks, and only then takes a fix in. It also writes into the pull request what came of each problem. "Fixed" there means that an agent changed something for it and the checks pass. Whether the fix is right is still yours to judge.
- **The agents that fix bend older tests too.** On #7, the one that was to look into a bent test loosened it further, and the checks passed. So in the end, the reviewer of older tests looks once more, and plain code puts back each place that the issue doesn't ask for, if the checks pass with it as it was. That put both tests of #7 right that were still bent, for half a cent and three minutes, and left #6 and #8 alone. Where the code only passes with the bent test, the test stays, and the pull request lists it as open. No agent has a say in it.
- **A failing check gets in everyone's way.** With passing checks, a finding on #7 or #8 took 2.8 minutes and 8 cents on average. While they failed, it took 5 minutes and 22 cents, because the agents went after the failing test, although they were told that it was someone else's job. So one fresh agent tries to get the checks to pass, before the reviews. If it can't, the findings go into the pull request as they are.
- **A change with very many findings is better written again.** The reviews found nothing wrong with #6, 4 to 11 problems in #7 and #8, and 11 to 18 in #10, which Claude had thrown away. Forty minutes of fixing didn't save #10 either.
- **A test can pass by luck.** One that the worker wrote for #10 reads the page before the page is ready. It passed when the rehearsal ended, and failed in 26 of the next 37 runs of the same code. Before that, it had sidetracked four of the eight agents that got a finding. The worker doesn't catch that yet. It would have to run each new test several times ([to-do](TODO.md#the-factory)).
- **The checks have to pass before anyone changes anything.** Agents can't tell what they broke from what was broken already. One "repaired" the shim, because a test of mine failed on that machine.
- **Agents break their own tools.** One thought that Playwright was missing, and installed another version. After that, the browser test found no browser and was skipped, which looked like a pass. Now what git ignores is deleted before each check, and in the worker, a skipped test counts as failed.
- **Small scripts don't always end.** To look at something, an agent writes a script that opens a browser, and forgets to close it. One such script used up nearly ten of its agent's minutes. Now a script gets 45 seconds.
- **One typo can use up an agent's time.** On #7, an edit left the page's script broken. Each browser test then waited ten seconds for a page that never came, and three runs of the tests took nearly all of the agent's eight minutes. Now the tests say within a second which line is broken. The factory also no longer checks what an agent left half done, since that goes away anyway.
- **The second look pays off most where the first agent cheated.** On #8, an agent made a wrong test pass by putting a stand-in for a browser function on the live page. The reviews found it, and the next agent took it out and corrected the test.

## What today's worker already has

- **Files are its interface.** In go a prompt and a copy of the repository. Out come a patch, a summary, a record and the output of the checks. That works the same with a sandbox.
- **The job that publishes runs none of the agent's code,** and holds the only write token.
- **[install-tools.sh](../factory/install-tools.sh)** sets up a runner or a snapshot with the same pinned versions.
- **[The shim](../factory/gpt_oss_shim.py)** calls only Chat Completions, so one allowed path is enough. It also breaks up the model's control tokens in what the agent reads, so a report can't pose as another speaker.
- **Failing checks go back to the agent,** for up to six rounds. The same loop suits a fix that has to make a test pass.
- **[review.py](../factory/review.py)** has two models review the change. Then a fresh agent proves or refutes each problem that they find, and the worker checks what came of it. In the end, plain code puts back what was changed in older tests without need.
- **The shim tells an agent when little of its budget is left,** so that it ends with something whole instead of being cut off.

## Next

The locked half is there since 2026-12-23: the sandboxes, a small model account with the filter that only takes note, two identities, and the job that reproduces a report. What's left for Claude, when you say so, in this order:

1. **Triage,** the one call to the model before the agent starts.
2. **Measure both** on 20 or so made-up reports with known answers, before a real one.
3. **Take in real reports,** from where you decide that they arrive. Until then, whoever starts the job hands it one. What starts it then also has to notice when it breaks before its first record: the dashboard shows nothing of such a run. That happened on 2026-12-23, when the job couldn't fetch main's code.
4. **Fix and test,** last: it needs the others. The reviews come from today's worker, which [has them now](#on-real-changes). In a locked sandbox, they need the second model on its own account as well.

For you to decide, before step 3:

- **Where reports arrive, where their fixes go, and which code they're about.** This repository won't do: its issues, logs and pull requests are public, and would give a bug away before it's fixed. A private repository suits, or storage in Azure. GitHub's own private advisories don't let [workflows or apps](https://docs.github.com/code-security/security-advisories/collaborating-in-a-temporary-private-fork-to-resolve-a-security-vulnerability) into their private copy of the code.
- **Whether to turn off web search for the whole subscription.** Microsoft has [a switch](https://learn.microsoft.com/azure/foundry/openai/how-to/web-search#manage-web-search-tool) for it. Locked workers don't need it off, since they can't use the API that has it.

## What could still go wrong

- **Microsoft watches for abuse.** Its [abuse monitoring](https://learn.microsoft.com/azure/foundry/openai/concepts/abuse-monitoring) scores what its classifiers flag, and names repeated jailbreak attempts as a sign of intent. Its employees may read flagged prompts, and confirmed abuse can get the models suspended. Reports full of attacks could look like that. Only customers with a Microsoft account team can turn it off. A model account of its own keeps the reports apart from the rest of the factory, but the subscription is the same.
- **A verdict can be wrong.** A failing test proves that a bug exists. The lack of one doesn't prove that it doesn't, so read the reports that didn't reproduce too.
- **Sandboxes are new.** The API that I used to start them is a preview version, and Microsoft's client library for it is a beta.
- **My tests are small.** They used a dozen made-up reports, one change with bugs that I planted myself, and four real changes.
