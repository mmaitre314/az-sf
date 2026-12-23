"""Machines for work on text that nobody should trust: sandboxes in Azure Container Apps, each a small virtual machine.

What runs in one may do anything that the text says. So a locked sandbox reaches the model's chat API and nothing else, or
nothing at all, and holds no token: the proxy outside it signs its requests to the model. docs/08 says why it's built so.

infra/reports.bicep sets up what this needs, and tells it where that is:
- SANDBOX_GROUP: the address of the sandbox group, on the API that makes sandboxes.
- MODEL_HOST: the model's host, and MODEL_IDENTITY: the resource ID of the managed identity that may call it.
"""
import functools, hashlib, json, os, pathlib, secrets, subprocess, time, urllib.error, urllib.parse, urllib.request

HERE = pathlib.Path(__file__).resolve().parent
CHAT = "/openai/v1/chat/completions"  # The Responses API can call other servers, so it's not for a locked sandbox.
MOST = 20_000_000  # bytes to read of any answer: a sandbox's files can be as big as the code inside likes


@functools.cache
def bearer():
    """A token for the sandboxes' API. It's good for hours, so one is enough."""
    command = [HERE / "bin/entra-token", "https://dynamicsessions.io"]
    return "Bearer " + subprocess.run(command, capture_output=True, text=True, check=True).stdout.strip()


def call(method, path, body=None, /, **query):
    """One call to the sandbox group. Returns the answer: JSON as Python values, or bytes. A call for a file has a `path` in
    its query, too."""
    is_file = isinstance(body, bytes)
    request = urllib.request.Request(
        f"{os.environ['SANDBOX_GROUP']}{path}?{urllib.parse.urlencode({'api-version': '2026-09-01-preview', **query})}",
        body if is_file or body is None else json.dumps(body).encode(), method=method, headers={
            "Authorization": bearer(), "Content-Type": "application/octet-stream" if is_file else "application/json"})
    for tries_left in (2, 1, 0):
        try:
            with urllib.request.urlopen(request, timeout=300) as answer:
                content = answer.read(MOST)
                return json.loads(content or "{}") if "json" in answer.headers.get("Content-Type", "json") else content
        except urllib.error.HTTPError as e:
            if e.code < 500 or method != "GET" or not tries_left:
                raise RuntimeError(f"{method} {path}: HTTP {e.code} {e.read()[:500].decode(errors='replace')}") from None
        except OSError as e:
            if method != "GET" or not tries_left:
                raise RuntimeError(f"{method} {path}: {e}") from None
        time.sleep(2)


def through_proxy(default, rules=()):
    return {"http": {"defaultAction": default, "trafficInspection": "Full", "enforcementMode": "Enforced",
                     "rules": list(rules)}}


def reaches_only(*paths):
    """The network rules of a locked sandbox: POST to these paths on the model's host, and nothing else. The proxy adds the
    token to those requests, so the code inside never holds one."""
    identity = {"resource": "https://cognitiveservices.azure.com", "format": "Bearer {value}", "type": "UserAssigned",
                "identityResourceId": os.environ["MODEL_IDENTITY"]}
    return through_proxy("Deny", [
        {"name": "model", "match": {"host": os.environ["MODEL_HOST"], "path": path, "methods": ["POST"], "scheme": "https"},
         "action": {"type": "Transform", "headers": [
             {"operation": "Set", "name": "Authorization", "valueRef": {"managedIdentityRef": identity}}]}}
        for path in paths])


class Sandbox:
    """A sandbox, deleted when the `with` block ends. Azure deletes it after `minutes` in case this code can't."""

    def __init__(self, source, network, minutes):
        self.settings = {
            "sourcesRef": source, "egressPolicy": network,
            # Without this, the code inside can ask for tokens of the group's identity.
            "identitySettings": [{"identity": os.environ["MODEL_IDENTITY"], "lifecycle": "None"}],
            "lifecycle": {"autoDeletePolicy": {"enabled": True, "deleteIntervalInSeconds": minutes * 60,
                                               "trigger": "AfterCreation"}},
            # A snapshot has its own size, and Azure refuses another.
            **({} if "snapshot" in source else {"resources": {"cpu": "2000m", "memory": "4096Mi"}})}

    def __enter__(self):
        self.path = "/sandboxes/" + call("POST", "/sandboxes", self.settings)["id"]
        until = time.time() + 120
        while (state := call("GET", self.path).get("state")) != "Running":
            if time.time() > until:
                self.__exit__()
                raise RuntimeError(f"the sandbox is still {state} after 2 minutes")
            time.sleep(0.3)
        return self

    def __exit__(self, *_):
        try:
            call("DELETE", self.path)
        except RuntimeError as e:
            print(f"couldn't delete a sandbox, so Azure does when its time is up: {e}")

    def run(self, command):
        """Runs a shell command that ends within a minute or so. Returns its exit code and what it printed."""
        done = call("POST", self.path + "/executeShellCommand", {"command": command})
        return done["exitCode"], done["stdout"] + done["stderr"]

    def run_long(self, command, seconds, meanwhile=lambda: None):
        """The same for a command that takes longer than one call may. Calls `meanwhile` every few seconds. The exit code is
        None if the command didn't end in time."""
        self.put("/tmp/long.sh", command.encode())
        self.run("rm -f /tmp/long.exit; setsid nohup sh -c 'bash /tmp/long.sh >/tmp/long.log 2>&1; echo $? >/tmp/long.exit' "
                 ">/dev/null 2>&1 &")
        until, code = time.time() + seconds, ""
        while not code and time.time() < until:
            time.sleep(2)
            meanwhile()
            code = self.run("cat /tmp/long.exit 2>/dev/null")[1].strip()
        return int(code) if code.isdigit() else None, self.get("/tmp/long.log").decode(errors="replace")

    def put(self, path, content):
        call("POST", self.path + "/files", content, path=path, createDirs="true")

    def get(self, path):
        content = call("GET", self.path + "/files", path=path)
        return content if isinstance(content, bytes) else json.dumps(content).encode()

    def ways_out(self, *nothing):
        """What the code inside could reach but for the model, as ways_out.py finds it. That's nothing in a locked sandbox,
        and with "nothing", not even the model. Settings alone don't show that, and Azure can change what they do."""
        self.put("/tmp/ways_out.py", (HERE / "ways_out.py").read_bytes())
        _, out = self.run(" ".join(["python3 /tmp/ways_out.py", os.environ["MODEL_HOST"], *nothing]))
        *found, end = out.strip().splitlines() or [""]
        return found if end.startswith("tried ") else [f"an answer to the question: {out[-300:]}"]

    def mark(self):
        """Leaves a mark in the proxy's list of requests: one for a name that nobody else knows. Returns that name."""
        name = f"{secrets.token_hex(8)}.example.com"
        self.run(f"curl -sk -m 5 https://{name}/")
        return name

    def requests(self, since):
        """What the code inside asked the proxy for since that mark, as two lists: what it let through, and what it refused.
        It keeps the last 50 of each. The third value says if that's all that it refused: both marks are there. Its lists
        are up to 15 seconds behind, so this waits for a new mark to show up."""
        mark, until = self.mark(), time.time() + 60
        while True:
            seen = call("GET", self.path + "/egressDecisions").get("http") or {}
            times = {r.get("host"): r.get("timestamp", "") for r in seen.get("denied") or []}
            if mark in times or time.time() > until:
                break
            time.sleep(1)
        start, end = times.get(since, ""), times.get(mark, "9")
        return *([f"{r.get('method')} {r.get('host')}{r.get('path') or ''}" for r in seen.get(verdict) or []
                  if start < r.get("timestamp", "") < end] for verdict in ("allowed", "denied")), {since, mark} <= set(times)


def name_of_tools():
    """What the snapshot with the tools is labeled: the version of install-tools.sh, and the month."""
    version = hashlib.sha256((HERE / "install-tools.sh").read_bytes()).hexdigest()[:12]
    return f"{version}-{time.strftime('%Y-%m', time.gmtime())}"


def tools(meanwhile=lambda: None):
    """The source for sandboxes that start with the tools in them: a snapshot of one where install-tools.sh ran. Each version
    of that file gets one, and each month, since the machine it starts from gets updates. That takes a minute or two, in
    which it calls `meanwhile` every few seconds."""
    name = name_of_tools()
    snapshots = [s for s in call("GET", "/snapshots").get("value") or [] if "tools" in (s.get("labels") or {})]
    for snapshot in snapshots:
        if snapshot["labels"]["tools"] == name:
            return {"snapshot": {"id": snapshot["id"]}}
    # It needs the internet, but goes through the proxy as well, like the locked ones that start from its snapshot.
    with Sandbox({"diskImage": {"name": "node-24", "isPublic": True}}, through_proxy("Allow"), 20) as box:
        box.put("/opt/install-tools.sh", (HERE / "install-tools.sh").read_bytes())
        code, out = box.run_long("bash /opt/install-tools.sh", 600, meanwhile)
        if code != 0:
            raise RuntimeError(f"install-tools.sh ended with {code}: {out[-2000:]}")
        made = call("POST", box.path + "/snapshot", {"labels": {"tools": name}})
    for snapshot in snapshots:  # of last month, or of another version
        call("DELETE", "/snapshots/" + snapshot["id"])
    return {"snapshot": {"id": made["id"]}}
