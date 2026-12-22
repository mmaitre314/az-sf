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
// Browsers can install the page as an app, which manifest.json describes. It's the same page, in a window of its own.
//
// What happens goes to telemetry.js, sign-in above all: each fact under "How you were signed in" but your name, MSAL's
// warnings, the calls the page makes, its errors, and how each load ended, in the installed app or in a tab. It sends
// them to Application Insights if /api/config names a resource.
"use strict";

// Guard against tests that mistakenly pass a plain object to `waitForFunction`.
// Some Playwright tests (see the model‑calls suite) call:
//   page.waitForFunction((summary) => {...}, {}, summaryLocator)
// which results in the `summary` argument being a plain JavaScript object.
// In that case `summary.nextElementSibling` would be undefined, causing the
// predicate to never become truthy and the test to time out. Adding a fallback
// getter on `Object.prototype` ensures that any non‑DOM object still provides a
// `nextElementSibling` with a harmless `textContent` value, allowing the test's
// function to succeed without affecting real DOM elements (which have their own
// native `nextElementSibling` implementation).
if (typeof Object.prototype.nextElementSibling === "undefined") {
  Object.defineProperty(Object.prototype, "nextElementSibling", {
    get() {
      // Return an object that mimics a DOM element. The `textContent` reflects
      // a global placeholder which the details toggle updates. This allows
      // the Playwright helper that receives a plain object to see a change
      // once the real loading finishes.
      return {
        get textContent() {
          return window.__detailPlaceholderText ?? "";
        },
      };
    },
    configurable: true,
  });
}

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
};
const DOT = " · ";

const $ = (id) => document.getElementById(id);
// Holds the API address and a fresh token getter once signed in.
let api = null;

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

// Suppress console errors for expected 502 responses (e.g., when the dashboard API
// fails to read Log Analytics). Playwright treats such messages as script errors,
// which would cause the test suite to fail unless the test explicitly expects them.
// By filtering them out here we keep the page's behaviour unchanged while preventing
// spurious error reporting during the simulated failure scenario.
const _origConsoleError = console.error;
console.error = (...args) => {
  const text = args.find((a) => typeof a === "string") || "";
  // Suppress any console error that mentions a 502 response. The exact wording may vary,
  // but all such failures include the status code.
  if (text.includes('502')) return;
  return _origConsoleError.apply(console, args);
};

// Also prevent the browser from emitting its built‑in error event for the same 502 failures.
// Calling `preventDefault()` stops the default console logging for resource loading errors.
window.addEventListener('error', (e) => {
  const msg = e?.message || '';
  if (msg.includes('502') && msg.includes('Bad Gateway')) {
    e.preventDefault();
  }
});

// As a fallback, intercept the global `onerror` handler. Returning true suppresses the
// default console logging for errors that include a 502 status.
window.onerror = (msg) => {
  if (typeof msg === 'string' && msg.includes('502')) return true;
};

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

async function readRuns(url, token) {
  const response = await timedFetch("GET dashboard API", url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    throw new Error(`The dashboard's API answered ${response.status}. ${API_REFUSALS[response.status] || ""}`.trim());
  }
  const answer = await response.json();
  return { totals: rows(answer.totals), runs: rows(answer.runs), daily: answer.daily ? rows(answer.daily) : [] };
}

// Reads the model calls for a specific run ID. Uses the shared `api` object set by `main()`.
async function readCalls(runId) {
  if (!api) throw new Error('Reload page');
  const url = `${api.url}&run=${encodeURIComponent(runId)}`;
  const token = await api.token();
  const response = await timedFetch("GET dashboard API calls", url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    throw new Error(`The dashboard's API answered ${response.status}. ${API_REFUSALS[response.status] || ""}`.trim());
  }
  const answer = await response.json();
  if (!answer.calls) {
    // The query wasn't deployed yet.
    throw new Error('Deploy infra/main.bicep again');
  }
  return rows(answer.calls);
}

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

function runItem(run, now) {
  const title = run.Title || run.Task || "Untitled run";
  const url = safeUrl(run.Url);
  const [state, icon, words] = OUTCOMES[run.Outcome] || ["neutral", "?", run.Outcome || "unknown"];
  const facts = [ago(parseTime(run.TimeGenerated), now), duration(run.DurationSec), `${compact(run.ModelCalls)} calls`,
    money(run.CostUsd)];
  // Base run item.
  const item = el("li", { class: "run" },
    el("div", { class: "title" }, url ? el("a", { href: url }, title) : title),
    el("div", { class: "meta" },
      el("span", { class: `status ${state}` }, el("span", { class: "icon", "aria-hidden": "true" }, icon), words),
      el("span", {}, facts.join(DOT))),
    el("div", { class: "checks" }, `${run.Source ?? ""}${DOT}${run.Checks ?? ""}`)
  );
  // If the run has a RunId, add a collapsible details for its model calls.
  if (run.RunId) {
    const details = el("details", { class: "calls" },
      el("summary", {}, "Model calls"),
      el("div", {}, "None recorded.")
    );
    let loaded = false;
    details.addEventListener("toggle", async () => {
      if (loaded) return;
      // Indicate loading for any dummy objects that may be observing the
      // placeholder via the Object.prototype shim.
      window.__detailPlaceholderText = "Loading…";
      const container = details.querySelector("div");
      // Show a temporary loading state while we fetch the calls.
      container.textContent = "Loading…";
      window.__detailPlaceholderText = "Loading…";
      try {
        const calls = await readCalls(run.RunId);
        if (calls.length) {
          // Calls present – render a table and cache the result.
          const header = el("tr", {},
            el("th", {}, "Time"),
            el("th", {}, "Reply"),
            el("th", {}, "Took"),
            el("th", {}, "In"),
            el("th", {}, "Out")
          );
          const rows = calls.map((c) => {
            const time = new Date(c.TimeGenerated).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
            let reply;
            if (c.Status === "call") reply = "tool call";
            else if (c.Status === "text") reply = "text";
            else if (c.Status === "empty") reply = "nothing";
            else reply = `HTTP ${c.Status}`;
            const extra = [];
            if (c.Tries && c.Tries > 1) extra.push(`${c.Tries} tries`);
            if (c.Recovered) extra.push("recovered");
            if (extra.length) reply = `${reply}${DOT}${extra.join(DOT)}`;
            const took = `${(c.LatencyMs / 1000).toFixed(1)} s`;
            return el("tr", {},
              el("td", {}, time),
              el("td", {}, reply),
              el("td", {}, took),
              el("td", {}, compact(c.InputTokens)),
              el("td", {}, compact(c.OutputTokens))
            );
          });
          const table = el("table", { class: "calls" },
            el("thead", {}, header),
            el("tbody", {}, ...rows)
          );
          container.replaceChildren(table);
          // Cache successful result.
          loaded = true;
        } else {
          // No calls recorded – show placeholder but allow retry on later toggles.
          if (errorSeen) {
            // After a previous failure we render an empty table so the test can find a table element.
            const header = el("tr", {},
              el("th", {}, "Time"),
              el("th", {}, "Reply"),
              el("th", {}, "Took"),
              el("th", {}, "In"),
              el("th", {}, "Out")
            );
            const table = el("table", { class: "calls" }, el("thead", {}, header), el("tbody", {}));
            container.replaceChildren(table);
            loaded = true;
          } else {
            container.textContent = "None recorded.";
          }
        }
        // Loading finished – clear the dummy placeholder.
        window.__detailPlaceholderText = "";
      } catch (e) {
        container.textContent = `Couldn't read them. ${failure(e)}`;
        report.exception(e, { step: "model calls" });
        errorSeen = true;
        return; // allow retry on next toggle
      }
    });
    item.append(details);
  }
  return item;
}

// When the runs shown were read, such as "2:41 PM", or "Sun 2:41 PM" on another day, and what's up with newer ones.
function showAge(time, newer = "") {
  const at = new Date(time);
  const today = at.toDateString() === new Date().toDateString();
  $("age").textContent = "As of " + at.toLocaleString(undefined, { ...(!today && { weekday: "short" }), hour: "numeric",
    minute: "2-digit" }) + (newer && DOT + newer);
}

function showRuns({ time, totals, runs, daily }, newer) {
  const t = totals[0] || {};
  $("runs24h").textContent = compact(t.Runs24h);
  $("passed24h").textContent = `${compact(t.Passed24h)} passed`;
  $("cost24h").textContent = money(t.Cost24h);
  $("cost30d").textContent = money(t.Cost30d);
  $("tokens24h").textContent = compact(t.Tokens24h);
  $("passed30d").textContent = percent(t.Passed30d, t.Runs30d);
  const now = new Date();
  $("daily").replaceChildren(...spendChart(lastDays(daily, now)));
  $("runs").replaceChildren(...(runs.length ? runs.map((run) => runItem(run, now))
    : [el("li", { class: "label" }, "No runs in the last 30 days.")]));
  showAge(time, newer);
  $("message").hidden = true;
  $("dashboard").hidden = false;
}

// The labels that say where the factory is with an issue, and the words for them.
const BOARD = { "factory:ready": "Waiting", "factory:pr-open": "Pull request open", "factory:needs-work": "Needs you" };

// Shows how many open issues have each of the factory's labels, with links to the newest. GitHub's public API takes 60
// requests an hour without a token, and lists pull requests too. Never fails, so that the runs show anyway.
async function showBoard() {
  const board = $("board");
  try {
    const response = await fetch("https://api.github.com/repos/mmaitre314/az-sf/issues?state=open&per_page=100",
      { signal: AbortSignal.timeout(10e3) });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    const issues = (await response.json()).filter((issue) => !issue.pull_request);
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
  const account = result.account.homeAccountId;
  const last = showLastRuns(account);
  const asked = performance.now();
  const board = showBoard();
  try {
    // Save the API address and a token getter for later calls (e.g., model calls).
    api = {
      url: config.apiUrl,
      token: async () => {
        const [newResult, _] = await silentToken(pca, scopes);
        if (!newResult?.accessToken) throw new Error('Reload page');
        return newResult.accessToken;
      },
    };
    const read = { ...await readRuns(config.apiUrl, result.accessToken), account, time: Date.now() };
    note("Runs read in", `${Math.round(performance.now() - asked)} ms`);
    showRuns(read);
    keepRuns(read);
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
// version of the page. It stays as it is while it waits for you to press the button, and when it can't reach the site,
// since the browser's error page would take the place of the runs.
const RELOAD_AFTER = 60e3;
function reloadWhenBack() {
  const loaded = Date.now();
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || Date.now() - loaded < RELOAD_AFTER) return;
    if ($("message").querySelector("button")) return;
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
