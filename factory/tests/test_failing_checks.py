"""Tests for what factory/worker.sh does with a change when the checks fail, or when the time runs out. They use the stand-ins
of test_worker.py, and are apart from test_settling.py so that both can run at the same time."""
import json
import os

import pytest

from test_review import models, says  # noqa: F401, the first one is a fixture
from test_worker import progress, rounds_of, run, stages_of, work  # noqa: F401, two are fixtures


def get_the_checks_to_pass(agent, output):
    """Whether that's what an agent was asked for, with how the checks ended and more time than a finding gets."""
    prompt = agent["args"][-1]
    return prompt.endswith("\n\n# Once more: the problem that is your job\n\nThe checks failed: enough lines") and prompt.startswith(
        "Get factory/checks.sh to pass with the change for issue #7 of this repository: Write\n\nYou have 16 minutes and 80 commands "
        "for it. Your fix only goes in if factory/checks.sh passes with it.\n\n# The problem\n\nfactory/checks.sh fails with it. "
        f"This is how its output ends:\n\nFAIL enough lines\n{output}\n\n# The issue")


@pytest.mark.parametrize("fix, came_of_it", [
    (("more\n", "`Fixed:` a line was missing."), "a line was missing."), (("given up\n", ""), "they pass now.")])
def test_a_fresh_agent_tries_if_the_checks_still_fail(work, models, fix, came_of_it):  # noqa: F811
    models.answers["gpt-4.1-mini"] = [says()]
    _, home, out = work("more\n", 2, fixes=[fix, ("fix\n", "Fixed: that one.")], ROUNDS="1",
                        FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    author, fixer, second = rounds_of(home)
    assert get_the_checks_to_pass(fixer, "more")
    questions = [body["messages"][0]["content"] for _, _, body in models.asked if "You review a change" in str(body["messages"][0])]
    assert [f"+more\n+{fix[0]}" in question for question in questions] == [True] * 4, "the reviews see what it did"
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == ("passed", "all 1 passed; 4 reviews, 1 finding: 1 fixed")
    assert (out / "patch.diff").read_text().endswith(f"\n+more\n+{fix[0]}+fix\n")
    assert f"\n1. The checks failed: enough lines\n   **Fixed:** {came_of_it}\n2. `b.py`" in (out / "summary.md").read_text()
    assert stages_of(out)[3:] == ["Fixing what the checks found", "Reviewing the change", "Finding 1 of 1",
                                  "Looking at the older tests once more"]


@pytest.mark.parametrize("fix, came_of_it", [
    (("half\n", "Fixed: all."), "the checks fail with the agent's fix, so it isn't in the change."),
    (("given up\n", "Fixed: all."), "the agent didn't get done with it."),
    (("", "Fixed: all."), "the agent changed nothing, but says that it fixed this: all."),
    (("", "No problem: they fail without the change too."), "they fail without the change too."),
])
def test_while_the_checks_fail_nobody_looks_into_what_the_reviews_find(work, models, fix, came_of_it):  # noqa: F811
    _, home, out = work("more\n", 9, fixes=[fix], ROUNDS="1", FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    author, fixer = rounds_of(home)
    assert get_the_checks_to_pass(fixer, "more")
    record, summary = json.loads((out / "record.json").read_text()), (out / "summary.md").read_text()
    assert (record["Outcome"], record["Checks"]) == ("failed", "failed: enough lines; 4 reviews, 2 findings: 2 open")
    assert f"\n1. The checks failed: enough lines\n   **Open:** {came_of_it}\n2. `b.py`" in summary
    assert summary.count("\n   **Open:** nobody looked into this one, since the checks fail.\n") == 2
    assert (out / "patch.diff").read_text().endswith("\n+more\n"), "as it was before that try"
    assert (out / "checks.txt").read_text() == "FAIL enough lines\nmore\n"
    steps = [json.loads(line) for line in (out / "steps.jsonl").read_text().splitlines()]
    assert [step["Kind"] for step in steps].count("checks") == 3, "on main, with the change, and to see what came of that try"
    assert stages_of(out)[-1] == "Reviewing the change", "putting older tests back couldn't show anything either"
    assert [(step["Text"], step["ExitCode"]) for step in steps if step["Kind"] == "review" and "of 2: " in step["Text"]] == [
        ("Finding 1 of 2: open", 1), ("Finding 2 of 2: open", 1)]
    assert progress(out)[1:] == [("failed", "failed: enough lines"), ("done", "4 reviews, 2 findings"), ("failed", "2 open")]


def test_the_checks_count_for_the_version_thats_kept(work, models):  # noqa: F811
    _, _, out = work("more\n", 1, fixes=[("fix\n", "Fixed: it."), ("bad\n", "Fixed: it.")], ROUNDS="1",
                     FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == ("passed", "all 1 passed; 4 reviews, 2 findings: 1 fixed, 1 open")


@pytest.mark.parametrize("seconds, came_of_them, open_ones", [(59, "2 open", 2), (60, "1 fixed, 1 open", 1)])
def test_what_nobody_got_to_in_time_stays_open(work, models, seconds, came_of_them, open_ones):  # noqa: F811
    _, home, out = work("more\n", 1, fixes=[("fix\n", "Fixed: it.", 1.1)], FIX_TIMEOUT=str(seconds),
                        FACTORY_OPENAI_BASE_URL=os.environ["FACTORY_OPENAI_BASE_URL"])
    assert len(rounds_of(home)) == 3 - open_ones
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == ("passed", f"all 1 passed; 4 reviews, 2 findings: {came_of_them}")
    assert (out / "summary.md").read_text().count("\n   **Open:** nobody got to this one before the time was up.\n") == open_ones


@pytest.mark.parametrize("fixes, outcome", [
    ([("fix\n", "Fixed: it."), ("", "No problem: it's fine.")], "passed"),
    ([("fix\n", "Fixed: it."), ("", "Open: it's not.")], "timeout"),
    (None, "timeout"),
])
def test_a_first_agent_that_ran_out_of_time_may_have_left_something_out(work, models, tmp_path, fixes, outcome):  # noqa: F811
    _, home, out = work("too long\n", 1, fixes=fixes or [], **(
        {"FACTORY_OPENAI_BASE_URL": os.environ["FACTORY_OPENAI_BASE_URL"]} if fixes else {}))
    assert json.loads((out / "record.json").read_text())["Outcome"] == outcome, "unless the reviews find nothing that stays open"
    assert (tmp_path / "sudo").read_text().count("pkill -KILL -u agent\n") == 1, "what it left running doesn't get in the way"
