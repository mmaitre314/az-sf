"""Tests for factory/steps.py, on rows like the ones that Codex 0.177.3 writes to its session files."""
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

FACTORY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FACTORY))
import gpt_oss_shim  # noqa: E402
import steps  # noqa: E402

WORK = "/home/agent/work"


def row(at, payload, type="event_msg"):
    return {"timestamp": f"2026-12-22T10:00:{at:06.3f}Z", "type": type, "payload": payload}


def item(at, ms=0, **fields):
    end = 1797933600000 + round(at * 1000)
    return row(at, {"type": "item_completed", "item": {"id": f"item-{at}", **fields}, "started_at_ms": end - ms, "completed_at_ms": end})


def command(at, text, output="", code=0, parsed=({"type": "unknown"},), ms=0):
    return item(at, ms, type="CommandExecution", command=["/bin/bash", "-lc", text], cwd=f"file://{WORK}",
                parsed_cmd=list(parsed), status="completed", aggregated_output=output, exit_code=code)


START = row(0, {"cwd": WORK}, "session_meta")
SAID = {"type": "AgentMessage", "content": [{"type": "Text", "text": "Done."}]}


@pytest.fixture
def log(tmp_path):
    """The steps for a session's rows, and the worker's notes."""
    def log(rows, notes=(), end=""):
        for name, lines in (("session", [START, *rows]), ("notes", notes)):
            (tmp_path / name).write_text("".join(json.dumps(line) + "\n" for line in lines) + end)
        return list(steps.steps(tmp_path / "session", tmp_path / "notes"))
    return log


def test_a_command_with_when_it_started(log):
    [step] = log([command(9.5, "node test.js", "1 failed\n", 1, ms=2500)])
    assert step == {"TimeGenerated": "2026-12-22T10:00:07.000Z", "Step": 1, "Kind": "command", "Path": "", "Text": "node test.js",
                    "Output": "1 failed\n", "ExitCode": 1, "DurationMs": 2500}


@pytest.mark.parametrize("name, args, kind, path, text", [
    ("print_tree", {"path": "", "depth": 2}, "list", ".", ""),
    ("open_file", {"path": "a file.txt"}, "read", "a file.txt", "1–9"),
    ("open_file", {"path": "a file.txt", "line_start": 3, "line_end": 5}, "read", "a file.txt", "3–5"),
    ("open_file", {"path": "a file.txt", "line_start": 90}, "read", "a file.txt", ""),
    ("open_file", {"path": "missing.txt"}, "read", "missing.txt", ""),
    ("search", {"query": "it's|line [1-3]", "path": "a file.txt"}, "search", "a file.txt", "it's|line [1-3]"),
    ("search", {"query": "--nowhere("}, "search", ".", "--nowhere("),
])
def test_the_shims_own_commands_say_what_they_do(log, tmp_path, name, args, kind, path, text):
    (tmp_path / "a file.txt").write_text("".join(f"line {n}\n" for n in range(1, 10)))
    text_of = gpt_oss_shim.shell(name, args)["cmd"]
    ran = subprocess.run(["bash", "-lc", text_of], cwd=tmp_path, capture_output=True, text=True)
    [step] = log([command(1, text_of, ran.stdout + ran.stderr, ran.returncode)])
    assert (step["Kind"], step["Path"], step["Text"]) == (kind, path, text)
    assert step["Output"] == ran.stdout + ran.stderr and step["ExitCode"] == ran.returncode


def test_a_script_shows_as_the_model_wrote_it(log):
    script = "node - <<'EOF'\nlet a = 'b'\nEOF"
    text = gpt_oss_shim.command("container.exec", json.dumps({"cmd": ["bash", "-lc", script]}))["cmd"]
    [step] = log([command(1, text, "", 0)])
    assert text != script == step["Text"]


def test_a_call_that_the_shim_couldnt_pass_on(log):
    text = gpt_oss_shim.command("repo_browser.delete", "{}")["cmd"]
    [step] = log([command(1, text, "There's no tool delete.\n", 1)])
    assert (step["Kind"], step["Text"], step["ExitCode"]) == ("command", "(a call that can't work)", 1)


@pytest.mark.parametrize("text, parsed, kind, path", [
    ("sed -n 1,3p a.txt", [{"type": "read", "path": "a.txt"}], "read", "a.txt"),
    ("grep -n x a.txt", [{"type": "search", "path": "a.txt", "query": "x"}], "search", "a.txt"),
    ("ls", [{"type": "list_files", "path": None}], "list", "."),
    ("cat a.txt && make", [{"type": "read", "path": "a.txt"}, {"type": "unknown"}], "command", ""),
])
def test_other_commands_that_only_look(log, text, parsed, kind, path):
    [step] = log([command(1, text, "", parsed=parsed)])
    assert (step["Kind"], step["Path"]) == (kind, path)
    if kind != "command":
        [failed] = log([command(1, text, "No such file\n", 2, parsed)])
        assert (failed["Kind"], failed["Text"]) == ("command", text), "one that failed is worth seeing"


def test_edits_with_what_changed(log):
    update = {"type": "update", "unified_diff": "@@ -1 +1,2 @@\n-old\n+new\n+more\n", "move_path": None}
    one, several = log([
        item(1, type="FileChange", changes={f"{WORK}/a.txt": update}, status="completed", stderr=""),
        item(2, type="FileChange", status="completed", stderr="", changes={
            f"{WORK}/new.txt": {"type": "add", "content": "one\ntwo\n"}, f"{WORK}/a.txt": update,
            f"{WORK}/gone.txt": {"type": "delete", "content": "x\n"}})])
    assert (one["Text"], one["Path"], one["Added"], one["Removed"]) == ("Edited", "a.txt", 2, 1)
    assert one["Output"] == update["unified_diff"]
    assert (several["Path"], several["Added"], several["Removed"]) == ("a.txt\ngone.txt\nnew.txt", 4, 2)
    assert several["Output"].endswith("*** gone.txt\n-x\n*** new.txt\n+one\n+two\n")


def test_an_edit_that_codex_couldnt_make(log):
    patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n-no\n+x\n*** End Patch"
    call = {"type": "function_call", "call_id": "c1", "arguments": json.dumps(gpt_oss_shim.shell("apply_patch", {"patch": patch}))}
    answer = {"type": "function_call_output", "call_id": "c1", "output": f"Failed to find expected lines in {WORK}/a.txt:\nno"}
    [step] = log([row(1, call, "response_item"), row(2, answer, "response_item")])
    assert (step["Kind"], step["Path"], step["Text"], step["ExitCode"]) == ("edit", "a.txt", "Couldn't edit", 1)
    assert step["Output"] == f"Failed to find expected lines in a.txt:\nno\n\n{patch}"
    done = command(1.5, "ls")
    done["payload"]["item"]["id"] = "c1"
    assert len(log([row(1, call, "response_item"), done, row(2, answer, "response_item")])) == 1, "a call with an item has its step"


def test_what_the_agent_thinks_and_says_and_how_it_ends(log):
    broke = {"type": "task_complete", "error": {"message": '{"error": {"message": "This run used up its budget."}}'}}
    found = log([item(1, type="UserMessage", content=[{"type": "text", "text": "The prompt"}]),
                 item(2, type="Reasoning", summary_text=["First.", "Second."]), item(3, type="Reasoning", summary_text=[]),
                 item(4, type="ContextCompaction"), item(5, **SAID), row(6, broke)])
    assert [(step["Kind"], step["Text"]) for step in found] == [
        ("thought", "First.\n\nSecond."), ("compacted", ""), ("said", "Done."), ("error", "This run used up its budget.")]


def test_the_workers_notes_go_where_they_belong(log):
    notes = [{"time": 1797933600, "kind": "stage", "text": "Setting up", "output": "", "exit": None, "ms": 0},
             {"time": 1797933604, "kind": "checks", "text": "failed: a test", "output": "FAIL a test\n", "exit": 1, "ms": 1500}]
    found = log([item(1, **SAID), command(5, "ls")], notes)
    assert [(step["Step"], step["Kind"]) for step in found] == [(1, "stage"), (2, "said"), (3, "checks"), (4, "command")]
    assert found[2] | {"TimeGenerated": "2026-12-22T10:00:02.500Z", "ExitCode": 1, "Output": "FAIL a test\n"} == found[2]


def test_steps_keep_their_numbers_while_the_run_goes_on(log):
    # The second one ended first, but Codex wrote it down later.
    rows = [command(2.004, "slow"), command(2.001, "quick"), item(3, **SAID)]
    texts = [[step["Text"] for step in log(rows[:n])] for n in range(1, 4)]
    assert texts == [["slow"], ["slow", "quick"], ["slow", "quick", "Done."]]
    assert len(log(rows[:1], end='{"timestamp": "2026-12-22T1')) == 1, "the last line may not be all there yet"


def test_odd_rows_dont_cost_the_log(log, capsys):
    odd = [row(1, None), row(1, {"type": "item_completed"}), {"payload": {}}, 7, item(1, type="Reasoning"), item(1, type="New")]
    assert [step["Text"] for step in log([*odd, item(2, **SAID)])] == ["Done."]
    assert "steps: 5 rows of the session files aren't as expected" in capsys.readouterr().err


def test_long_outputs_keep_the_part_that_counts(log):
    lines = "".join(f"{n}: \x1b[31mred\x1b[0m\n" for n in range(9000))
    ran, read = log([command(1, "make", lines), command(2, "cat a.txt", lines, parsed=[{"type": "read", "path": "a.txt"}])])
    assert ran["Output"].endswith("8999: red\n") and re.match(r"\[\d+,\d{3} characters left out\]\n", ran["Output"])
    assert read["Output"].startswith("0: red\n1: red\n") and read["Output"].endswith("characters left out]")
    assert len(ran["Output"]) < 21000 and len(read["Output"]) < 7000


def test_every_field_has_a_column(log):
    """The ingestion API drops a field that its table doesn't have, without a word."""
    bicep = (FACTORY.parent / "infra" / "telemetry.bicep").read_text()
    columns = re.search(r"^var stepColumns = \[\n(.*?)^\]", bicep, re.M | re.S)[1]
    added = item(2, type="FileChange", status="completed", changes={f"{WORK}/a.txt": {"type": "add", "content": "x\n"}})
    fields = {field for step in log([command(1, "ls"), added]) for field in step}
    assert fields | {"RunId"} == set(re.findall(r"\{ name: '(\w+)', type:", columns))
