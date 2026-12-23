"""Tests for what factory/worker.sh does with a change once it's written: the reviews, and the agents that settle what the
checks and the reviews find. They use the stand-ins of test_worker.py."""
import json
import os
import re

import pytest

from test_review import TYPO, models, says  # noqa: F401, the second one is a fixture
from test_worker import progress, rounds_of, run, stages_of, work  # noqa: F401, two are fixtures


def test_an_agent_of_its_own_settles_each_finding(work, models, tmp_path):  # noqa: F811
    _, home, out = work("more\n", 2, fixes=[("fix\n", "Fixed: it's 0\nnow."), ("", "**No problem:** `helo` is a name.")],
                        FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"], MAX_CALLS="1", FIX_MAX_CALLS="1")
    questions = [body["messages"][0]["content"] for _, _, body in models.asked if "You review a change" in str(body["messages"][0])]
    assert len(questions) == 4
    for question in questions:
        assert "# The issue: Write\n\nLines." in question and "You're the factory's worker" in question and "Be brief." in question
        assert "\n+more" in question and ("\n line 1\n" in question) is ("Go through the change" in question)
    author, again, first, second = rounds_of(home)
    for agent, problem, change, once_more in (
            (first, "- `b.py`, at `return n`: Always n. Never 0. (high)\n- `b.py`, at", "+more\n+more\n",
             "`b.py`, at `return n`: Always n. Never 0. (high) Found 3 times."),
            (second, "- `a.py`, at `helo`: A typo. (low)\n\n#", "+more\n+more\n+fix\n", "`a.py`, at `helo`: A typo. (low)")):
        assert "resume" not in agent["args"], "it doesn't know what the others thought"
        prompt = agent["args"][-1]
        assert prompt.startswith("Settle a finding from the reviews of the change for issue #7 of this repository: Write\n\n"
                                 "You have 8 minutes and 1 commands for it. Your fix only goes in if factory/checks.sh passes "
                                 "with it.\n\n# The problem\n\n" + problem)
        assert "\n\n# The issue\n\nLines.\n\n# The change, as it is now\n\ndiff --git" in prompt and change in prompt
        assert "Your job is the one problem at the top" in prompt and "Round 2." not in prompt
        assert prompt.endswith("\n\n# Once more: the problem that is your job\n\n" + once_more), "or it takes on the whole issue"
        assert agent["last"].startswith("The change\n") and change in agent["last"], "all of it is in the last commit"
        assert agent["before"].endswith("line 19\n"), "and what was there before in the one before it"
    assert "A typo" not in first["args"][-1] and "Always n" not in second["args"][-1]
    assert (author["answer"], first["answer"], second["answer"]) == (200, 200, 200), "each agent has its own budget of model calls"
    assert "model calls" in again["answer"], "and no more than that"
    limits = [int(seconds) for seconds in re.findall(r"timeout (\d+) codex exec", (tmp_path / "sudo").read_text())]
    warned = [body["messages"][-1]["content"] for _, _, body in models.asked if body["messages"][0]["content"] == "Hi"]
    minutes = [float(re.search(r"and ([\d.]+) minutes", warning)[1]) for warning in warned]
    # A slow machine may take a few seconds of it before the agent starts.
    assert limits == [pytest.approx(limit, abs=30) for limit in (1800, 1800, 480, 480)], "and its own time"
    assert minutes == [pytest.approx(limit, abs=0.5) for limit in (30, 8, 8)], "of which each hears"
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == (
        "passed", "all 1 passed; 4 reviews, 2 findings: 1 fixed, 1 no problem")
    patch = (out / "patch.diff").read_text()
    assert "\n+more\n+more\n+fix\n" in patch
    assert (out / "summary.md").read_text() == """Round 2.

## Reviews

What the checks and the reviews found in that version, and what came of it, open problems first:

1. `b.py`, at `return n`: Always n. Never 0. (high) Found 3 times.
   **Fixed:** it's 0 now.
2. `a.py`, at `helo`: A typo. (low)
   **No problem:** `helo` is a name.
"""
    assert stages_of(out) == ["Setting up", "Checking main as it is", "Writing the change", "Fixing what the checks found",
                              "Reviewing the change", "Finding 1 of 2", "Finding 2 of 2", "Looking at the older tests once more"]
    steps = [json.loads(line) for line in (out / "steps.jsonl").read_text().splitlines()]
    assert [(step["Text"], step["Output"], step["ExitCode"]) for step in steps if "of 2: " in step["Text"]] == [
        ("Finding 1 of 2: fixed", "it's 0 now.", 0), ("Finding 2 of 2: no problem", "`helo` is a name.", 0)]
    assert [step["Kind"] for step in steps].count("checks") == 4, "not again after an agent that changed nothing"
    assert progress(out) == [("done", "main's checks pass"), ("done", "all 1 passed, in round 2"), ("done", "4 reviews, 2 findings"),
                             ("done", "1 fixed, 1 no problem")]


@pytest.mark.parametrize("adds, says, came_of_it", [
    ("bad\n", "Fixed: all.", "the checks fail with the agent's fix, so it isn't in the change."),
    ("given up\n", "Fixed: all.", "the agent didn't get done with it."),
    ("", "Fixed: all.", "the agent changed nothing, but says that it fixed this: all."),
    ("undo\n", "Fixed: all.", "the agent took back the whole change, so its version isn't kept."),
    ("half\n", "Open: only half of it.", "only half of it."),
    ("", "I looked at it.", "I looked at it."),
    ("", "Open: " + "a" * 700, "a" * 600),
    ("", "", "the agent said nothing."),
])
def test_a_fix_only_goes_in_if_its_done_and_the_checks_pass(work, models, adds, says, came_of_it):  # noqa: F811
    _, home, out = work("more\n", 0, fixes=[(adds, says), ("fix\n", "I corrected it.")], ROUNDS="2",
                        FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    author, *tries, second = rounds_of(home)
    assert len(tries) == 1 + (adds == "bad\n"), "it gets to see what the checks find"
    assert "+more\n" in second["last"] and (not adds or f"+{adds}" not in second["last"]), "the next one starts from the last good version"
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == ("passed", "all 1 passed; 4 reviews, 2 findings: 1 fixed, 1 open")
    steps = [json.loads(line) for line in (out / "steps.jsonl").read_text().splitlines()]
    assert [(step["Text"], step["ExitCode"]) for step in steps if "of 2: " in step["Text"]] == [
        ("Finding 1 of 2: open", 1), ("Finding 2 of 2: fixed", 0)]
    assert [step["Kind"] for step in steps].count("checks") == 3 + {"bad\n": 2, "undo\n": 1, "half\n": 1}.get(adds, 0), (
        "none after an agent that changed nothing, or whose time was up: what it left half done goes away")
    patch = (out / "patch.diff").read_text()
    assert patch.endswith("\n+more\n+fix\n") and re.findall(r"\+\+\+ b/(.+)", patch) == ["fix.txt", "more.txt", "old.txt", "work.txt"]
    assert (out / "summary.md").read_text().endswith(f"\n   **Open:** {came_of_it}\n2. `a.py`, at `helo`: A typo. (low)\n"
                                                     "   **Fixed:** I corrected it.\n")


def test_an_agent_that_calls_its_own_fix_no_problem_still_fixed_it(work, models):  # noqa: F811
    _, _, out = work("more\n", 1, fixes=[("fix\n", "No problem: I added a line."), ("", "No problem: it's a name.")],
                     FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == ("passed", "all 1 passed; 4 reviews, 2 findings: 1 fixed, 1 no problem")
    assert (out / "patch.diff").read_text().endswith("\n+more\n+fix\n")
    assert "\n   **Fixed:** I added a line.\n2. `a.py`" in (out / "summary.md").read_text()


@pytest.mark.parametrize("seconds, came_of_them, left", [
    (300, ["**Open:** nothing was put back: see for yourself whether the issue asks for it.",
           "**Put back:** the checks pass with the older test as it was.",
           "**Open:** with the older test as it was, the checks failed: enough lines. So it's still as the agents left it."], ["line eighteen"]),
    (0, ["**Open:** nobody got to this one before the time was up."] * 3, ["line two", "line eighteen"]),
])
def test_the_factory_puts_back_the_older_tests_that_an_agent_bent_to_fit(work, models, seconds, came_of_them, left):  # noqa: F811
    bent = says(*({**TYPO, "problem": f"Bent {place}.", "place": place} for place in (0, 1, 2)))
    models.answers["gpt-oss-120b"] = lambda body: bent if "Place 1:" in str(body["messages"][0]) else says()
    _, home, out = work("more\n", 1, fixes=[("bend\n", "Fixed: it fits now.")], PUT_BACK_WITHIN=str(seconds),
                        FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    assert len(rounds_of(home)) == 2, "no other agent gets to touch them"
    record, summary = json.loads((out / "record.json").read_text()), (out / "summary.md").read_text()
    assert (record["Outcome"], record["Checks"]) == (
        "passed", "all 1 passed; 4 reviews, 1 finding: 1 fixed; older tests: " + ("2 open, 1 put back" if seconds else "3 open"))
    assert re.findall(r"^\d\. .*\n   (.*)", summary, re.M) == sorted(["**Fixed:** it fits now.", *came_of_them],
                                                                   key=lambda line: "Open" not in line), "open ones first"
    patch = (out / "patch.diff").read_text()
    assert re.findall(r"^\+(line .*)", patch, re.M) == left and "+more\n+bend\n" in patch
    assert stages_of(out)[3:] == ["Reviewing the change", "Finding 1 of 1", "Looking at the older tests once more"] + [
        f"Older test {n} of 3" for n in (1, 2, 3) if seconds]
    assert (out / "checks.txt").read_text().endswith("ok   enough lines\n"), "of the version that's kept"
    assert progress(out)[3] == ("failed", record["Checks"].partition("1 finding: ")[2])


def test_a_long_change_isnt_in_the_prompt(work, models):  # noqa: F811
    models.answers["gpt-oss-120b"] = [says()]
    _, home, _ = work("more\n" + 50000 * "a" + "\n", 1, fixes=[("", "Open: no.")],
                      FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    assert "# The change, as it is now\n\nIt is long: `git show` prints it.\n\n---\n" in rounds_of(home)[1]["args"][-1]


def test_nothing_happens_after_reviews_that_find_nothing(work, models):  # noqa: F811
    models.answers = {model: [says()] for model in models.answers}
    _, home, out = work("more\n", 1, FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    assert len(rounds_of(home)) == 1
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == ("passed", "all 1 passed; 4 reviews, 0 findings")
    assert (out / "summary.md").read_text() == "Round 1.\n"
    assert progress(out)[2:] == [("done", "4 reviews, 0 findings"), ("done", "nothing to settle")]


def test_reviews_that_cant_start_dont_lose_the_change(work):  # noqa: F811
    _, home, out = work("more\n", 1, REVIEW_WITHIN="soon")  # not a number of seconds, which stops the script
    assert len(rounds_of(home)) == 1
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == ("passed", "all 1 passed; 0 reviews, 0 findings")
