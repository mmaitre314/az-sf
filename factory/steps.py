#!/usr/bin/env python3
"""Turns what a coding agent did into the steps of its log, for the dashboard: one FactorySteps_CL record per line, but for
the run's ID.

Usage: python3 steps.py SESSIONS NOTES

SESSIONS is what Codex wrote to its session files (~/.codex/sessions/*/*/*/*.jsonl), one after the other. They say what
the events of `codex exec --json` leave out: when each step started and ended, and what an edit changed. NOTES holds the
worker's own steps, as JSON lines with `time` (when it ended, in seconds since 1970), `kind`, `text`, and if there are any
`output`, `exit` and `ms`. Either file may be missing, or end in the middle of a line, because the run may still be going.
A step keeps its number as others follow, so the worker can send only the new ones.

Each step is of one kind:
- thought: what the model thought before its next step, and said: its message at the end.
- read, search and list: it looked at files.
- edit: it changed files. command: it ran any other command.
- compacted: its history was too long for the model, so Codex had it summed up. error: Codex gave up.
- From the notes: stage, where a part of the run starts, checks, and review.
"""
import datetime, json, os, re, shlex, sys

from gpt_oss_shim import LIMIT

# How much of a step's text and output to keep, in characters. The files that the agent read are in the repository, and
# their lines are most of a log. A field of the table holds 64 KB, and the text of some languages takes 3 bytes a letter.
KEEP, KEEP_LOOKS = 20000, 6000
LOOKS = {"read": "read", "search": "search", "list_files": "list"}  # Codex's names for commands that only look


def cut(text, limit, end=False):
    """The text without terminal codes, and if it's too long, only its start or its end."""
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f\x7f]", "", text or "")
    if len(text) <= limit:
        return text
    left = f"[{len(text) - limit:,} characters left out]"
    return f"{left}\n{text[-limit:]}" if end else f"{text[:limit]}\n{left}"


def look(command, output):
    """What the shim's own commands for reading, searching and listing files do, as a step's fields, or None. They're
    written in shell() in gpt_oss_shim.py."""
    try:
        words = shlex.split(command)
    except ValueError:
        return None
    lines = re.match(r"NR >= (\d+) && NR <= \d+ \{ printf", words[1]) if words[:1] == ["awk"] and len(words) == 4 else None
    if lines:
        last = re.findall(r"^(\d+):", output, re.M)
        return {"Kind": "read", "Path": words[3], "Text": f"{lines[1]}–{last[-1]}" if last else ""}
    if words[:2] == ["(grep", "-rnIE"] and "-e" in words[:-3]:
        at = words.index("-e")
        return {"Kind": "search", "Path": words[at + 3], "Text": words[at + 1]}
    if words[:1] == ["find"] and words[2:3] == ["-maxdepth"]:
        return {"Kind": "list", "Path": words[1], "Text": ""}
    return None


def nonsense(command):
    """Whether it's what the shim makes of a call that can't work, to tell the model so."""
    return command.startswith("echo ") and command.endswith(" >&2; false")


def ran(item, root):
    """The step for a command."""
    command, output, code = item["command"][-1], item.get("aggregated_output") or "", item.get("exit_code")
    if command.startswith(LIMIT):
        command = shlex.split(command)[-1]  # as the model wrote it
    found, only = look(command, output), item.get("parsed_cmd") or []
    if not found and len(only) == 1 and only[0]["type"] in LOOKS and not code:
        found = {"Kind": LOOKS[only[0]["type"]], "Path": only[0].get("path") or ".", "Text": only[0].get("query") or ""}
    if found:
        return {**found, "Path": cut(found["Path"], KEEP_LOOKS), "Text": cut(found["Text"], KEEP_LOOKS),
                "Output": cut(output, KEEP_LOOKS), "ExitCode": code}
    folder = os.path.relpath((item.get("cwd") or root).removeprefix("file://"), root) if root else "."
    return {"Kind": "command", "Path": "" if folder == "." else folder,
            "Text": "(a call that can't work)" if nonsense(command) else cut(command, KEEP),
            "Output": cut(output, KEEP, end=True), "ExitCode": code}


def changed(item, root):
    """The step for an edit, from what it changed in each file."""
    changes, diffs, verbs = item["changes"], [], {"add": "Added", "delete": "Deleted"}
    for path, change in sorted(changes.items()):
        if "unified_diff" in change:
            diff = change["unified_diff"]
        else:
            sign = "-" if change["type"] == "delete" else "+"
            diff = "".join(f"{sign}{line}\n" for line in change["content"].splitlines())
        diffs.append((os.path.relpath(path, root) if root else path, diff))
    kinds = {verbs.get(change["type"], "Edited") for change in changes.values()}
    paths = "\n".join(path for path, _ in diffs)
    diff = "".join(f"*** {path}\n{diff}" for path, diff in diffs) if len(diffs) > 1 else diffs[0][1]
    if item.get("status") == "failed":
        return refused(paths, diff, item.get("stderr") or "", root)
    lines = [line for _, diff in diffs for line in diff.splitlines()]
    return {"Kind": "edit", "Path": cut(paths, KEEP_LOOKS), "Text": kinds.pop() if len(kinds) == 1 else "Edited",
            "Output": cut(diff, KEEP), "Added": sum(line.startswith("+") for line in lines),
            "Removed": sum(line.startswith("-") for line in lines)}


def refused(paths, patch, answer, root):
    """The step for an edit that Codex couldn't make, with what it said."""
    answer = answer.strip().replace(f"{root}/", "") if root else answer.strip()
    return {"Kind": "edit", "Path": cut(paths, KEEP_LOOKS), "Text": "Couldn't edit",
            "Output": cut(f"{answer}\n\n{patch}", KEEP), "ExitCode": 1}


def error(text):
    """What an error says, which may be an answer from the shim or Azure as it came."""
    try:
        return str(json.loads(text)["error"]["message"])
    except (ValueError, KeyError, TypeError):
        return text


class Session:
    """Reads the rows of Codex's session files."""

    def __init__(self):
        self.root, self.calls, self.done = "", {}, set()

    def step(self, row):
        """The step that a row tells of, as (end, milliseconds, fields), or None."""
        what, at = row["payload"], datetime.datetime.fromisoformat(row["timestamp"]).timestamp()
        kind = what.get("type")
        if row["type"] == "session_meta":
            self.root = what["cwd"]
        elif kind == "item_completed":
            self.done.add(what["item"].get("id"))
            fields = self.item(what["item"])
            return fields and (what["completed_at_ms"] / 1000, what["completed_at_ms"] - what["started_at_ms"], fields)
        elif kind == "function_call":
            self.calls[what["call_id"]] = what["arguments"]
        elif kind == "function_call_output" and what["call_id"] in self.calls and what["call_id"] not in self.done:
            # An edit that Codex couldn't make has no item, only the call and its answer.
            patch = re.search(r"\*\*\* Begin Patch.*", json.loads(self.calls[what["call_id"]]).get("cmd", ""), re.S)
            if patch:
                paths = re.findall(r"^\*\*\* (?:Add|Update|Delete) File: (.+)$", patch[0], re.M)
                text = patch[0].removesuffix("\nPATCH_EOF")
                return at, 0, refused("\n".join(paths), text, what["output"], self.root)
        elif kind == "task_complete" and what.get("error"):
            return at, 0, {"Kind": "error", "Text": cut(error(what["error"]["message"]), KEEP)}
        return None

    def item(self, item):
        """The step's fields for an item that Codex completed, or None."""
        kind = item["type"]
        if kind == "Reasoning":
            text = "\n\n".join(item["summary_text"]).strip()
            return {"Kind": "thought", "Text": cut(text, KEEP)} if text else None
        if kind == "AgentMessage":
            return {"Kind": "said", "Text": cut("".join(part.get("text", "") for part in item["content"]).strip(), KEEP)}
        if kind == "CommandExecution":
            return ran(item, self.root)
        if kind == "FileChange" and item["changes"]:
            return changed(item, self.root)
        return {"Kind": "compacted", "Text": ""} if kind == "ContextCompaction" else None


def from_session(rows):
    """The steps in Codex's session files, as (end, milliseconds, fields)."""
    session, odd = Session(), 0
    for row in rows:
        try:
            step = session.step(row)
            if step and not (0 <= step[1] < 1e9 and 0 < step[0] < 1e11):
                raise ValueError("a time that can't be")
        except (AttributeError, IndexError, KeyError, OverflowError, TypeError, ValueError):
            odd += 1  # Codex writes it differently now, or the agent wrote to the file. The rest is worth having.
            continue
        if step:
            yield step
    if odd:
        print(f"steps: {odd} rows of the session files aren't as expected", file=sys.stderr)


def from_notes(rows):
    for note in rows:
        step = {"Kind": note["kind"], "Text": cut(note["text"], KEEP), "Output": cut(note.get("output"), KEEP, end=True)}
        if note.get("exit") is not None:
            step["ExitCode"] = note["exit"]
        yield note["time"], note.get("ms") or 0, step


def read(path):
    """The rows of a file of JSON lines, but for a last one that isn't all there yet."""
    if not os.path.exists(path):
        return
    with open(path, errors="replace") as f:
        for line in f:
            try:
                yield json.loads(line)
            except ValueError:
                pass


def record(number, end, ms, step):
    """The FactorySteps_CL record of a step."""
    start = datetime.datetime.fromtimestamp(end - ms / 1000, datetime.timezone.utc)
    return {"TimeGenerated": start.isoformat(timespec="milliseconds").replace("+00:00", "Z"), "Step": number,
            "Path": "", "Output": "", **step, "DurationMs": ms}


def steps(sessions, notes):
    """The steps of a run, in order."""
    found, last = [], 0
    for end, ms, step in from_session(read(sessions)):
        # In the order in which Codex wrote them down: two that ran side by side may be a few milliseconds off.
        last = max(last, end)
        found.append((last, end, ms, step))
    found += [(end, end, ms, step) for end, ms, step in from_notes(read(notes))]
    for number, (_, end, ms, step) in enumerate(sorted(found, key=lambda step: step[0]), 1):
        yield record(number, end, ms, step)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    for row in steps(*sys.argv[1:]):
        print(json.dumps(row))
