# Sits between Codex and gpt-oss-120b on Azure, and works around three problems:
#
# 1. In coding sessions gpt-oss-120b calls tools it was trained with, repo_browser.*, container.exec and apply_patch,
#    which Codex doesn't offer. Azure drops calls to tools that aren't in the request, so the reply comes back empty and
#    Codex stops. The shim offers those tools in every request, and rewrites calls to them as exec_command calls, which
#    Codex runs (it applies an apply_patch heredoc itself).
# 2. Some calls come back as the end of the reasoning text instead, with the tool's name lost: the model wrote them on
#    its analysis channel, which Azure doesn't parse for tool calls. When a reply has no call and no text, the shim
#    recovers a call from a JSON object at the end of the reasoning, guessing the tool from the argument names.
# 3. A reply that still holds neither a tool call nor any text is sent again, up to N times.
#
# Usage: python3 gpt_oss_shim.py PORT UPSTREAM_ORIGIN ATTEMPTS LOG_FILE [debug]
# Requests pass through otherwise unchanged, Authorization header included. The log holds one line per request:
# its path, the model, the outcome of each try, the tool calls rewritten or recovered, the time taken and the tokens
# used by every try, never headers. factory/telemetry.py sends it to Log Analytics. With "debug", the log also holds
# the end of the reasoning text of each empty reply.
#
# Two settings, for the worker that runs agents in GitHub Actions:
# - SHIM_TOKEN_COMMAND: a command that prints a Microsoft Entra token. The shim then signs the requests it sends to
#   Azure itself, replacing whatever Authorization header the agent sent, so the agent never holds a token.
# - SHIM_MAX_CALLS: the most model calls the shim lets through. Past that it answers with an error, which ends the run.
import http.client, http.server, json, os, shlex, ssl, subprocess, sys, threading, time, urllib.parse, uuid

port, upstream, attempts, log_path = int(sys.argv[1]), urllib.parse.urlparse(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
debug = len(sys.argv) > 5 and sys.argv[5] == "debug"  # also log the end of the reasoning in empty replies
lock = threading.Lock()
HOP = {"host", "content-length", "accept-encoding", "connection", "transfer-encoding"}
token_command = os.environ.get("SHIM_TOKEN_COMMAND")
max_calls = int(os.environ.get("SHIM_MAX_CALLS") or 0)
state = {"token": None, "token_time": 0.0, "calls": 0}


def bearer():
    """A token from SHIM_TOKEN_COMMAND, which runs again when the last token is 10 minutes old."""
    with lock:
        if not state["token"] or time.time() - state["token_time"] > 600:
            out = subprocess.run(token_command, shell=True, capture_output=True, text=True, timeout=120)
            if out.returncode or not out.stdout.strip():
                raise RuntimeError(f"no token from SHIM_TOKEN_COMMAND (exit {out.returncode})")
            state.update(token=out.stdout.strip(), token_time=time.time())
        return state["token"]


def schema(props):
    return {"type": "object", "properties": props, "additionalProperties": False}


TRAINED_TOOLS = [
    {"type": "namespace", "name": "repo_browser", "description": "Browse the repository in the working directory.", "tools": [
        {"type": "function", "name": "print_tree", "description": "Print the tree of files under a path.",
         "parameters": schema({"path": {"type": "string"}, "depth": {"type": "integer"}})},
        {"type": "function", "name": "open_file", "description": "Show a file's lines, numbered.",
         "parameters": schema({"path": {"type": "string"}, "line_start": {"type": "integer"}, "line_end": {"type": "integer"}})},
        {"type": "function", "name": "search", "description": "Search the files under a path for a regular expression.",
         "parameters": schema({"query": {"type": "string"}, "path": {"type": "string"}})}]},
    {"type": "namespace", "name": "container", "description": "Run commands in the working directory.", "tools": [
        {"type": "function", "name": "exec", "description": "Run a command, given as a list of arguments.",
         "parameters": schema({"cmd": {"type": "array", "items": {"type": "string"}}})}]},
    # Codex used to offer gpt-oss this JSON version of its apply_patch tool; it now offers only a freeform one, if any.
    {"type": "function", "name": "apply_patch", "description": (
        "Edit files with a patch. The input starts with '*** Begin Patch' and ends with '*** End Patch'. In between, "
        "each file starts with '*** Add File: <path>' (then every line of the new file, prefixed with +), "
        "'*** Delete File: <path>', or '*** Update File: <path>' (then hunks that start with '@@', with context lines "
        "prefixed with a space, removed lines with - and added lines with +)."),
     "parameters": schema({"input": {"type": "string", "description": "The whole patch."}})},
]


def number(value, default):
    try:
        return max(1, int(value))
    except (TypeError, ValueError):
        return default


def patch_command(patch):
    """An apply_patch heredoc, which Codex applies itself when it sees one in exec_command."""
    return "apply_patch <<'PATCH_EOF'\n" + patch.strip("\n") + "\nPATCH_EOF"


def as_shell(namespace, name, args):
    """The shell command that does what a call to a trained tool asks, or None for tools the shim doesn't know."""
    q = shlex.quote
    if (namespace, name) == (None, "apply_patch"):
        patch = args.get("input") or args.get("patch")
        return patch_command(patch) if isinstance(patch, str) and patch.strip() else None
    if (namespace, name) == ("repo_browser", "print_tree"):
        return (f"find {q(args.get('path') or '.')} -maxdepth {number(args.get('depth'), 3)} "
                "-not -path '*/.git' -not -path '*/.git/*' -not -path '*/node_modules/*' | sort | head -500")
    if (namespace, name) == ("repo_browser", "open_file"):
        start = number(args.get("line_start"), 1)
        end = max(start, number(args.get("line_end"), start + 399))
        return f"cat -n -- {q(args.get('path') or '')} | sed -n '{start},{end}p'"
    if (namespace, name) == ("repo_browser", "search"):
        return (f"grep -rnE --exclude-dir=.git --exclude-dir=node_modules -e {q(str(args.get('query') or ''))} "
                f"-- {q(args.get('path') or '.')} | head -200")
    if (namespace, name) == ("container", "exec"):
        cmd = args.get("cmd") or args.get("command") or ""
        if isinstance(cmd, list) and len(cmd) == 2 and cmd[0] in ("apply_patch", "applypatch"):
            return patch_command(cmd[1])
        return shlex.join(cmd) if isinstance(cmd, list) else str(cmd)
    return None


def rewritten(item):
    """An exec_command version of a function call to a trained tool, or None if the item isn't one."""
    namespace, name = item.get("namespace"), item.get("name")
    if item.get("type") != "function_call" or not (namespace or name == "apply_patch"):
        return None
    raw = item.get("arguments") or "{}"
    try:
        args = json.loads(raw, strict=False)
    except ValueError:
        args = {"input": raw} if name == "apply_patch" else {}  # a bare patch instead of JSON
    cmd = as_shell(namespace, name, args if isinstance(args, dict) else {})
    if cmd is None:
        return None
    new = {k: v for k, v in item.items() if k != "namespace"}
    new.update(name="exec_command", arguments=json.dumps({"cmd": cmd}))
    return new


def trailing_json(text):
    """The JSON object that ends the text, or None."""
    text = text.rstrip()
    if not text.endswith("}"):
        return None
    decoder = json.JSONDecoder(strict=False)  # models often leave raw newlines and tabs in JSON strings
    for i, ch in enumerate(text):
        if ch == "{":
            try:
                value, end = decoder.raw_decode(text, i)
            except ValueError:
                continue
            if end == len(text) and isinstance(value, dict):
                return value
    return None


def guess_tool(args):
    """(namespace, name) of the tool that takes these arguments, or None."""
    keys = set(args)
    if "cmd" in keys:
        return ("container", "exec") if isinstance(args["cmd"], list) else (None, "exec_command")
    if keys & {"input", "patch"}:
        return None, "apply_patch"
    if "session_id" in keys:
        return None, "write_stdin"
    if keys & {"line_start", "line_end"}:
        return "repo_browser", "open_file"
    if "depth" in keys:
        return "repo_browser", "print_tree"
    if "query" in keys:
        return "repo_browser", "search"
    if keys == {"path"}:
        name = (args["path"] or ".").rstrip("/").rsplit("/", 1)[-1]
        return ("repo_browser", "open_file") if "." in name.strip(".") else ("repo_browser", "print_tree")
    return None


def recovered(item):
    """A function call made from a JSON object at the end of a reasoning item's text, and the tool guessed; or None."""
    if item.get("type") != "reasoning":
        return None
    parts = (item.get("summary") or []) + (item.get("content") or [])
    text = "".join(p.get("text", "") for p in parts if isinstance(p, dict))
    args = trailing_json(text)
    tool = guess_tool(args) if args else None
    if tool is None and text.rstrip().endswith("*** End Patch") and "*** Begin Patch" in text:
        args, tool = {"input": text[text.rindex("*** Begin Patch"):].rstrip()}, (None, "apply_patch")  # a bare patch
    if tool is None:
        return None
    namespace, name = tool
    call = {"type": "function_call", "call_id": f"call_shim_{uuid.uuid4().hex[:24]}", "status": "completed",
            "name": name, "arguments": json.dumps(args)}
    if namespace or name == "apply_patch":
        call = rewritten(dict(call, namespace=namespace) if namespace else call)
    return (call, f"{namespace}.{name}" if namespace else name) if call else None


def parse(raw):
    events = []
    for block in raw.decode("utf-8", "replace").split("\n\n"):
        data = "\n".join(l[6:] for l in block.split("\n") if l.startswith("data: "))
        try:
            events.append(json.loads(data) if data else block)
        except ValueError:
            events.append(block)
    return events


def rewrite_stream(raw):
    """Rewrites calls to trained tools in a Responses stream, and recovers calls left in the reasoning text.
    Returns the new stream and the calls rewritten or recovered."""
    events = parse(raw)
    done = {}  # item id -> rewritten item, from the final version of each item
    for e in events:
        if isinstance(e, dict) and e.get("type") == "response.output_item.done":
            new = rewritten(e["item"])
            if new:
                done[e["item"].get("id")] = new
    if outcome(raw) == "empty":
        events, label = recover(events)
        if label:
            return ("\n\n".join(f"event: {e['type']}\ndata: {json.dumps(e)}" if isinstance(e, dict) else e
                                 for e in events) + "\n\n").encode(), [], [label]
    out, calls = [], []
    for e in events:
        if not isinstance(e, dict):
            if e.strip():
                out.append(e)
            continue
        t, item_id = e.get("type"), e.get("item_id") or (e.get("item") or {}).get("id")
        if item_id in done:
            if t == "response.function_call_arguments.delta":
                continue
            if t == "response.function_call_arguments.done":
                e["arguments"] = done[item_id]["arguments"]
            elif t == "response.output_item.added":
                e["item"] = dict(done[item_id], arguments="")
            elif t == "response.output_item.done":
                calls.append(".".join(filter(None, (e["item"].get("namespace"), e["item"].get("name")))))
                e["item"] = done[item_id]
        if t in ("response.completed", "response.incomplete") and "response" in e:
            e["response"]["output"] = [done.get(i.get("id"), i) for i in e["response"].get("output", [])]
        out.append(f"event: {t}\ndata: {json.dumps(e)}")
    return ("\n\n".join(out) + "\n\n").encode(), calls, []


def recover(events):
    """For a reply with no call and no text: replaces the empty message with a call recovered from the reasoning.
    Returns the events, changed or not, and a label for the call recovered, or None."""
    items = [e["item"] for e in events if isinstance(e, dict) and e.get("type") == "response.output_item.done"]
    found = next((r for r in map(recovered, reversed(items)) if r), None)
    if found is None:
        return events, None
    call, label = found
    empty = {i["id"] for i in items if i.get("type") == "message" and i.get("id")}
    index = next((e.get("output_index") for e in events if isinstance(e, dict) and e.get("type") == "response.output_item.added"
                  and e["item"].get("id") in empty), len(items))
    out = []
    for e in events:
        if not isinstance(e, dict):
            if e.strip():
                out.append(e)
            continue
        if (e.get("item_id") or (e.get("item") or {}).get("id")) in empty:
            continue
        if e.get("type") in ("response.completed", "response.incomplete") and "response" in e:
            out.append({"type": "response.output_item.added", "output_index": index, "item": dict(call, arguments="")})
            out.append({"type": "response.output_item.done", "output_index": index, "item": call})
            e["response"]["output"] = [i for i in e["response"].get("output", []) if i.get("type") != "message"] + [call]
        out.append(e)
    return out, label


def reasoning_tail(raw, n=600):
    """The end of the reasoning text in a reply, for the log when DEBUG is set."""
    text = ""
    for e in parse(raw):
        if isinstance(e, dict) and e.get("type") == "response.output_item.done" and e["item"].get("type") == "reasoning":
            parts = (e["item"].get("summary") or []) + (e["item"].get("content") or [])
            text += "".join(p.get("text", "") for p in parts if isinstance(p, dict))
    return text[-n:]


def usage(raw):
    """Token counts of a reply, from the usage of its completed response; zeros if it has none, as for an error."""
    final = None
    if raw[:1] == b"{":  # a reply that isn't streamed
        try:
            final = json.loads(raw)
        except ValueError:
            pass
    for e in parse(raw) if final is None else []:
        if isinstance(e, dict) and e.get("type") in ("response.completed", "response.incomplete", "response.failed"):
            final = e.get("response")
    u = (final or {}).get("usage") or {}
    return {"input": u.get("input_tokens") or 0, "cached": (u.get("input_tokens_details") or {}).get("cached_tokens") or 0,
            "output": u.get("output_tokens") or 0, "reasoning": (u.get("output_tokens_details") or {}).get("reasoning_tokens") or 0}


def outcome(raw):
    """'call', 'text' or 'empty' for a completed Responses stream; None if there's no completed response."""
    final = None
    for e in parse(raw):
        if isinstance(e, dict) and e.get("type") == "response.completed":
            final = e["response"]
    if final is None:
        return None
    output = final.get("output", [])
    if any(o.get("type") == "function_call" for o in output):
        return "call"
    texts = ("".join(c.get("text", "") for c in o.get("content") or [] if isinstance(c, dict))
             for o in output if o.get("type") == "message")
    return "text" if any(t.strip() for t in texts) else "empty"


class Shim(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def relay(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else None
        responses = self.command == "POST" and self.path.split("?")[0].endswith("/responses")
        model = None
        if responses and body and not self.headers.get("Content-Encoding"):
            request = json.loads(body)
            request["tools"] = request.get("tools", []) + TRAINED_TOOLS
            model = request.get("model")
            body = json.dumps(request).encode()
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
        if responses and max_calls:
            with lock:
                state["calls"] += 1
                over = state["calls"] > max_calls
            if over:
                return self.refuse(f"This run used up its budget of {max_calls} model calls.")
        if token_command:
            headers = {k: v for k, v in headers.items() if k.lower() != "authorization"}
            headers["Authorization"] = f"Bearer {bearer()}"
        tries, calls, recoveries, tails = [], [], [], []
        tokens, start = dict.fromkeys(("input", "cached", "output", "reasoning"), 0), time.time()
        for _ in range(attempts if responses else 1):
            conn = (http.client.HTTPConnection(upstream.hostname, upstream.port, timeout=900) if upstream.scheme == "http"  # tests
                    else http.client.HTTPSConnection(upstream.hostname, 443, context=ssl.create_default_context(), timeout=900))
            conn.request(self.command, self.path, body=body, headers=headers)
            r = conn.getresponse()
            raw = r.read()
            result = None
            for k, v in usage(raw).items():
                tokens[k] += v
            if responses and r.status == 200:
                raw, calls, recoveries = rewrite_stream(raw)
                result = outcome(raw)
            tries.append(result or str(r.status))
            if result == "empty" and debug:
                tails.append(reasoning_tail(raw))
            if result != "empty":
                break
        with lock, open(log_path, "a") as f:
            f.write(json.dumps({"time": round(time.time(), 1), "path": self.path.split("?")[0], "model": model, "tries": tries,
                                "rewritten": calls, "recovered": recoveries, "ms": round((time.time() - start) * 1000),
                                "usage": tokens, **({"empty_reasoning_ends": tails} if tails else {})}) + "\n")
        self.send_response(r.status)
        for k, v in r.getheaders():
            if k.lower() not in HOP and k.lower() != "content-encoding":
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def refuse(self, message):
        body = json.dumps({"error": {"message": message, "type": "budget_exceeded", "code": "budget_exceeded"}}).encode()
        with lock, open(log_path, "a") as f:
            f.write(json.dumps({"time": round(time.time(), 1), "path": self.path.split("?")[0], "refused": message}) + "\n")
        self.send_response(400)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = relay

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", port), Shim).serve_forever()
