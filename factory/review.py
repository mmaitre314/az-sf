#!/usr/bin/env python3
"""Has several models review an agent's change before it becomes a pull request, each on its own.

Usage: python3 review.py [--older-tests] ISSUE_JSON DIFF FILES NOTES LOG RULES... >FOUND

ISSUE_JSON is the issue as GitHub's API returns it, DIFF the change, FILES the same with the whole of each changed file,
and RULES the files with what the author had to follow. The reviewers don't see the author's reasons, so that they judge
what's there. They can't run anything, and some of what they find will be wrong: the worker has an agent prove or refute
each finding by running code. So every finding counts, however many reviewers have it. docs/08 has the tests behind this.

Agents like to change an older test until it fits their code, and a reviewer of the whole change seldom notices. So one more
reviewer gets the places where the change rewrites older tests, and nothing else of it. With --older-tests, that's the only
one: it's for the end, since the agents that settle the findings do the same.

Several of them often find the same thing. So one more call says which findings are about the same problem.

Prints JSON: how many `reviews` there were, and the `problems` they found, the worst first. Each problem is a list of what
the reviewers said about it, in Markdown. With --older-tests, FOUND has `places` instead: what's wrong with each, and its part
of the diff, for `git apply --reverse`. Adds a line for each review to NOTES, which steps.py puts in the run's log, and
one for each model call to LOG, in the shim's format, for telemetry.py. A review that fails doesn't stop the others, and
says so in its line.

The models are deployments behind FACTORY_OPENAI_BASE_URL, and in main.bicep's second account. The script signs in with the
Microsoft Entra token that REVIEW_TOKEN_COMMAND prints. No keys.
"""
import concurrent.futures, http.client, json, os, re, subprocess, sys, threading, time, urllib.error, urllib.request

# What to ask each model, and its way through the change: see WAYS. One review with much thought finds about as much as five
# quick ones, and another family finds what gpt-oss-120b misses.
REVIEWERS = [
    ({"model": "gpt-oss-120b", "reasoning_effort": "high"}, "change"),
    ({"model": "gpt-oss-120b", "reasoning_effort": "medium"}, "change"),
    ({"model": "gpt-oss-120b", "reasoning_effort": "high"}, "issue"),
    ({"model": "gpt-4.1-mini"}, "issue"),
    ({"model": "gpt-oss-120b", "reasoning_effort": "high"}, "older tests"),
]
TEST = re.compile(r"(^|/)(tests?/|test_[^/]*$|[^/]*[._]test\.\w+$)")  # a test's path, or that of its stand-ins and data
SORTER = {"model": "gpt-oss-120b", "reasoning_effort": "medium"}
MAX_REPLY = 32000  # tokens, thoughts included. A third of the reviews with much thought take 28,000 or more.
WITHIN = int(os.environ.get("REVIEW_WITHIN") or 600)  # seconds for a review, with all its tries
SORT_WITHIN = 120  # seconds to find out which findings are the same. The agent can do without.
BUSY = (401, 403, 408, 429, 500, 502, 503, 504)  # answers worth asking again after, as while a new role takes effect
FIELDS = ("file", "code", "problem", "severity")
RANKS = {"high": 0, "medium": 1, "low": 2}

ASK = """You review a change before it's merged. A coding agent made it for the issue below. You see the issue, the rules \
that the agent had to follow, and the change as a diff.

{way}

Leave out matters of taste, what was there before the change, and anything you can't point to in the change. List only \
what's wrong, never what's right. If nothing is wrong, the list is empty.

{answer}, like this:
{"findings": [{"file": "path", "code": "the line it's about", "problem": "what's wrong, and what happens because of it", \
"severity": "high, medium or low"}]}
"""
# The ways through it. Line by line, reviewers find what's wrong in the code, for which they get the whole files. Sentence
# by sentence, they find what isn't as the issue says, and more of it if they only see what changed.
WAYS = {
    "change": """Go through the change line by line, and find what's wrong with it:
- bugs, and what happens because of them
- security problems
- places where it doesn't do what the issue asks, or breaks a rule
- tests that don't test what they should, and older tests that it changed to fit the code""",
    "issue": """Go through the issue sentence by sentence, then through the rules. For each thing that a sentence asks for, \
names, limits or forbids, find the lines of the change that it's about, and compare them with its exact words. Find:
- what's missing
- what's done in another way than the sentence says, even if it seems to work as well
- what goes further than the issue asks
- each test that was there before and that the change rewrites, unless the issue says to change that test""",
    "older tests": """The change rewrites or removes lines of tests that were there before. Below are only those places, \
numbered, out of a bigger change. A test that was there before says how the program has to behave, so a change may only touch it where \
the issue asks for something else. Go through the places one by one, and look for the sentence of the issue that calls for \
each. Find:
- each older test that was changed to fit the new code, though no sentence of the issue asks for what it now says
- each older test that now checks less than it did
Test data, stand-ins and lists that only gain what the issue adds are fine.""",
}

SORT = """Several reviewers went through the same change, each on its own. Below is all that they found, numbered. Some of \
them found the same problem, and put it in other words or point at another line. Put the findings about the same problem \
together: the ones that a single fix would settle. Findings about different problems stay apart, also when they're about \
the same lines.

Answer with JSON only, with each number in it once. If 2 and 5 are about the same problem, and the others aren't, like this:
{"problems": [[1], [2, 5], [3], [4]]}

# The findings

"""


def older_tests(diff):
    """The places where a diff rewrites, removes or renames tests that were there before, each as a diff of its own."""
    places = []
    for file in re.split(r"^(?=diff --git )", diff, flags=re.M):
        head, *hunks = re.split(r"^(?=@@ )", file, flags=re.M)
        before = re.search(r"^(--- a/|rename from )(.*)$", head, re.M)  # a new file has neither
        if before and TEST.search(before[2]):
            places += [head + hunk for hunk in hunks if re.search("^-", hunk, re.M)] or [head] * (before[1] == "rename from ")
    return places


def question(reviewer, way, issue, change, rules):
    """What a reviewer gets to read. `change` has the change's text for each way through it."""
    # Without thoughts of its own, a model has to think in writing, or it soon says that nothing is wrong.
    answer = "Answer with JSON only" if "reasoning_effort" in reviewer else (
        "Write down what you check as you go, point by point, with what you compared and what came of it. Then end with JSON")
    asked = ASK.replace("{way}", WAYS[way]).replace("{answer}", answer)
    if way == "older tests":
        asked = asked.replace('[{"file"', '[{"place": 1, "file"')
    return "\n\n".join([asked,
                        f"# The issue: {issue['title']}\n\n{issue.get('body') or ''}",
                        "# The rules\n\n" + "\n\n".join(rules), f"# The change\n\n{change[way]}"])


def last_list(name, text):
    """The last list of that name in a reply, or None if it holds none."""
    for start in reversed([match.start() for match in re.finditer(rf'\{{\s*"{name}"', text)]):
        try:
            # Not strict, since models leave raw newlines and tabs in JSON strings
            found = json.JSONDecoder(strict=False).raw_decode(text, start)[0][name]
        except ValueError:
            continue
        if isinstance(found, list):
            return found
    return None


def findings_in(text):
    """The findings in a reply, or None if it holds no list of them."""
    found = last_list("findings", text)
    return found if found is None else [
        {k: str(f.get(k) or "").strip() for k in (*FIELDS, *["place"] * ("place" in f))} for f in found
        if isinstance(f, dict) and f.get("problem") and str(f.get("severity") or "").lower() != "none"]


def sort(found, groups):
    """A list of findings for each problem, the worst first. `groups` has their numbers, from 1. What it leaves out stays."""
    def rank(finding):
        return RANKS.get(finding["severity"].lower(), RANKS["medium"])

    left = dict(enumerate(found, 1))
    problems = [[left.pop(n) for n in group if isinstance(n, int) and n in left] for group in groups if isinstance(group, list)]
    problems = [sorted(problem, key=rank) for problem in [*problems, *([finding] for finding in left.values())] if problem]
    return sorted(problems, key=lambda problem: (rank(problem[0]), problem[0]["file"]))


def said(finding):
    """A finding in one line of Markdown."""
    code = " ".join(finding["code"].split())[:200]
    ticks = "`" * (1 + max(map(len, re.findall("`+", code)), default=0))  # more than the code has in a row
    pad = " " * (len(ticks) > 1)
    at = f", at {ticks}{pad}{code}{pad}{ticks}" if code else ""
    severity = f" ({finding['severity']})" if finding["severity"] else ""
    return f"`{finding['file']}`{at}: {' '.join(finding['problem'].split())}{severity}"


def listed(problems):
    """The problems as a numbered list in Markdown, each with all that was said about it."""
    lines = []
    for n, problem in enumerate(problems, 1):
        lines += [f"{n}. {said(problem[0])}"] if len(problem) == 1 else [
            f"{n}. Found {len(problem)} times:", *(f"   - {said(finding)}" for finding in problem)]
    return "\n".join(lines)


def address(model):
    """Where to ask a model. gpt-4.1-mini is in main.bicep's second account, named after the first."""
    base = os.environ["FACTORY_OPENAI_BASE_URL"].rstrip("/")
    return (re.sub(r"^(https://[^.]+)", r"\1-reviewer", base) if model == "gpt-4.1-mini" else base) + "/chat/completions"


def refusal(answer):
    """The code that Azure gives for a refusal. Its message can name our accounts and identities, and the log is public."""
    try:
        return str(json.loads(answer.read())["error"]["code"])[:100]
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):
        return "no reason given"


def ask(reviewer, text, token, log, read=findings_in, within=None):
    """What `read` finds in a model's reply. Asks again while the service is busy, and after a reply where it finds None."""
    url = address(reviewer["model"])
    deadline, wait = time.time() + (within or WITHIN), 5
    while True:
        asked, usage, found, again = time.time(), {}, None, True
        body = {**reviewer, "max_completion_tokens": MAX_REPLY, "messages": [{"role": "user", "content": text}]}
        try:
            request = urllib.request.Request(url, json.dumps(body).encode(), {
                "Authorization": f"Bearer {token}", "Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=max(1, deadline - asked)) as response:
                reply = json.load(response)
            usage, choice = reply.get("usage") or {}, reply["choices"][0]
            found = read(choice["message"].get("content") or "")
            outcome, problem = "text", f"no list in its reply, which ended with {choice.get('finish_reason')}"
            if choice.get("finish_reason") == "length" and "reasoning_effort" in reviewer:
                reviewer = {**reviewer, "reasoning_effort": "medium"}  # it thought until its reply was full, and would again
        except urllib.error.HTTPError as e:
            outcome, problem = str(e.code), f"HTTP {e.code}: {refusal(e)}"
            again, after = e.code in BUSY, e.headers.get("Retry-After") or ""
            wait = max(wait, int(after) if after.isdigit() else 0)
        except (OSError, http.client.HTTPException, ValueError, LookupError, TypeError, AttributeError) as e:
            outcome, problem = "error", type(e).__name__
        log({"time": round(asked, 1), "path": "/openai/v1/chat/completions", "model": reviewer["model"], "tries": [outcome],
             "ms": round((time.time() - asked) * 1000), "usage": {
                 "input": usage.get("prompt_tokens", 0), "output": usage.get("completion_tokens", 0),
                 "cached": (usage.get("prompt_tokens_details") or {}).get("cached_tokens", 0),
                 "reasoning": (usage.get("completion_tokens_details") or {}).get("reasoning_tokens", 0)}})
        if found is not None:
            return found
        if not again or time.time() + wait > deadline:
            raise RuntimeError(problem)
        time.sleep(wait)
        wait = min(2 * wait, 60)


def name(reviewer, way):
    effort, how = reviewer.get("reasoning_effort"), {"change": "line by line", "issue": "against the issue"}
    return f"{reviewer['model']}{f' at {effort} effort' if effort else ''}, {how.get(way, f'on the {way}')}"


def many(n, one):
    return f"{n or 'no'} {one}{'s' * (n != 1)}"


def written(finding):
    where = f"{finding['file']}: {finding['code']}" if finding["code"] else finding["file"]
    return f"{where}\n{finding['problem']}" + (f" ({finding['severity']})" if finding["severity"] else "")


def by_place(found, places):
    """What's wrong with each of the places, with its diff. What isn't about any of them has none."""
    said_of = {n: [] for n in range(len(places) + 1)}
    for finding in found:
        for n in {int(n) for n in re.findall(r"\d+", finding.get("place", ""))} & said_of.keys() or {0}:
            said_of[n].append(said(finding))
    return [{"problem": " ".join(said_of[n]), "diff": diff} for n, diff in enumerate(["", *places]) if said_of[n]]


def main(argv):
    last_look = argv[1:2] == ["--older-tests"]
    if last_look:
        del argv[1]
    if len(argv) < 6:
        sys.exit(__doc__)
    issue, diff, files, *rules = (open(path, errors="replace").read() for path in (*argv[1:4], *argv[6:]))
    issue, places = json.loads(issue), older_tests(diff)
    change = {"issue": diff, "change": files,
              "older tests": "\n".join(f"Place {n}:\n\n{place}" for n, place in enumerate(places, 1))}
    token = subprocess.run(os.environ["REVIEW_TOKEN_COMMAND"], shell=True, capture_output=True, text=True).stdout.strip()
    lock = threading.Lock()

    def add(path, row):
        with lock, open(path, "a") as f:
            f.write(json.dumps(row) + "\n")

    def log(row):
        add(argv[5], row)

    def note(text, output, started, failed=False):
        add(argv[4], {"time": time.time(), "kind": "review", "text": text, "output": output, "exit": int(failed),
                      "ms": round((time.time() - started) * 1000)})

    def review(reviewer, way):
        """A reviewer's findings, or None if it gave none."""
        started, who = time.time(), name(reviewer, way)
        try:
            found = ask(reviewer, question(reviewer, way, issue, change, rules), token, log)
        except RuntimeError as e:
            return note(f"{who}: no review", str(e), started, failed=True)
        note(f"{who}: {many(len(found), 'finding')}", "\n\n".join(map(written, found)), started)
        return found

    reviewers = [(reviewer, way) for reviewer, way in REVIEWERS if change[way] and (way == "older tests" or not last_look)]
    with concurrent.futures.ThreadPoolExecutor(len(REVIEWERS)) as pool:
        reviews = [found for found in pool.map(review, *zip(*reviewers)) if found is not None]
    found, groups, started = [finding for findings in reviews for finding in findings], [], time.time()
    if last_look:
        if not places:
            note("the change rewrites no older tests", "", started)
        wrong = by_place(found, places)
        if reviewers and not reviews:
            wrong = [{"problem": f"The change rewrites older tests in {many(len(places), 'place')}, and the review of them failed.", "diff": ""}]
        return print(json.dumps({"reviews": len(reviews), "places": wrong}, indent=1))
    if len(found) > 1:
        numbered = "\n".join(f"{n}. {written(finding)}" for n, finding in enumerate(found, 1))
        try:
            groups = ask(SORTER, SORT + numbered, token, log, lambda text: last_list("problems", text), SORT_WITHIN)
        except RuntimeError as e:
            note("some findings may be the same", str(e), started, failed=True)
    problems = sort(found, groups)
    if groups:
        note(f"{many(len(problems), 'different finding')} among the {len(found)}", listed(problems), started)
    print(json.dumps({"reviews": len(reviews), "problems": [list(map(said, problem)) for problem in problems]}, indent=1))


if __name__ == "__main__":
    main(sys.argv)
