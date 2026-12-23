// The factory's dashboard, a static page. It signs you in with Microsoft Entra through MSAL, then gets the runs from the
// dashboard's API, a Logic App that reads Log Analytics as its own identity. Your token is for the factory's API, whose
// Logic Apps take it, and nothing else, and nothing on the site holds an identity or a secret. /api/config says which
// Entra app and tenant to sign in with, which scope to ask for (the factory API's .default), and where the dashboard's
// API is; infra/dashboard.bicep sets them.
//
// When it can't sign you in silently, the page goes to Microsoft's sign-in page by itself, once: it shows a button if you
// come back without being signed in, or once you've had it forget you.
//
// The API takes a few seconds, so the page keeps the runs it read last in the browser, and shows them meanwhile.
//
// A run's log has a view of its own, in log.js.
//
// Browsers can install the page as an app, which manifest.json describes. It's the same page, in a window of its own.
//
// What happens goes to telemetry.js, sign-in above all: each fact under "How you were signed in" but your name, MSAL's
// warnings, the calls the page makes, its errors, and how each load ended, in the installed app or in a tab. It sends
// them to Application Insights if /api/config names a resource.
"use strict";

// What a refusal from the dashboard's API means. Its queries are in infra/dashboard.bicep.
const API_REFUSALS = {
  403: "It takes only tokens of the account that deployed infra/dashboard-signin.bicep.",
  502: "It couldn't read Log Analytics.",
};
// How each outcome shows: a status color, an icon and words, so that color never carries the meaning alone.
const OUTCOMES = {
  passed: ["good", "✓", "passed"],
  failed: ["critical", "✗", "checks failed"],
  error: ["critical", "!", "error"],
  timeout: ["warning", "⌛", "timed out"],
  no_change: ["neutral", "–", "no change"],
  running: ["active", "…", "running"],
};
// The same for the stages of a run. Any other state shows like one that's still to come.
const STATES = {
  done: ["good", "✓", "done"],
  running: ["active", "…", "going on"],
  waiting: ["warning", "!", "waiting for you"],
  failed: ["critical", "✗", "failed"],
  todo: ["to-come", "", "to come"],
};
const LOST = ["critical", "!", "stopped reporting"];
// The worker records a run every 30 seconds while it goes on. After this long without a record, in milliseconds, the run
// has ended without saying so, as when GitHub cancels its job.
const LOST_AFTER = 10 * 60e3;
const DOT = " · ";

const $ = (id) => document.getElementById(id);

// telemetry.js's telemetry, or stand-ins that do nothing if it didn't load, as when a content blocker stops it.
const report = (() => {
  try {
    return telemetry;
  } catch {
    const nothing = () => {};
    return { configure: nothing, trace: nothing, event: nothing, exception: nothing, dependency: nothing,
      pageView: nothing, flush: async () => "off: telemetry.js didn't load" };
  }
})();

// Builds an element. Children that are strings become text, so nothing from the data is ever parsed as HTML.
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs || {})) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function say(title, text, ...extra) {
  $("message").replaceChildren(el("h2", {}, title), ...(text ? [el("p", { class: "label" }, text)] : []), ...extra);
  $("message").hidden = false;
}

// What the sign-in tried and how it ended, under "How you were signed in". Each fact goes to Application Insights too,
// with `details` if given, but for your name and what telemetry.js reports itself.
const NOT_SENT = new Set(["Signed in as", "Blocked by the Content Security Policy", "Telemetry"]);
const facts = [];
function note(label, value, details) {
  facts.push(el("dt", {}, label), el("dd", {}, value));
  $("signin-facts").replaceChildren(...facts);
  if (!NOT_SENT.has(label)) report.trace(`${label}: ${value}`, 1, { step: label, ...details });
}

function failure(e) {
  return (e && (e.errorCode || e.message || e.name)) || String(e);
}

// What an MSAL error says about why a sign-in failed, with the IDs that Microsoft Entra's sign-in logs know it by.
function why(e) {
  return { message: e?.message, errorCode: e?.errorCode, subError: e?.subError, errorNo: e?.errorNo,
    correlationId: e?.correlationId, traceId: e?.traceId };
}

// fetch, telling Application Insights what the page called, how it answered and how long it took.
async function timedFetch(name, url, options) {
  const started = performance.now();
  let status = 0;
  try {
    const response = await fetch(url, options);
    status = response.status;
    return response;
  } finally {
    report.dependency({ name, url, status, duration: performance.now() - started,
      success: status >= 200 && status < 300 });
  }
}

async function loadConfig() {
  const response = await timedFetch("GET /api/config", "/api/config");
  if (response.status === 503) {
    report.configure((await response.json().catch(() => ({}))).insightsConnectionString);
    say("Sign-in isn't set up yet",
      "Deploy infra/dashboard-signin.bicep to register this page with Microsoft Entra, then infra/main.bicep again.");
    return null;
  }
  if (!response.ok) throw new Error(`/api/config answered ${response.status}`);
  const config = await response.json();
  report.configure(config.insightsConnectionString);
  return config;
}

// The silent ways to get a token, in the order MSAL itself tries them, one at a time so the page can say which worked:
// a cached access token, the cached refresh token (good for 24 hours in a single-page app), then a hidden iframe that
// signs in with your Microsoft Entra session cookie. Browsers that block third-party cookies, such as Safari, make the
// iframe fail. Returns [result, how], or [null, null] when only an interactive sign-in will do.
async function silentToken(pca, scopes) {
  const account = pca.getActiveAccount() || pca.getAllAccounts()[0];
  if (!account) {
    try {
      const result = await pca.ssoSilent({ scopes });
      return [result, "hidden iframe, with your Entra session (ssoSilent)"];
    } catch (e) {
      note("Not by a hidden iframe (ssoSilent)", failure(e), why(e));
      return [null, null];
    }
  }
  const ways = [
    [msal.CacheLookupPolicy.AccessToken, "access token cached in this browser"],
    [msal.CacheLookupPolicy.RefreshToken, "refresh token cached in this browser"],
    [msal.CacheLookupPolicy.Skip, "hidden iframe, with your Entra session"],
  ];
  for (const [cacheLookupPolicy, how] of ways) {
    try {
      return [await pca.acquireTokenSilent({ scopes, account, cacheLookupPolicy }), how];
    } catch (e) {
      note(`Not by ${how}`, failure(e), why(e));
    }
  }
  return [null, null];
}

// One query's answer from Log Analytics, a table of columns and rows, as one object per row.
function rows(answer) {
  const table = answer.tables[0];
  const names = table.columns.map((column) => column.name);
  return table.rows.map((row) => Object.fromEntries(row.map((value, i) => [names[i], value])));
}

async function askApi(url, token) {
  const response = await timedFetch("GET dashboard API", url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    throw new Error(`The dashboard's API answered ${response.status}. ${API_REFUSALS[response.status] || ""}`.trim());
  }
  return response.json();
}

// The runs, which every answer of the API has.
function runsIn(answer) {
  return { totals: rows(answer.totals), runs: rows(answer.runs), daily: answer.daily ? rows(answer.daily) : [] };
}

// The rows that a request asked for besides the runs, unless the API is older than the page.
function rowsOf(answer, name) {
  if (!answer[name]) throw new Error("The dashboard's API doesn't return them yet. Deploy infra/main.bicep again.");
  return rows(answer[name]);
}

// Asks the dashboard's API, with what the request adds to its address, and a token for it. main() sets it once you're
// signed in.
let api = null;

// A count for a tile: 1,284, 12.9K, 558K, 4.2M.
function compact(n) {
  n = n || 0;
  for (const [size, suffix] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
    if (n >= 10000 && n >= size) {
      const value = n / size;
      return (value >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, "")) + suffix;
    }
  }
  return Math.round(n).toLocaleString("en-US");
}

function money(x) {
  x = x || 0;
  if (x === 0) return "$0";
  if (x < 0.01) return "<$0.01";
  if (x < 100) return "$" + x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return "$" + Math.round(x).toLocaleString("en-US");
}

// Formats a share as a whole percent, or en dash if unavailable.
function percent(part, whole) {
  if (typeof part !== "number" || typeof whole !== "number" || whole === 0) return "–";
  return `${Math.round((part / whole) * 100)}%`;
}

function duration(seconds) {
  seconds = seconds || 0;
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

// The last 14 days in UTC, oldest first, as { day, cost }. The API leaves out the days without runs.
function lastDays(daily, now) {
  const costs = new Map((daily || []).map((row) => [row.Day.slice(0, 10), row.CostUsd]));
  return Array.from({ length: 14 }, (_, i) => {
    const day = new Date(now.getTime() - (13 - i) * 86400e3).toISOString().slice(0, 10);
    return { day, cost: costs.get(day) || 0 };
  });
}

// Such as "Dec 13".
function dayName(day) {
  return new Date(day).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function svgEl(tag, attrs, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

// The days as bars, with the highest amount above its bar, and as a table.
function spendChart(days) {
  const max = Math.max(...days.map((d) => d.cost));
  if (!max) return [el("p", { class: "label" }, "No spend in the last 14 days.")];
  const [width, top, bottom, barWidth] = [320, 18, 100, 16];
  const slot = width / days.length;
  const bars = days.map(({ day, cost }, i) => {
    const height = Math.max(cost / max * (bottom - top), 2);
    const r = Math.min(4, height); // of the top corners
    const path = `M${i * slot + (slot - barWidth) / 2},${bottom} v${r - height} a${r},${r} 0 0 1 ${r},${-r}`
      + ` h${barWidth - 2 * r} a${r},${r} 0 0 1 ${r},${r} v${height - r} z`;
    return svgEl("g", {}, svgEl("title", {}, `${dayName(day)}: ${money(cost)}`),
      svgEl("rect", { class: "slot", x: i * slot, y: 0, width: slot, height: bottom }),
      ...(cost ? [svgEl("path", { class: "bar", d: path })] : []));
  });
  // Above the first or the last bar, the amount starts or ends at the chart's edge, to stay inside.
  const highest = days.findIndex((d) => d.cost === max);
  const [x, anchor] = highest === 0 ? [0, "start"] : highest === days.length - 1 ? [width, "end"]
    : [(highest + 0.5) * slot, "middle"];
  const [first, last] = [dayName(days[0].day), dayName(days.at(-1).day)];
  const total = days.reduce((sum, d) => sum + d.cost, 0);
  return [
    svgEl("svg", { class: "chart", viewBox: `0 0 ${width} 120`, role: "img",
      "aria-label": `Spend per day, ${first} to ${last}: ${money(total)} in all, ${money(max)} at most.` },
      ...bars,
      svgEl("line", { class: "baseline", x1: 0, y1: bottom, x2: width, y2: bottom }),
      svgEl("text", { x, y: top - 6, "text-anchor": anchor }, money(max)),
      svgEl("text", { x: 0, y: 115 }, first),
      svgEl("text", { x: width, y: 115, "text-anchor": "end" }, last)),
    el("details", {}, el("summary", {}, "Spend per day"),
      el("table", {}, el("tr", {}, el("th", {}, "Day (UTC)"), el("th", {}, "Spend")),
        ...days.map(({ day, cost }) => el("tr", {}, el("td", {}, dayName(day)), el("td", {}, money(cost)))))),
  ];
}

// Log Analytics times can have seven digits of fractional seconds, which some browsers won't parse.
function parseTime(text) {
  return new Date(String(text || "").replace(/(\.\d{3})\d+/, "$1"));
}

// The stages of a run, which the API returns as a string of JSON. Older runs have none.
function stagesOf(run) {
  try {
    const stages = JSON.parse(run.Stages);
    return Array.isArray(stages) ? stages.filter((stage) => stage && stage.Name) : [];
  } catch {
    return [];
  }
}

// The factory's pull requests by their branch, as GitHub's API has them, once it has answered.
let pulls = new Map();

// A stage that ends on GitHub, after the worker is done, with how far its pull request is. Any other stays as it is.
function onGitHub(stage) {
  const pull = pulls.get(stage.Branch);
  if (!pull) return stage;
  const found = { ...stage, Url: pull.html_url };
  if (stage.Until === "opened") return { ...found, State: "done", Result: `#${pull.number}` };
  found.Start = pull.created_at;
  if (pull.merged_at) return { ...found, State: "done", End: pull.merged_at };
  if (pull.closed_at) return { ...found, State: "failed", End: pull.closed_at, Result: "closed without merging" };
  return { ...found, State: "waiting" };
}

// The runs whose stages are open, by their RunId: each time that the runs are read, the list of them is built again.
const openStages = new Set();

// How far a run is: a mark for each of its stages, which opens to what came of them. Null for a run without stages.
function stageRow(run, now) {
  // In a run that stopped reporting nothing goes on anymore, and it doesn't say since when.
  const stages = stagesOf(run).map((stage) => (
    stage.State === "running" && lost(run, now) ? { ...stage, State: "failed", Start: "" } : onGitHub(stage)));
  if (!stages.length) return null;
  const look = (stage) => STATES[stage.State] || STATES.todo;
  const mark = (stage, attrs) => el("span", { class: `mark ${look(stage)[0]}`, ...attrs }, look(stage)[1]);
  const took = ({ State, Start, End }) => {
    const end = End ? parseTime(End) : ["running", "waiting"].includes(State) ? now : null;
    return Start && end ? [duration(Math.max(0, end - parseTime(Start)) / 1000)] : [];
  };
  // What goes on or waits for you says more than what failed on the way there.
  const first = (...states) => stages.find((stage) => states.includes(look(stage)));
  const current = first(STATES.running, STATES.waiting) || first(STATES.failed) || first(STATES.todo);
  const done = stages.filter((stage) => look(stage) === STATES.done).length;
  const row = el("details", { class: "stages" },
    el("summary", {},
      el("span", { class: "marks", role: "img", "aria-label": stages.map((s) => `${s.Name}: ${look(s)[2]}`).join(", ") },
        ...stages.map((stage) => mark(stage))),
      " ", el("span", { class: "current" }, `${done} of ${stages.length}${current ? DOT + current.Name : ""}`)),
    el("ol", {}, ...stages.map((stage) => el("li", {}, mark(stage, { "aria-hidden": "true" }), el("div", {},
      safeUrl(stage.Url) ? el("a", { href: stage.Url }, stage.Name) : stage.Name,
      el("div", { class: "label" }, [look(stage)[2], ...took(stage), ...(stage.Result ? [stage.Result] : [])].join(DOT)))))));
  row.open = openStages.has(run.RunId);
  row.addEventListener("toggle", () => openStages[row.open ? "add" : "delete"](run.RunId));
  return row;
}

function ago(when, now) {
  const seconds = (now - when) / 1000;
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

// Links go to GitHub only: a run's fields come from issues, which anyone can write.
function safeUrl(url) {
  return typeof url === "string" && url.startsWith("https://github.com/") ? url : null;
}

// What a reply held, by its Status. Any other Status is the HTTP status of a request that failed.
const REPLIES = { call: "tool call", text: "text", empty: "nothing" };

function callRow(call) {
  const reply = [REPLIES[call.Status] || `HTTP ${call.Status}`, ...(call.Tries > 1 ? [`${call.Tries} tries`] : []),
    ...(call.Recovered ? ["recovered"] : [])];
  return el("tr", {}, el("td", {}, parseTime(call.TimeGenerated).toLocaleTimeString()), el("td", {}, reply.join(DOT)),
    ...[`${((call.LatencyMs || 0) / 1000).toFixed(1)} s`, compact(call.InputTokens), compact(call.OutputTokens)]
      .map((value) => el("td", { class: "number" }, value)));
}

// A run's model calls, which the page asks the API for when you open them, and again once there are more.
function modelCalls(runId) {
  const calls = el("div", {});
  const details = el("details", { class: "calls" }, el("summary", {}, "Model calls"), calls);
  let [count, asked] = [];
  async function read() {
    if (!details.open || asked === count) return;
    if (!asked) calls.replaceChildren("Loading…");
    asked = count;
    try {
      const read = rowsOf(await api.ask(`&run=${encodeURIComponent(runId)}`), "calls");
      calls.replaceChildren(read.length ? el("table", {},
        el("tr", {}, ...["Time", "Reply"].map((name) => el("th", {}, name)),
          ...["Took", "In", "Out"].map((name) => el("th", { class: "number" }, name))),
        ...read.map(callRow)) : "None recorded.");
    } catch (e) {
      asked = undefined;
      calls.replaceChildren(`Couldn't read them. ${failure(e)}`);
      report.exception(e, { step: "model calls" });
    }
  }
  details.addEventListener("toggle", read);
  return { details, now: (many) => { count = many || 0; read(); } };
}

function lost(run, now) {
  return run.Outcome === "running" && now - parseTime(run.TimeGenerated) > LOST_AFTER;
}

// What a run worked on, how it went and what its checks said, in the list of runs and on top of its log.
function runHead(run, now, ...links) {
  const title = run.Title || run.Task || "Untitled run";
  const url = safeUrl(run.Url);
  const [state, icon, words] = lost(run, now) ? LOST
    : OUTCOMES[run.Outcome] || ["neutral", "?", run.Outcome || "unknown"];
  const facts = [ago(parseTime(run.TimeGenerated), now), duration(run.DurationSec), `${compact(run.ModelCalls)} calls`,
    money(run.CostUsd)];
  return [
    el("div", { class: "title" }, url ? el("a", { href: url }, title) : title),
    el("div", { class: "meta" },
      el("span", { class: `status ${state}` }, el("span", { class: "icon", "aria-hidden": "true" }, icon), words),
      el("span", { class: "facts" }, facts.join(DOT))),
    el("div", { class: "meta" }, el("div", { class: "checks" }, `${run.Source ?? ""}${DOT}${run.Checks ?? ""}`), ...links),
  ];
}

// The runs on the page by their RunId: the item of each, what it shows, and its model calls.
const items = new Map();

// A run's item in the list. When the page reads the runs again, the run keeps its item, and in there, only what shows
// something else is replaced. So what you opened, selected or went to with the keyboard stays.
function runItem(run, now) {
  const log = run.Steps ? [el("a", { class: "to-log", href: `#log=${encodeURIComponent(run.RunId)}` }, "Log")] : [];
  const parts = [...runHead(run, now, ...log), stageRow(run, now)].filter(Boolean);
  if (!run.RunId) return el("li", { class: "run" }, ...parts);
  if (!items.has(run.RunId)) {
    const calls = modelCalls(run.RunId);
    items.set(run.RunId, { calls, item: el("li", { class: "run" }, calls.details) });
  }
  const { item, calls } = items.get(run.RunId);
  const old = [...item.children].slice(0, -1);
  if (old.length !== parts.length) {
    old.forEach((part) => part.remove());
    item.prepend(...parts);
  } else {
    old.forEach((part, i) => renew(part, parts[i]));
  }
  calls.now(run.ModelCalls);
  return item;
}

// Puts a new version of a part of the page in place of the old one, unless they look the same. If you had gone to a link
// or a summary in there with the keyboard, you're on the new one's.
function renew(old, part) {
  if (part.outerHTML === old.outerHTML) return;
  const stops = (of) => [...of.querySelectorAll("a, summary")];
  const at = stops(old).indexOf(document.activeElement);
  old.replaceWith(part);
  stops(part)[at]?.focus({ preventScroll: true });
}

// Puts these items into a list, and doesn't touch those that are in their place already.
function fill(list, wanted) {
  const at = document.activeElement;
  [...list.children].forEach((item) => wanted.includes(item) || item.remove());
  wanted.forEach((item, i) => list.children[i] === item || list.insertBefore(item, list.children[i] || null));
  if (list.contains(at)) at.focus({ preventScroll: true }); // an item that moves loses the focus
}

// When the runs shown were read, such as "2:41 PM", or "Sun 2:41 PM" on another day, and what's up with newer ones.
function showAge(time, newer = "") {
  const at = new Date(time);
  const today = at.toDateString() === new Date().toDateString();
  $("age").textContent = "As of " + at.toLocaleString(undefined, { ...(!today && { weekday: "short" }), hour: "numeric",
    minute: "2-digit" }) + (newer && DOT + newer);
}

let shown = null; // the runs on the page, and when they were read

function listRuns() {
  const now = new Date();
  fill($("runs"), shown.runs.length ? shown.runs.map((run) => runItem(run, now))
    : [el("li", { class: "label" }, "No runs in the last 30 days.")]);
}

function showRuns({ time, totals, runs, daily }, newer) {
  shown = { runs, time };
  const t = totals[0] || {};
  $("runs24h").textContent = compact(t.Runs24h);
  $("passed24h").textContent = `${compact(t.Passed24h)} passed`;
  $("cost24h").textContent = money(t.Cost24h);
  $("cost30d").textContent = money(t.Cost30d);
  $("tokens24h").textContent = compact(t.Tokens24h);
  $("passed30d").textContent = percent(t.Passed30d, t.Runs30d);
  const chart = el("div", { id: "daily" }, ...spendChart(lastDays(daily, new Date())));
  if ($("daily").querySelector("details[open]")) chart.querySelector("details")?.setAttribute("open", "");
  renew($("daily"), chart);
  listRuns();
  showAge(time, newer);
  $("message").hidden = true;
  $("dashboard").hidden = false;
}

// The labels that say where the factory is with an issue, and the words for them.
const BOARD = { "factory:ready": "Waiting", "factory:pr-open": "Pull request open", "factory:needs-work": "Needs you" };

// A list from GitHub's public API, which takes 60 requests an hour without a token.
const REPO = "mmaitre314/az-sf";
async function askGitHub(path) {
  const response = await fetch(`https://api.github.com/repos/${REPO}/${path}&per_page=100`,
    { signal: AbortSignal.timeout(10e3) });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  return response.json();
}

// Finds the pull requests of the factory's branches, and shows the runs' stages that end with them. Never fails, so that the
// runs show anyway.
async function readPulls() {
  try {
    // Anyone can open one from a copy of their own, with a branch of the same name. The newest comes first.
    const ours = (await askGitHub("pulls?state=all")).filter((pull) => pull.head.repo?.full_name === REPO);
    pulls = new Map(ours.reverse().map((pull) => [pull.head.ref, pull]));
    if (shown) listRuns();
  } catch (e) {
    report.exception(e, { step: "pull requests" });
  }
}

// Shows how many open issues have each of the factory's labels, with links to the newest. GitHub lists pull requests with
// them. Never fails, so that the runs show anyway.
async function showBoard() {
  const board = $("board");
  try {
    const issues = (await askGitHub("issues?state=open")).filter((issue) => !issue.pull_request);
    board.replaceChildren(...Object.entries(BOARD).flatMap(([label, words]) => {
      const found = issues.filter((issue) => issue.labels.some((l) => l.name === label));
      return [el("div", { class: "label" }, `${words}: ${found.length}`),
        el("ul", { class: "board" }, ...found.slice(0, 5).map((issue) => {
          const url = safeUrl(issue.html_url);
          return el("li", {}, url ? el("a", { href: url }, issue.title) : issue.title);
        }))];
    }));
  } catch (e) {
    board.textContent = "GitHub didn't answer.";
    report.exception(e, { step: "issues" });
  }
}

// Reads the runs again, as when you come back from a log that you read for a while. Returns whether it could.
async function updateRuns() {
  try {
    showRuns({ ...runsIn(await api.ask("")), time: Date.now() });
    return true;
  } catch (e) {
    showAge(shown.time, "couldn't update");
    report.exception(e, { step: "runs" });
    return false;
  }
}

// Waits this long, and then until the page can be seen.
async function waitToBeSeen(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
  while (document.visibilityState !== "visible") {
    await new Promise((resolve) => document.addEventListener("visibilitychange", resolve, { once: true }));
  }
}

// While a run goes on, reads the runs again as often as the worker records one, as long as you look at them. A run's pull
// request opens a minute or so after its end, so the page also looks for that, for up to OPENS_WITHIN.
const UPDATE_AFTER = 30e3; // ms
const UPDATE_WITHIN = 5 * 60e3; // ms, when the API keeps failing
const OPENS_WITHIN = 5 * 60e3; // ms
async function followRuns() {
  for (let wait = UPDATE_AFTER; ;) {
    await waitToBeSeen(wait);
    if (openedLog) continue;
    const now = new Date();
    const goesOn = shown.runs.some((run) => run.Outcome === "running" && !lost(run, now));
    const opensSoon = shown.runs.some((run) => run.Outcome !== "running" && now - parseTime(run.TimeGenerated) < OPENS_WITHIN
      && stagesOf(run).some((stage) => stage.Until === "opened" && !pulls.has(stage.Branch)));
    if (opensSoon) await readPulls();
    if (goesOn) wait = (await updateRuns()) ? UPDATE_AFTER : Math.min(2 * wait, UPDATE_WITHIN);
  }
}

// The runs read last, in localStorage: { account, time, totals, runs }. The page shows them only to the account that
// read them, once it's signed in. They go after a day, when that account has to sign in again, and with its tokens.
const LAST_RUNS = "factory.dashboard.runs";
const LAST_RUNS_MAX_AGE = 24 * 3600e3;

function keepRuns(read) {
  try {
    localStorage.setItem(LAST_RUNS, JSON.stringify(read));
  } catch {
    // Storage is full or blocked: the next load has nothing to show until the API answers.
  }
}

function forgetRuns() {
  try {
    localStorage.removeItem(LAST_RUNS);
  } catch {
    // Blocked, so nothing was kept.
  }
}

// Shows the runs that `account` read last, if they're recent enough. Returns when that was, or null.
function showLastRuns(account) {
  try {
    const last = JSON.parse(localStorage.getItem(LAST_RUNS));
    const age = Date.now() - last.time;
    if (last.account === account && age >= 0 && age < LAST_RUNS_MAX_AGE) {
      showRuns(last, "updating…");
      return last.time;
    }
  } catch {
    // Nothing kept, or not in the shape that this version of the page keeps.
  }
  forgetRuns();
  return null;
}

// Why this tab waits for you to press the button, if it does, rather than go to Microsoft's sign-in page by itself:
// - "left": it went there, and you haven't signed in since. Without this, a sign-in that fails would go round in
//   circles, and the browser's Back button would take you to Microsoft again.
// - "forgotten": you had it forget you. It doesn't try silently either, since that could sign you right back in.
const WAIT = "factory.dashboard.wait";

function whyWait() {
  try {
    return sessionStorage.getItem(WAIT);
  } catch {
    return null; // Storage is blocked, which stops setWait() too.
  }
}

// Keeps the reason, or null once you're signed in. Returns whether the browser let it.
function setWait(reason) {
  try {
    if (reason) sessionStorage.setItem(WAIT, reason);
    else sessionStorage.removeItem(WAIT);
    return true;
  } catch {
    return false;
  }
}

// Signs you in and shows the runs. Resolves to how the load ended, for Application Insights.
async function main() {
  // A call that the Content Security Policy blocks fails without saying why, so the page says it.
  document.addEventListener("securitypolicyviolation", (e) =>
    note("Blocked by the Content Security Policy", `${e.blockedURI} (${e.effectiveDirective})`));
  const config = await loadConfig();
  if (!config) return "not set up";
  const scopes = [config.apiScope];
  const pca = new msal.PublicClientApplication({
    auth: {
      clientId: config.clientId,
      authority: `https://login.microsoftonline.com/${config.tenantId}`,
      redirectUri: `${location.origin}/redirect.html`,
    },
    // Shared by the site's tabs, and kept when a tab closes. MSAL encrypts it with a key it keeps in a session cookie,
    // so the tokens stop working when the browser session ends.
    cache: { cacheLocation: "localStorage" },
    // MSAL's warnings and errors go to Application Insights, but for those it says hold personal data.
    system: {
      loggerOptions: {
        logLevel: msal.LogLevel.Warning,
        piiLoggingEnabled: false,
        loggerCallback: (level, message, containsPii) => {
          if (!containsPii) report.trace(message, level === msal.LogLevel.Error ? 3 : 2, { source: "MSAL" });
        },
      },
    },
  });
  await pca.initialize();
  const forget = $("forget");
  forget.hidden = false;
  forget.addEventListener("click", async () => {
    forgetRuns();
    await pca.clearCache();
    setWait("forgotten");
    location.reload();
  });

  // Goes to Microsoft's sign-in page, which sends you back here. `by` is what started it: the page, or the button.
  function signIn(by) {
    const account = pca.getActiveAccount() || pca.getAllAccounts()[0];
    report.event("Sign-in started", { by, account: account ? "known" : "none" });
    say("Signing you in", "Taking you to Microsoft…");
    pca.acquireTokenRedirect({ scopes, account }).catch((e) => {
      // MSAL calls it cancelled when the browser's Back button shows this page again as it was. You may have signed in
      // since, so start over.
      if (e?.errorCode === "user_cancelled") return location.reload();
      report.exception(e, { step: "sign-in page (redirect)" });
      offerSignIn("Couldn't start the sign-in", failure(e));
    });
  }
  function offerSignIn(title = "Sign in to see the runs",
    text = "Your browser gets them from the dashboard's API, with a token for nothing else.") {
    const button = el("button", { type: "button" }, "Sign in with Microsoft");
    button.addEventListener("click", () => signIn("button"));
    say(title, text, el("p", {}, button));
  }

  const started = performance.now();
  const wait = whyWait();
  let result;
  let how = "sign-in page (redirect)";
  try {
    result = await pca.handleRedirectPromise();
  } catch (e) {
    // Microsoft Entra refused, or you declined what it asked.
    report.exception(e, { step: how });
    offerSignIn("Couldn't sign you in", failure(e));
    return "error";
  }
  if (!result && wait !== "forgotten") [result, how] = await silentToken(pca, scopes);
  if (!result) {
    forgetRuns();
    if (!wait && setWait("left")) {
      signIn("page");
      return "signing in";
    }
    if (wait === "forgotten") {
      offerSignIn("This browser has forgotten you",
        "Your tokens and the runs are gone from it. Microsoft may still have you signed in here.");
    } else {
      offerSignIn();
    }
    return "sign-in needed";
  }
  setWait(null);
  pca.setActiveAccount(result.account);
  note("Signed in as", result.account.username);
  note("Token from", how);
  note("Token expires", result.expiresOn ? result.expiresOn.toLocaleTimeString() : "unknown");
  note("Sign-in took", `${Math.round(performance.now() - started)} ms`);
  api = {
    ask: async (query) => {
      const [fresh] = await silentToken(pca, scopes);
      if (!fresh) throw new Error("Your sign-in has run out. Reload the page.");
      return askApi(config.apiUrl + query, fresh.accessToken);
    },
  };
  const account = result.account.homeAccountId;
  const last = showLastRuns(account);
  showView();
  addEventListener("hashchange", showView);
  const asked = performance.now();
  const board = Promise.all([showBoard(), readPulls()]);
  try {
    const read = { ...runsIn(await askApi(config.apiUrl, result.accessToken)), account, time: Date.now() };
    note("Runs read in", `${Math.round(performance.now() - asked)} ms`);
    showRuns(read);
    keepRuns(read);
    followRuns();
    await board;
    return "dashboard";
  } catch (e) {
    if (last) showAge(last, "couldn't update");
    say("Couldn't read the runs", failure(e));
    report.exception(e, { step: "runs" });
    return "runs failed";
  }
}

// Phones keep the page as you left it, for hours, and an installed app has no reload button. So when you come back more
// than a minute after the page loaded, it loads again: with new runs, a new token if it needs one, and the latest
// version of the page. It stays as it is while it waits for you to press the button, while you read a log, and when it
// can't reach the site, since the browser's error page would take the place of the runs.
const RELOAD_AFTER = 60e3;
function reloadWhenBack() {
  const loaded = Date.now();
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || Date.now() - loaded < RELOAD_AFTER) return;
    if (openedLog || $("message").querySelector("button")) return;
    const site = await fetch("/", { method: "HEAD", cache: "no-store" }).catch(() => null);
    if (site?.ok) location.reload();
  });
}

main()
  .catch((e) => {
    say("Something went wrong", failure(e));
    report.exception(e, { step: "load" });
    return "error";
  })
  .then(async (outcome) => {
    report.pageView({ outcome, display: matchMedia("(display-mode: standalone)").matches ? "app" : "tab" });
    // The page is leaving for Microsoft, so telemetry.js sends what waits by beacon, or with the next load.
    if (outcome === "signing in") return;
    reloadWhenBack();
    note("Telemetry", await report.flush());
  });
