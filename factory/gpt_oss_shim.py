# Sits between Codex and gpt-oss-120b on Azure. Codex speaks the Responses API, and Azure's loses much of what this model
# writes there: calls to tools it was trained with but Codex doesn't offer, calls that Azure's parser doesn't expect, and
# its reasoning, which it never sees again. So the shim asks through Chat Completions, with logprobs, which list every
# token the model wrote, and reads the reply from those itself. docs/04 has the tests behind each of these:
#
# - It offers the model the tools it was trained with, and only those: repo_browser.print_tree, search, open_file and
#   apply_patch, and container.exec. It hands calls to them to Codex as exec_command calls, and Codex applies the patches.
#   A call that can't work becomes a command that says why, so that the model can try again.
# - It gives the model its reasoning back with each call it made, until it's done.
# - The model sometimes writes a block of a patch a few spaces off, and Codex applies it like that. The shim moves it back
#   to where the model saw it in the file.
# - Codex hands back a command that takes long before it ends. The shim waits for the end, without asking the model.
# - It asks again when a reply holds neither a call nor text, up to ATTEMPTS times. When Azure is busy, it waits, for
#   minutes if need be: agents that work at the same time share the model's tokens per minute.
# - It breaks up the model's control tokens in what the model reads. Azure refuses the whole request over one, and text
#   from elsewhere mustn't pass for another speaker.
#
# Usage: python3 gpt_oss_shim.py PORT UPSTREAM_ORIGIN ATTEMPTS LOG_FILE [debug]
# It answers POST .../responses and nothing else, and sends Azure nothing but the chat requests it builds, which can't make
# Azure call other servers, as the Responses API can (docs/08). The log holds one line per model call: the outcome of each
# try, the tool that the model called, whether Azure's own parser had lost the call, the time taken and the tokens used by
# every try. factory/telemetry.py sends it to Log Analytics. With "debug", it also holds what the model wrote.
#
# Three settings, for the worker that runs agents in GitHub Actions:
# - SHIM_TOKEN_COMMAND: a command that prints a Microsoft Entra token. The shim then signs the requests it sends to
#   Azure itself, replacing whatever Authorization header the agent sent, so the agent never holds a token.
# - SHIM_MAX_CALLS: the most model calls the shim lets through. Past that it answers with an error, which ends the run.
# - SHIM_SECONDS: how long the agent has before someone else stops it.
# When little is left of either, the shim tells the model so with each call, so that the agent ends in good order.
import collections, http.client, http.server, json, os, random, re, shlex, ssl, subprocess, sys, threading, time
import urllib.parse, uuid

MAX_REPLY = 16384  # tokens, reasoning included. Codex's context window in codex-config.toml leaves this much room.
SECONDS = int(os.environ.get("SHIM_SECONDS") or 0)
# Seconds to wait for a command, before the model hears that it's still running.
WAIT = min(300, SECONDS // 4 or 300)
# A script that the model writes to look at something ends within a second or two, or never, because it left a browser or a
# server open. So it's stopped after this many seconds. Playwright gives up on what it waits for after 30, and says on what.
SCRIPT_SECONDS = 45
SCRIPT = re.compile(r"\bnode\s(?!\s*--test)|\bpython3? -(?!m\b)")
# With the script as its last word: steps.py takes it from there. The shell in between ends all that the script started, which
# timeout -s KILL doesn't do on Ubuntu 26.04.
LIMIT = f"""timeout {SCRIPT_SECONDS} bash -c 'trap "kill -KILL 0" TERM; bash -c "$0" & wait $!' """
CHAT = "/openai/v1/chat/completions"
BUSY = (429, 500, 502, 503, 504)  # answers worth asking again after
BUSY_WAIT = int(os.environ.get("SHIM_BUSY_WAIT") or 240)  # seconds to go on asking. Codex waits 5 minutes for a reply.
CONTROL = re.compile(r"<\|(start|channel|message|constrain|end|call|return)\|>")


def tool(name, description, required=(), **properties):
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {
        "type": "object", "properties": properties, "required": list(required)}}}


TEXT, NUMBER = {"type": "string"}, {"type": "integer"}
# The names and arguments are the ones the model knows: see "In harmony with gpt-oss", https://arxiv.org/abs/2604.00362.
TOOLS = [
    tool("repo_browser.print_tree", "Print the tree of files under a path.", path=TEXT, depth=NUMBER),
    tool("repo_browser.search", "Search the files under a path for a regular expression.", ["query"], path=TEXT,
         query=TEXT, max_results=NUMBER),
    tool("repo_browser.open_file", "Show a file's lines, each as its number, a colon and its text: 400 of them, unless "
         "you ask for others.", ["path"], path=TEXT, line_start=NUMBER, line_end=NUMBER),
    tool("repo_browser.apply_patch",
         "Edit files with a patch. It starts with '*** Begin Patch' and ends with '*** End Patch'. In between, each file "
         "starts with '*** Add File: <path>' (then every line of the new file, prefixed with +), "
         "'*** Delete File: <path>', or '*** Update File: <path>' (then hunks that start with '@@', with context lines "
         "prefixed with a space, removed lines with - and added lines with +).", ["patch"], patch=TEXT),
    tool("container.exec", "Run a command, and wait for it to end.", ["cmd"],
         cmd={"type": "array", "items": TEXT, "description": 'Such as ["bash", "-lc", "ls | wc -l"].'}, workdir=TEXT),
]
# Other names the model gives them, or that it finds in Codex's instructions.
ALIASES = {"list_files": "print_tree", "list_dir": "print_tree", "read_file": "open_file", "find": "search"}


def shell(name, args):
    """The exec_command arguments that do what a call asks, or a ValueError that tells the model what's wrong."""
    q = shlex.quote
    if name == "print_tree":
        return {"cmd": f"find {q(args.get('path') or '.')} -maxdepth {number(args.get('depth'), 3)} -not -path '*/.git' "
                       "-not -path '*/.git/*' -not -path '*/node_modules/*' | sort | head -500"}
    if name == "open_file":
        if not isinstance(args.get("path"), str) or not args["path"]:
            raise ValueError("open_file needs a path.")
        start = number(args.get("line_start"), 1)
        end = max(start, number(args.get("line_end"), start + 399))
        # "12:text", as grep has it. After "12", a tab or a space and the text, the model writes patches that shift lines to
        # the right, and after "12|" it doubles the "|" that a line of a query starts with.
        return {"cmd": f"awk 'NR >= {start} && NR <= {end} {{ printf \"%d:%s\\n\", NR, $0 }} "
                       f"END {{ if (NR > {end}) print \"(\" NR \" lines in all)\" }}' < {q(args['path'])}"}
    if name == "search":
        query = args.get("query") or args.get("pattern")
        if not isinstance(query, str) or not query:
            raise ValueError("search needs a query.")
        grep = f"--exclude-dir=.git --exclude-dir=node_modules -e {q(query)} -- {q(args.get('path') or '.')}"
        # The query as plain text if it isn't a regular expression. Minified files have lines too long to show.
        return {"cmd": f"(grep -rnIE {grep} 2>/dev/null || grep -rnIF {grep}) 2>&1 | cut -c1-300 | "
                       f"head -{number(args.get('max_results'), 200)} | grep '' || echo 'Nothing found.'"}
    if name == "apply_patch":
        patch = args.get("patch") or args.get("input")
        if not isinstance(patch, str) or "*** Begin Patch" not in patch:
            raise ValueError("apply_patch needs a patch, from '*** Begin Patch' to '*** End Patch'.")
        return {"cmd": "apply_patch <<'PATCH_EOF'\n" + patch.strip("\n") + "\nPATCH_EOF"}  # Codex runs this one itself
    if name in ("exec", "exec_command", "shell", "bash"):
        cmd = next((args[key] for key in ("cmd", "command", "script") if args.get(key)), None)
        if isinstance(cmd, list) and len(cmd) == 2 and cmd[0] in ("apply_patch", "applypatch"):
            return shell("apply_patch", {"patch": cmd[1]})
        if isinstance(cmd, list) and len(cmd) == 3 and cmd[0] in ("bash", "sh", "/bin/bash") and cmd[1] in ("-lc", "-c"):
            cmd = cmd[2]  # Codex runs it in a shell already
        elif isinstance(cmd, list):
            cmd = shlex.join(map(str, cmd))
        if not isinstance(cmd, str) or not cmd.strip():
            raise ValueError("exec needs a cmd, a list such as [\"bash\", \"-lc\", \"ls\"].")
        workdir = args.get("workdir")
        return {"cmd": LIMIT + q(cmd) if SCRIPT.search(cmd) else cmd, "yield_time_ms": 30000,
                **({"workdir": workdir} if isinstance(workdir, str) and workdir else {})}
    if name == "python":
        return {"cmd": LIMIT + q(f"python3 - <<'PYTHON_EOF'\n{args.get('code') or ''}\nPYTHON_EOF"), "yield_time_ms": 30000}
    raise ValueError(f"There's no tool {name}. There are " + ", ".join(t["function"]["name"] for t in TOOLS) + ".")


def number(value, default):
    try:
        return max(1, int(value))
    except (TypeError, ValueError):
        return default


def command(to, text):
    """The exec_command arguments for a call as the model wrote it, to a tool and with a text that should be JSON."""
    name = to.rsplit(".", 1)[-1]
    name = ALIASES.get(name, name)
    try:
        args = json.loads(text, strict=False)  # models leave raw newlines and tabs in JSON strings
    except ValueError as e:
        if name == "apply_patch" and "*** Begin Patch" in text:
            args = {"patch": text}
        elif name in ("exec", "python") and text.strip()[:1] not in ("{", "["):
            args = {"cmd": text, "code": text}
        else:
            args = e
    if name == "exec" and isinstance(args, list):
        args = {"cmd": args}
    try:
        if not isinstance(args, dict):
            raise ValueError(f"The arguments weren't a JSON object. {args if isinstance(args, ValueError) else ''}".strip())
        return shell(name, args)
    except ValueError as e:
        return {"cmd": f"echo {shlex.quote(str(e))} >&2; false"}


def align(patch, seen):
    """The patch, with each block that the model wrote a few spaces off moved back to where it is in the file. `seen` holds
    what the model knows of files, oldest first, as (path, lines)."""
    out = []
    for header, path, hunk in parts(patch):
        out += [header, *align_hunk(hunk, [lines for name, lines in reversed(seen) if name == path])]
    return "\n".join(out)


def align_hunk(hunk, reads):
    old = [line[1:] for line in hunk if line[:1] != "+"]
    lines, at = next(((lines, at) for lines in reads for at in [find(old, lines)] if at is not None), (None, None))
    if lines is None:
        return hunk
    real = lines[at:at + len(old)]
    shifts = collections.Counter(len(indent(a)) - len(indent(b)) for a, b in zip(old, real) if b.strip())
    shift = shifts.most_common(1)[0][0]
    if not shift or "\t" in "".join(map(indent, old + real)):
        return hunk
    out, real = [], iter(real)
    for line in hunk:
        if line[:1] != "+":
            out.append((line[:1] or " ") + next(real))
        elif shift > 0:
            out.append("+" + line[1:][min(shift, len(indent(line[1:]))):])
        else:
            out.append("+" + " " * -shift * bool(line[1:].strip()) + line[1:])
    return out


def follow(patch, seen):
    """Brings what the model knows of files up to date with a patch that Codex applied."""
    for header, path, hunk in parts(patch):
        old, new = ([line[1:] for line in hunk if line[:1] != sign] for sign in "+-")
        if header.startswith("*** Add File: "):
            seen.append((path, new))
        for lines in (lines for name, lines in seen if name == path):
            at = find(old, lines)
            if at is not None:
                lines[at:at + len(old)] = new


def parts(patch):
    """The parts of a patch: a line that starts with *** or @@, the file it's about, and the lines up to the next one."""
    out, path = [], None
    for line in patch.split("\n"):
        if line.startswith(("***", "@@")) or not out:
            named = re.match(r"\*\*\* (?:Add|Update) File: (.+)", line)
            path = os.path.normpath(named[1].strip()) if named else path
            out.append((line, path, []))
        else:
            out[-1][2].append(line)
    return out


def find(old, lines):
    """Where some lines of a patch are in a file: as they are if possible, or else with another indentation."""
    for same in str, str.strip:
        a, b = [same(line) for line in old], [same(line) for line in lines]
        for i in range(len(b) - len(a) + 1) if any(map(str.strip, old)) else ():
            if b[i:i + len(a)] == a:
                return i
    return None


def indent(line):
    return line[:len(line) - len(line.lstrip())]


def defuse(text):
    return CONTROL.sub(r"<| \1 |>", text)


def messages_of(tokens):
    """The messages in a reply, from its tokens: each one's channel, the tool it's to, if any, and its text."""
    messages, header, text = [], b"", None
    for token in tokens:
        control = CONTROL.fullmatch(token["token"])
        if not control:
            data = bytes(token.get("bytes") or token["token"].encode())
            if text is None:
                header += data
            else:
                text += data
        elif control[1] == "message":
            text = b""
        elif text is None:
            header += f" |{control[1]}| ".encode()
        else:
            messages.append((header, text))
            header, text = b"", None
    if text is not None:
        messages.append((header, text))
    out = []
    for header, text in messages:
        header = header.decode("utf-8", "replace")
        to, channel = re.search(r"\bto=(?:functions\.)?([\w.\-]+)", header), re.search(r"\|channel\|\s*(\w+)", header)
        out.append({"to": to and to[1], "channel": channel and channel[1], "text": text.decode("utf-8", "replace")})
    return out


def read_reply(choice):
    """What the model thought and said, as texts, and its call, as (tool, arguments) or None."""
    thought, said, call = [], [], None
    for m in messages_of((choice.get("logprobs") or {}).get("content") or []):
        if m["to"]:
            call = (m["to"], m["text"])
        else:
            (thought if m["channel"] == "analysis" else said).append(m["text"].strip())
    if not any((thought, said, call)):  # no tokens, so what Azure's own parser made of them
        message = choice.get("message") or {}
        thought, said = [message.get("reasoning_content")], [message.get("content")]
        call = next(((c["function"]["name"], c["function"]["arguments"]) for c in message.get("tool_calls") or []), None)
    if choice.get("finish_reason") == "length":
        call = None  # cut short
    return "\n\n".join(filter(None, thought)), "\n\n".join(filter(None, said)), call


def text_of(content):
    return content if isinstance(content, str) else "".join(
        part.get("text", "") for part in content or [] if isinstance(part, dict))


def read_items(request):
    """What Codex sends, without its notes on which commands are still running: the shim is the one that waits."""
    items = request.get("input") or []
    if request.get("instructions"):
        items = [{"role": "developer", "content": request["instructions"]}] + items
    return [i for i in items if not text_of(i.get("content")).startswith("<command_sessions>")]


def split_output(text):
    """What Codex says about a command, and what the command printed; or None and the text if Codex says nothing."""
    head, found, body = text.partition("\nOutput:\n")
    status = re.search(r"^Process (?:exited with code -?\d+|running with session ID (\d+))$", head, re.M) if found else None
    return status, body if status else text


class Conversation:
    """What the shim knows about the calls that Codex holds in its history: how the model made them, and why."""

    def __init__(self):
        self.calls = {}  # call ID -> {to, arguments, thought} for the model's, {first, since} for a wait
        self.seen = []  # what the model knows of files, oldest first, as (path, lines)

    def chat(self, items):
        """Codex's history as chat messages. A call goes with what the model thought before it, which Azure passes on to
        the model as its reasoning when it's the text of the message with the call."""
        messages, outputs, scripts, self.seen = [], {}, set(), []
        for item in items:
            kind, call_id = item.get("type", "message"), item.get("call_id")
            mine = self.calls.get(call_id, {})
            if kind == "message":
                text, role = defuse(text_of(item.get("content"))), item["role"]
                if role in ("developer", "system") and messages:  # the model only gets a first one
                    if messages[-1]["role"] == "developer":
                        messages[-1]["content"] += "\n\n" + text
                        continue
                    role = "user"
                if text.strip():
                    messages.append({"role": role, "content": text})
            elif kind == "function_call" and "first" not in mine:
                if json.loads(item["arguments"]).get("cmd", "").startswith(LIMIT):
                    scripts.add(call_id)
                call = {"name": mine.get("to") or item["name"],
                        "arguments": defuse(mine.get("arguments") or item["arguments"])}
                messages.append({"role": "assistant", "content": defuse(mine.get("thought", "")),
                                 "tool_calls": [{"id": call_id, "type": "function", "function": call}]})
            elif kind == "function_call_output":
                status, body = split_output(text_of(item.get("output")))
                first = mine.get("first", call_id)
                if first not in outputs:
                    outputs[first] = {"printed": "", "message": {"role": "tool", "tool_call_id": first}}
                    messages.append(outputs[first]["message"])
                outputs[first]["printed"] += defuse(body)
                self.learn(mine.get("to", ""), mine.get("arguments"), body)
                note = status and status[0]
                if status and status[1]:
                    note = f"It's still running, after {WAIT} seconds. So far:"
                elif first in scripts and note.endswith((" 137", " -1")):
                    note = (f"It didn't end by itself, so it was stopped after {SCRIPT_SECONDS} seconds. A script has to close "
                            "the browser or server that it opened, or call process.exit(). What it printed:")
                outputs[first]["message"]["content"] = "\n".join(filter(None, [note, outputs[first]["printed"]]))
        return messages

    def learn(self, to, arguments, printed):
        """Keeps what a call told the model about files, for straighten()."""
        if to.endswith(("open_file", "read_file")):
            self.seen.append((os.path.normpath(str(json.loads(arguments).get("path"))),
                              [line.partition(":")[2] for line in printed.split("\n") if re.match(r"\d+:", line)]))
        elif to.endswith("apply_patch") and "Success. Updated the following files" in printed:
            follow(json.loads(arguments)["patch"], self.seen)

    def straighten(self, to, text):
        """The call, and if it's a patch, with its blocks where they are in the files that the model has read."""
        try:
            if to.endswith("apply_patch"):
                args = json.loads(text, strict=False)
                text = json.dumps({**args, "patch": align(args["patch"], self.seen)})
        except (ValueError, KeyError, TypeError, AttributeError):
            pass  # command() deals with it
        return to, text

    def wait(self, items):
        """A call that waits for the command whose output is the last item, if it's still running; or None."""
        if not items or items[-1].get("type") != "function_call_output":
            return None
        call_id = items[-1]["call_id"]
        status, _ = split_output(text_of(items[-1].get("output")))
        mine = self.calls.get(call_id, {})
        since = mine.get("since", time.time())
        left = WAIT - (time.time() - since)
        if not status or not status[1] or left < 0:
            return None
        return self.call("write_stdin", {"session_id": int(status[1]), "chars": "", "yield_time_ms": min(60000, int(left * 1000) + 1000)},
                         first=mine.get("first", call_id), since=since)

    def call(self, name, args, **known):
        """A call for Codex to run, remembered with what the shim knows about it."""
        call_id = f"call_{uuid.uuid4().hex[:24]}"
        self.calls[call_id] = known
        return {"type": "function_call", "id": f"fc_{uuid.uuid4().hex}", "call_id": call_id, "status": "completed",
                "name": name, "arguments": json.dumps(args)}


def arguments_json(text):
    """The arguments as the model wrote them, if they're a JSON object, or in one: Azure takes nothing else back."""
    try:
        args = json.loads(text, strict=False)
    except ValueError:
        args = text
    return json.dumps(args if isinstance(args, dict) else {"input": args})


def stream(items, usage, model):
    """The items as a Responses stream, in the events that Codex reads."""
    response = {"id": f"resp_{uuid.uuid4().hex}", "object": "response", "created_at": int(time.time()), "model": model,
                "status": "in_progress", "output": []}
    events = [{"type": "response.created", "response": response}]
    for i, item in enumerate(items):
        events += [{"type": f"response.output_item.{step}", "output_index": i, "item": item} for step in ("added", "done")]
    events.append({"type": "response.completed", "response": {**response, "status": "completed", "output": items, "usage": {
        "input_tokens": usage["input"], "input_tokens_details": {"cached_tokens": usage["cached"]},
        "output_tokens": usage["output"], "output_tokens_details": {"reasoning_tokens": usage["reasoning"]},
        "total_tokens": usage["input"] + usage["output"]}}})
    return "".join(f"event: {e['type']}\ndata: {json.dumps({**e, 'sequence_number': i})}\n\n"
                   for i, e in enumerate(events)).encode()


def count(usage):
    return {"input": usage.get("prompt_tokens") or 0, "output": usage.get("completion_tokens") or 0,
            "cached": (usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0,
            "reasoning": usage.get("reasoning_tokens") or
            (usage.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0}


def refusal(status, raw):
    """An error from Azure, as (code, message). The content filter's looks like a reply."""
    try:
        body = json.loads(raw)
        filtered = ((body.get("choices") or [{}])[0].get("content_filter_results") or {}).get("error")
        error = filtered or body.get("error") or body
        return error.get("code") or status, error.get("message") or str(error)
    except (ValueError, AttributeError, IndexError):
        return status, raw.decode("utf-8", "replace")[:500]


def ask(body, authorization):
    """Sends the request until a reply holds a call or text. Returns that reply, read, and what it took."""
    result, start = {"tries": [], "used": dict.fromkeys(TOKENS, 0), "wrote": []}, time.time()
    pause = 2
    while result["tries"].count("empty") < attempts:
        status, raw, headers = send(body, authorization)
        result.update(status=status, raw=raw, thought="", said="", call=None, lost=False)
        if status != 200:
            result["tries"].append(str(status))
            pause = min(60, max(2 * pause, number(headers.get("Retry-After"), 1)))
            if status not in BUSY or time.time() - start + pause > BUSY_WAIT:
                break
            time.sleep(pause * random.uniform(0.75, 1))  # so that agents don't all ask again at the same moment
            continue
        reply = json.loads(raw)
        choice = reply["choices"][0]
        thought, said, call = read_reply(choice)
        result.update(thought=thought, said=said, call=call, lost=bool(call) and not choice["message"].get("tool_calls"))
        result["tries"].append("call" if call else "text" if said else "empty")
        result["last"] = count(reply.get("usage") or {})
        result["used"] = {k: result["used"][k] + v for k, v in result["last"].items()}
        result["wrote"].append("".join(t["token"] for t in (choice.get("logprobs") or {}).get("content") or []))
        if result["tries"][-1] != "empty":
            break
    return {**result, "ms": round((time.time() - start) * 1000)}


def last_call():
    """What to tell the model in the last eighth of its calls or the last sixth of its time. None before that."""
    calls, left = max_calls - state["calls"], SECONDS - (time.time() - started)
    if not (max_calls and calls < max_calls / 8 or SECONDS and left < SECONDS / 6):
        return None
    budget = " and ".join([*([f"{calls} more"] if max_calls else []), *([f"{left / 60:.1f} minutes"] if SECONDS else [])])
    return {"role": "user", "content": f"Your budget is nearly used up: after this reply, you have {budget}. Then you're cut "
            "off. Start nothing new. Take back what's half done, run the checks one last time if you changed something since "
            "they passed, and end with the message that you were asked to end with. Say in it what you didn't get to."}


class Shim(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        path = self.path.split("?")[0]
        if not path.endswith("/responses"):
            return self.do_GET()
        items, model = read_items(request), request.get("model")
        waiting = conversation.wait(items)
        if waiting:
            return self.answer(200, "text/event-stream", stream([waiting], dict.fromkeys(TOKENS, 0), model))
        if max_calls:
            with lock:
                state["calls"] += 1
                over = state["calls"] > max_calls
            if over:
                message = f"This run used up its budget of {max_calls} model calls."
                self.log({"path": path, "refused": message})
                return self.refuse(400, "budget_exceeded", message)
        messages, works = conversation.chat(items), request.get("tools")  # none when Codex asks to sum up a long history
        reply = ask({
            "model": model, "messages": [*messages, *filter(None, [works and last_call()])], "logprobs": True,
            "max_completion_tokens": MAX_REPLY, "reasoning_effort": (request.get("reasoning") or {}).get("effort") or "medium",
            **({"tools": TOOLS} if works else {}),
        }, self.headers.get("Authorization"))
        call, thought = reply["call"], reply["thought"]
        self.log({"path": path, "model": model, "tries": reply["tries"], "rewritten": [call[0]] if call else [],
                  "recovered": [call[0]] if reply["lost"] else [], "ms": reply["ms"], "usage": reply["used"],
                  **({"wrote": reply["wrote"]} if debug else {})})
        if reply["status"] != 200:
            code, message = refusal(reply["status"], reply["raw"])
            return self.refuse(503 if reply["status"] in BUSY else reply["status"], code, message)  # Codex retries a 503
        if call and reply["said"]:
            thought = f"{thought}\n\n{reply['said']}".strip()
        out = [{"type": "reasoning", "id": f"rs_{uuid.uuid4().hex}",
                "summary": [{"type": "summary_text", "text": thought}]}] if thought else []
        if call:
            call = conversation.straighten(*call)
            out.append(conversation.call("exec_command", command(*call), to=call[0], arguments=arguments_json(call[1]),
                                         thought=thought))
        else:
            out.append({"type": "message", "id": f"msg_{uuid.uuid4().hex}", "role": "assistant", "status": "completed",
                        "content": [{"type": "output_text", "text": reply["said"], "annotations": []}]})
        # Codex hears of the last try's tokens only: they tell it how full the model's window is, and so when to sum up.
        self.answer(200, "text/event-stream", stream(out, reply["last"], model))

    def do_GET(self):
        self.refuse(404, "not_found", "The shim only answers POST .../responses.")

    def refuse(self, status, code, message):
        self.answer(status, "application/json",
                    json.dumps({"error": {"message": message, "type": str(code), "code": str(code)}}).encode())

    def answer(self, status, kind, body):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log(self, entry):
        with lock, open(log_path, "a") as f:
            f.write(json.dumps({"time": round(time.time(), 1), **entry}) + "\n")

    def log_message(self, *args):
        pass


def bearer():
    """A token from SHIM_TOKEN_COMMAND, which runs again when the last token is 10 minutes old."""
    with lock:
        if not state["token"] or time.time() - state["token_time"] > 600:
            out = subprocess.run(token_command, shell=True, capture_output=True, text=True, timeout=120)
            if out.returncode or not out.stdout.strip():
                raise RuntimeError(f"no token from SHIM_TOKEN_COMMAND (exit {out.returncode})")
            state.update(token=out.stdout.strip(), token_time=time.time())
        return state["token"]


def send(body, authorization):
    """Posts a chat request to Azure. Returns the status, the body and the headers."""
    connect = http.client.HTTPConnection if upstream.scheme == "http" else http.client.HTTPSConnection  # http: for tests
    tls = {} if upstream.scheme == "http" else {"context": ssl.create_default_context()}
    connection = connect(upstream.hostname, upstream.port, timeout=900, **tls)
    if token_command:
        authorization = f"Bearer {bearer()}"
    try:
        connection.request("POST", CHAT, json.dumps(body).encode(), {
            "Content-Type": "application/json", **({"Authorization": authorization} if authorization else {})})
        response = connection.getresponse()
        return response.status, response.read(), response.headers
    except (OSError, http.client.HTTPException) as e:
        return 502, json.dumps({"error": {"code": "no_answer", "message": f"No answer from Azure: {e!r}"}}).encode(), {}
    finally:
        connection.close()


TOKENS = ("input", "cached", "output", "reasoning")
lock = threading.Lock()
state = {"token": None, "token_time": 0.0, "calls": 0}
token_command = os.environ.get("SHIM_TOKEN_COMMAND")
max_calls = int(os.environ.get("SHIM_MAX_CALLS") or 0)
started = time.time()
conversation = Conversation()

if __name__ == "__main__":
    port, upstream, attempts, log_path = int(sys.argv[1]), urllib.parse.urlparse(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
    debug = len(sys.argv) > 5 and sys.argv[5] == "debug"
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Shim).serve_forever()
