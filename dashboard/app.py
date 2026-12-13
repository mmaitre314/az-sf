"""The factory's dashboard: a phone-first page about the factory's runs, read from Log Analytics.

It runs in Azure Container Apps behind the platform's sign-in (infra/dashboard.bicep), and queries Log Analytics as the
container app's managed identity, so it holds no key. It renders on the server and sends no scripts.

Keep it to this one file and Python's standard library: Bicep ships the file to the container in an environment
variable (loadTextContent caps it at 131,072 characters), and the container runs a stock Python image.

Settings: WORKSPACE_ID, the Log Analytics workspace's ID; PORT, 8000 by default. To work on the page without Azure, set
DASHBOARD_SAMPLE to a file of query results in the shape of sample.json:

    DASHBOARD_SAMPLE=dashboard/sample.json python3 dashboard/app.py
"""
import html, json, os, re, threading, time, urllib.parse, urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOGS_API = os.environ.get("LOGS_API", "https://api.loganalytics.io")
DAY = "TimeGenerated > ago(1d)"
QUERIES = {  # each runs over the last 30 days
    "totals": f"""FactoryRuns_CL
| summarize Runs24h = countif({DAY}), Passed24h = countif({DAY} and Outcome == 'passed'),
    Cost24h = sumif(CostUsd, {DAY}), Tokens24h = sumif(InputTokens + OutputTokens, {DAY}),
    Runs30d = count(), Cost30d = sum(CostUsd)""",
    "runs": """FactoryRuns_CL
| top 25 by TimeGenerated desc
| project TimeGenerated, Source, Task, Title, Outcome, Checks, DurationSec, ModelCalls, InputTokens, OutputTokens,
    CostUsd, Url""",
}
# How each outcome shows: a status color, an icon and words, so that color never carries the meaning alone.
OUTCOMES = {
    "passed": ("good", "\u2713", "passed"),
    "failed": ("critical", "\u2717", "checks failed"),
    "error": ("critical", "!", "error"),
    "timeout": ("warning", "\u231b", "timed out"),
    "no_change": ("neutral", "\u2013", "no change"),
}
_token = {"value": None, "expires": 0.0}
DOT = " \u00b7 "


def token():
    """A Log Analytics token for the container app's managed identity, from Container Apps' identity endpoint."""
    if _token["value"] and time.time() < _token["expires"] - 300:
        return _token["value"]
    query = urllib.parse.urlencode({"resource": "https://api.loganalytics.io", "api-version": "2019-08-01"})
    request = urllib.request.Request(f"{os.environ['IDENTITY_ENDPOINT']}?{query}",
                                     headers={"X-IDENTITY-HEADER": os.environ["IDENTITY_HEADER"]})
    with urllib.request.urlopen(request, timeout=10) as response:
        data = json.load(response)
    _token.update(value=data["access_token"], expires=float(data["expires_on"]))
    return _token["value"]


def rows(result):
    """The first table of a Log Analytics query result, as a list of dicts."""
    table = result["tables"][0]
    names = [column["name"] for column in table["columns"]]
    return [dict(zip(names, row)) for row in table["rows"]]


def query(kql):
    body = json.dumps({"query": kql, "timespan": "P30D"}).encode()
    request = urllib.request.Request(f"{LOGS_API}/v1/workspaces/{os.environ['WORKSPACE_ID']}/query", data=body,
                                     headers={"Authorization": f"Bearer {token()}", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return rows(json.load(response))


def data():
    """The page's data: {"totals": [row], "runs": [rows]}, from Log Analytics or from DASHBOARD_SAMPLE."""
    sample = os.environ.get("DASHBOARD_SAMPLE")
    if sample:
        with open(sample) as f:
            return json.load(f)
    return {name: query(kql) for name, kql in QUERIES.items()}


def compact(n):
    """A count for a tile: 1,284, 12.9K, 558K, 4.2M."""
    n = n or 0
    for size, suffix in ((1e9, "B"), (1e6, "M"), (1e3, "K")):
        if n >= 10_000 and n >= size:
            value = n / size
            return (f"{value:.0f}" if value >= 100 else f"{value:.1f}".rstrip("0").rstrip(".")) + suffix
    return f"{n:,.0f}"


def money(x):
    x = x or 0
    if x == 0:
        return "$0"
    if x < 0.01:
        return "<$0.01"
    return f"${x:,.2f}" if x < 100 else f"${x:,.0f}"


def duration(seconds):
    seconds = seconds or 0
    if seconds < 90:
        return f"{seconds:.0f} s"
    if seconds < 5400:
        return f"{seconds / 60:.0f} min"
    return f"{seconds / 3600:.1f} h"


def parse_time(text):
    """A Log Analytics timestamp, which can have seven digits of fractional seconds."""
    text = re.sub(r"(\.\d{6})\d+", r"\1", text or "").replace("Z", "+00:00")
    return datetime.fromisoformat(text)


def ago(when, now):
    seconds = (now - when).total_seconds()
    if seconds < 60:
        return "just now"
    if seconds < 3600:
        return f"{seconds // 60:.0f} min ago"
    if seconds < 86400:
        return f"{seconds // 3600:.0f} h ago"
    return f"{seconds // 86400:.0f} d ago"


def safe_url(url):
    """Links go to GitHub only: a run's fields come from issues, which anyone can write."""
    return url if isinstance(url, str) and url.startswith("https://github.com/") else None


def esc(value):
    return html.escape(str(value if value is not None else ""))


def status(outcome):
    state, icon, words = OUTCOMES.get(outcome, ("neutral", "?", outcome or "unknown"))
    return f'<span class="status {state}"><span class="icon" aria-hidden="true">{icon}</span>{esc(words)}</span>'


def run_item(run, now):
    title = run.get("Title") or run.get("Task") or "Untitled run"
    url = safe_url(run.get("Url"))
    name = f'<a href="{esc(url)}">{esc(title)}</a>' if url else esc(title)
    facts = [ago(parse_time(run["TimeGenerated"]), now), duration(run.get("DurationSec")),
             f"{compact(run.get('ModelCalls'))} calls", money(run.get("CostUsd"))]
    return (f'<li class="run"><div class="title">{name}</div>'
            f'<div class="meta">{status(run.get("Outcome"))}<span>{esc(DOT.join(facts))}</span></div>'
            f'<div class="checks">{esc(run.get("Source"))}{DOT}{esc(run.get("Checks"))}</div></li>')


def tile(label, value):
    return f'<div class="card tile"><div class="label">{esc(label)}</div><div class="value">{esc(value)}</div></div>'


def page(content, now=None, error=None):
    """The page, from the data() dict. With an error, a page that says what went wrong instead."""
    now = now or datetime.now(timezone.utc)
    if error:
        body = (f'<section class="card"><h2>Couldn\'t read the runs</h2><p>{esc(error)}</p>'
                '<p class="label">The container\'s logs, in Log Analytics, have more.</p></section>')
    else:
        totals = (content.get("totals") or [{}])[0]
        runs, passed = totals.get("Runs24h") or 0, totals.get("Passed24h") or 0
        items = "".join(run_item(run, now) for run in content.get("runs") or [])
        body = (f'<section class="card hero"><div class="label">Runs, last 24 hours</div>'
                f'<div class="value">{compact(runs)}</div><div class="label">{compact(passed)} passed</div></section>'
                f'<div class="tiles">{tile("Spend, 24 h", money(totals.get("Cost24h")))}'
                f'{tile("Spend, 30 d", money(totals.get("Cost30d")))}'
                f'{tile("Tokens, 24 h", compact(totals.get("Tokens24h")))}</div>'
                f'<section class="card"><h2>Recent runs</h2>'
                + (f'<ul class="runs">{items}</ul>' if items else '<p class="label">No runs in the last 30 days.</p>')
                + '</section>')
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Factory</title>
<style>{STYLE}</style>
</head>
<body><main><header><h1>Factory</h1><p class="label">Runs and spend, from Log Analytics</p></header>{body}</main></body>
</html>
"""


STYLE = """
:root { color-scheme: light; --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --ink-2: #666666;
  --line: rgba(11, 11, 11, 0.10); --good: #0aac23; --warning: #fbb315; --critical: #dc3c3d; --neutral: #c2c2c2; }
@media (prefers-color-scheme: dark) {
  :root { color-scheme: dark; --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink-2: #9c9c9c;
    --line: rgba(255, 255, 255, 0.10); --neutral: #474747; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 16px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 640px; margin: 0 auto; padding: 16px; }
h1 { font-size: 22px; margin: 0; }
h2 { font-size: 16px; margin: 0 0 4px; }
a { color: inherit; }
.label { color: var(--ink-2); font-size: 14px; margin: 0; }
.card { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 16px; margin-top: 12px; }
.hero .value { font-size: 56px; font-weight: 600; line-height: 1.1; }
.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
.tile { padding: 12px; }
.tile .value { font-size: 22px; font-weight: 600; margin-top: 4px; }
.runs { list-style: none; margin: 0; padding: 0; }
.run { padding: 12px 0; border-top: 1px solid var(--line); }
.run:first-child { border-top: 0; }
.run .title { font-weight: 600; overflow-wrap: anywhere; }
.run .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin-top: 4px; font-size: 14px;
  font-variant-numeric: tabular-nums; }
.run .meta > span:last-child, .run .checks { color: var(--ink-2); }
.run .checks { font-size: 13px; margin-top: 2px; overflow-wrap: anywhere; }
.status { display: inline-flex; align-items: center; gap: 6px; }
.status .icon { display: inline-grid; place-items: center; width: 18px; height: 18px; border-radius: 50%;
  font-size: 12px; font-weight: 700; color: #ffffff; }
.good .icon { background: var(--good); }
.warning .icon { background: var(--warning); color: #0b0b0b; }
.critical .icon { background: var(--critical); }
.neutral .icon { background: var(--neutral); color: var(--ink); }
"""
HEADERS = {
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; "
                               "frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/healthz":
            return self.reply(200, "text/plain; charset=utf-8", "ok")
        if path != "/":
            return self.reply(404, "text/plain; charset=utf-8", "not found")
        try:
            body = page(data())
        except Exception as e:  # the page says what failed, and the log has the details
            print(f"dashboard: query failed: {e!r}", flush=True)
            body = page({}, error=f"Log Analytics didn't answer: {type(e).__name__}.")
        self.reply(200, "text/html; charset=utf-8", body)

    def reply(self, code, content_type, text):
        body = text.encode()
        self.send_response(code)
        for name, value in {"Content-Type": content_type, "Content-Length": str(len(body)), **HEADERS}.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)


def self_check():
    """Logs whether Log Analytics answers, since the page itself is behind the sign-in."""
    try:
        totals = query(QUERIES["totals"])[0]
        print(f"dashboard: Log Analytics answered: {totals.get('Runs30d')} runs in 30 days", flush=True)
    except Exception as e:
        print(f"dashboard: Log Analytics didn't answer: {e!r}", flush=True)


def main():
    port = int(os.environ.get("PORT", "8000"))
    server = ThreadingHTTPServer(("", port), Handler)
    print(f"dashboard: listening on port {port}", flush=True)
    if not os.environ.get("DASHBOARD_SAMPLE"):
        threading.Thread(target=self_check, daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
