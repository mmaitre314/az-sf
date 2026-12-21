// The factory's dashboard as a static page. It signs you in with Microsoft Entra through MSAL, then gets the runs from
// the runs API, a Logic App that reads Log Analytics as its own identity. Your token is for the factory's API, whose
// Logic Apps take it, and nothing else, and nothing on the site holds an identity or a secret. /api/config says which
// Entra app and tenant to sign in with, which scope to ask for (the API's .default), and where the runs API is;
// infra/swa-poc.bicep sets them.
"use strict";

// What a refusal from the runs API means. Its queries are in infra/swa-poc.bicep.
const RUNS_API_REFUSALS = {
  403: "It takes only tokens of the account that deployed infra/swa-poc-signin.bicep.",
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

// What the sign-in tried and how it ended, under "How you were signed in".
const facts = [];
function note(label, value) {
  facts.push(el("dt", {}, label), el("dd", {}, value));
  $("signin-facts").replaceChildren(...facts);
}

function failure(e) {
  return (e && (e.errorCode || e.message || e.name)) || String(e);
}

async function loadConfig() {
  const response = await fetch("/api/config", { cache: "no-store" });
  if (response.status === 503) {
    say("Sign-in isn't set up yet",
      "Deploy infra/swa-poc-signin.bicep to register this page with Microsoft Entra, then infra/swa-poc.bicep again.");
    return null;
  }
  if (!response.ok) throw new Error(`/api/config answered ${response.status}`);
  return response.json();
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
      note("Not by a hidden iframe (ssoSilent)", failure(e));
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
      note(`Not by ${how}`, failure(e));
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
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    throw new Error(`The runs API answered ${response.status}. ${RUNS_API_REFUSALS[response.status] || ""}`.trim());
  }
  const answer = await response.json();
  return [rows(answer.totals), rows(answer.runs)];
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

function duration(seconds) {
  seconds = seconds || 0;
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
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
  return el("li", { class: "run" },
    el("div", { class: "title" }, url ? el("a", { href: url }, title) : title),
    el("div", { class: "meta" },
      el("span", { class: `status ${state}` }, el("span", { class: "icon", "aria-hidden": "true" }, icon), words),
      el("span", {}, facts.join(DOT))),
    el("div", { class: "checks" }, `${run.Source ?? ""}${DOT}${run.Checks ?? ""}`));
}

async function showRuns(url, token) {
  const started = performance.now();
  const [totals, runs] = await readRuns(url, token);
  note("Runs read in", `${Math.round(performance.now() - started)} ms`);
  const t = totals[0] || {};
  $("runs24h").textContent = compact(t.Runs24h);
  $("passed24h").textContent = `${compact(t.Passed24h)} passed`;
  $("cost24h").textContent = money(t.Cost24h);
  $("cost30d").textContent = money(t.Cost30d);
  $("tokens24h").textContent = compact(t.Tokens24h);
  const now = new Date();
  $("runs").replaceChildren(...(runs.length ? runs.map((run) => runItem(run, now))
    : [el("li", { class: "label" }, "No runs in the last 30 days.")]));
  $("message").hidden = true;
  $("dashboard").hidden = false;
}

async function main() {
  // A call that the Content Security Policy blocks fails without saying why, so the page says it.
  document.addEventListener("securitypolicyviolation", (e) =>
    note("Blocked by the Content Security Policy", `${e.blockedURI} (${e.effectiveDirective})`));
  const config = await loadConfig();
  if (!config) return;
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
  });
  await pca.initialize();
  const forget = $("forget");
  forget.hidden = false;
  forget.addEventListener("click", async () => {
    await pca.clearCache();
    location.reload();
  });

  const started = performance.now();
  let result = await pca.handleRedirectPromise();
  let how = "sign-in page (redirect)";
  if (!result) [result, how] = await silentToken(pca, scopes);
  if (!result) {
    const account = pca.getActiveAccount() || pca.getAllAccounts()[0];
    const button = el("button", { type: "button" }, "Sign in with Microsoft");
    button.addEventListener("click", () => pca.acquireTokenRedirect({ scopes, account }));
    say("Sign in to see the runs", "Your browser gets them from the factory's runs API, with a token for nothing else.",
      el("p", {}, button));
    return;
  }
  pca.setActiveAccount(result.account);
  note("Signed in as", result.account.username);
  note("Token from", how);
  note("Token expires", result.expiresOn ? result.expiresOn.toLocaleTimeString() : "unknown");
  note("Sign-in took", `${Math.round(performance.now() - started)} ms`);
  try {
    await showRuns(config.runsUrl, result.accessToken);
  } catch (e) {
    say("Couldn't read the runs", failure(e));
  }
}

main().catch((e) => say("Something went wrong", failure(e)));
