// A browser test of the page's sign-in to Log Analytics, with the real MSAL and no Azure. Chromium runs
// poc/swa/site from a local server that sends the config file's headers, while a fake Microsoft Entra and a fake Log
// Analytics answer for login.microsoftonline.com and api.loganalytics.io. The fakes check what the real services
// would: the app, the redirect URI, PKCE, the nonce, and a token for Log Analytics with the Data.Read scope. The runs
// come from dashboard/sample.json. A request to any other host, a script error or a Content Security Policy
// violation fails the test.
//
// Needs Node and Playwright with Chromium. factory/checks.sh runs it when they're installed:
//
//   node --test poc/swa/test/msal-loganalytics.test.js
"use strict";
const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");

const SITE = path.resolve(__dirname, "../site");
const SAMPLE = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../dashboard/sample.json"), "utf8"));
// What /api/config hands the page. On Azure, the sign-in template sets them; here they're names, not real IDs.
const CONFIG = { tenantId: "test-tenant", clientId: "test-client", workspaceId: "test-workspace" };
const LOGS = "https://api.loganalytics.io";
const SCOPE = `${LOGS}/Data.Read`;
const USER = { oid: "test-user", name: "Test owner", username: "test-owner" };
// MSAL's hidden iframe has the sandbox attributes that make Chromium warn; that's MSAL's choice, not the page's.
const EXPECTED_WARNING = /allow-scripts and allow-same-origin/;

const b64url = (data) => Buffer.from(data).toString("base64url");
// An unsigned token in a real one's shape: MSAL reads the ID token's claims, the nonce among them, without a signature.
const jwt = (claims) => [{ typ: "JWT", alg: "none" }, claims].map((p) => b64url(JSON.stringify(p))).join(".") + ".x";
const claimsOf = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "GET, POST" };
// MSAL adds these to every request; the page should ask for nothing else than SCOPE.
const SIGN_IN_SCOPES = ["openid", "profile", "offline_access"];
const extraScopes = (scope) => scope.split(" ").filter((s) => !SIGN_IN_SCOPES.includes(s));

// Serves the site like Static Web Apps would for these tests: the config file's global headers on every answer, and
// a stand-in for /api/config.
function serveSite(configAnswer) {
  const { globalHeaders } = JSON.parse(fs.readFileSync(path.join(SITE, "staticwebapp.config.json"), "utf8"));
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/api/config") {
      const [status, body] = configAnswer();
      res.writeHead(status, { ...globalHeaders, "Content-Type": "application/json" });
      return res.end(JSON.stringify(body));
    }
    const file = path.join(SITE, pathname === "/" ? "index.html" : pathname);
    if (!file.startsWith(SITE + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      res.writeHead(404, globalHeaders);
      return res.end();
    }
    res.writeHead(200, { ...globalHeaders, "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// Microsoft Entra's side of a single-page app's sign-in: the authorization code flow with PKCE. An interactive
// sign-in starts a session, as Entra's cookie would, and the silent kind (prompt=none) works only once there is one.
class FakeEntra {
  constructor(origin, { session = false, lifetime = 3600 } = {}) {
    Object.assign(this, { origin, session, lifetime, codes: new Map(), refreshTokens: new Set() });
    this.authorizations = [];
    this.grants = [];
    this.accessTokens = new Set();
  }

  async handle(route, url) {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const base = `https://login.microsoftonline.com/${CONFIG.tenantId}`;
    if (url.pathname.endsWith("/v2.0/.well-known/openid-configuration")) {
      return route.fulfill({ headers: cors, json: {
        issuer: `https://login.microsoftonline.com/${CONFIG.tenantId}/v2.0`,
        authorization_endpoint: `${base}/oauth2/v2.0/authorize`,
        token_endpoint: `${base}/oauth2/v2.0/token`,
        end_session_endpoint: `${base}/oauth2/v2.0/logout`,
        jwks_uri: `${base}/discovery/v2.0/keys`,
        response_modes_supported: ["query", "fragment", "form_post"],
      } });
    }
    if (url.pathname === "/common/discovery/instance") {
      return route.fulfill({ headers: cors, json: {
        tenant_discovery_endpoint: `${base}/v2.0/.well-known/openid-configuration`, "api-version": "1.1",
        metadata: [{ preferred_network: "login.microsoftonline.com", preferred_cache: "login.windows.net",
          aliases: ["login.microsoftonline.com", "login.windows.net", "login.microsoft.com", "sts.windows.net"] }],
      } });
    }
    if (url.pathname === `/${CONFIG.tenantId}/oauth2/v2.0/authorize`) return this.authorize(route, url.searchParams);
    if (url.pathname === `/${CONFIG.tenantId}/oauth2/v2.0/token`) return this.token(route, request.postData());
    return route.fulfill({ status: 404, headers: cors, body: `not faked: ${url.pathname}` });
  }

  authorize(route, q) {
    const p = Object.fromEntries(q);
    this.authorizations.push(p);
    const reply = (fields) => {
      const answer = new URLSearchParams({ ...fields, state: p.state }).toString();
      const sep = p.response_mode === "query" ? "?" : "#";
      return route.fulfill({ status: 302, headers: { Location: `${p.redirect_uri}${sep}${answer}` } });
    };
    if (p.client_id !== CONFIG.clientId || p.redirect_uri !== `${this.origin}/redirect.html`) {
      return route.fulfill({ status: 400, body: "AADSTS50011: the redirect URI doesn't match the app's" });
    }
    if (p.response_type !== "code" || p.code_challenge_method !== "S256" || !p.code_challenge) {
      return reply({ error: "invalid_request", error_description: "PKCE with S256 is required" });
    }
    if (p.prompt === "none" && !this.session) {
      return reply({ error: "login_required", error_description: "AADSTS50058: no session" });
    }
    this.session = true;
    const code = crypto.randomUUID();
    this.codes.set(code, { scope: p.scope, nonce: p.nonce, challenge: p.code_challenge, redirect: p.redirect_uri });
    return reply({ code, client_info: b64url(JSON.stringify({ uid: USER.oid, utid: CONFIG.tenantId })) });
  }

  token(route, body) {
    const p = Object.fromEntries(new URLSearchParams(body));
    this.grants.push(p);
    const refuse = (error) => route.fulfill({ status: 400, headers: cors, json: { error, error_description: error } });
    if (p.client_id !== CONFIG.clientId) return refuse("unauthorized_client");
    let nonce;
    if (p.grant_type === "authorization_code") {
      const grant = this.codes.get(p.code);
      this.codes.delete(p.code);
      if (!grant || grant.redirect !== p.redirect_uri) return refuse("invalid_grant");
      const challenge = crypto.createHash("sha256").update(p.code_verifier || "").digest("base64url");
      if (challenge !== grant.challenge) return refuse("invalid_grant: the code verifier doesn't match");
      nonce = grant.nonce;
    } else if (p.grant_type === "refresh_token") {
      if (!this.refreshTokens.delete(p.refresh_token)) return refuse("invalid_grant");
    } else {
      return refuse("unsupported_grant_type");
    }
    if (!p.scope.split(" ").includes(SCOPE)) return refuse("invalid_scope");
    const now = Math.floor(Date.now() / 1000);
    const common = { iss: `https://login.microsoftonline.com/${CONFIG.tenantId}/v2.0`, tid: CONFIG.tenantId,
      oid: USER.oid, iat: now, nbf: now, exp: now + this.lifetime, uti: crypto.randomUUID() };
    const accessToken = jwt({ ...common, aud: LOGS, scp: "Data.Read", appid: CONFIG.clientId });
    const refreshToken = crypto.randomUUID();
    this.accessTokens.add(accessToken);
    this.refreshTokens.add(refreshToken);
    return route.fulfill({ headers: cors, json: {
      token_type: "Bearer", scope: SCOPE, expires_in: this.lifetime, ext_expires_in: this.lifetime,
      access_token: accessToken, refresh_token: refreshToken,
      id_token: jwt({ ...common, aud: CONFIG.clientId, sub: USER.oid, name: USER.name,
        preferred_username: USER.username, ...(nonce && { nonce }) }),
      client_info: b64url(JSON.stringify({ uid: USER.oid, utid: CONFIG.tenantId })),
    } });
  }
}

// The Log Analytics query API: it takes only a token that Entra issued for it with Data.Read, as the real one would.
class FakeLogs {
  constructor(entra, { refuse = false } = {}) {
    Object.assign(this, { entra, refuse, queries: [] });
  }

  async handle(route, url) {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const token = (request.headers()["authorization"] || "").replace(/^Bearer /, "");
    const body = JSON.parse(request.postData() || "{}");
    this.queries.push({ path: url.pathname, token, body });
    const claims = this.entra.accessTokens.has(token) ? claimsOf(token) : {};
    if (claims.aud !== LOGS || claims.scp !== "Data.Read" || claims.exp < Date.now() / 1000) {
      return route.fulfill({ status: 401, headers: cors, json: { error: { code: "InvalidAuthenticationToken" } } });
    }
    if (this.refuse || url.pathname !== `/v1/workspaces/${CONFIG.workspaceId}/query`) {
      return route.fulfill({ status: 403, headers: cors, json: { error: { code: "InsufficientAccessError" } } });
    }
    const rows = body.query.includes("summarize") ? SAMPLE.totals : SAMPLE.runs;
    const names = Object.keys(rows[0]);
    const table = { name: "PrimaryResult", columns: names.map((name) => ({ name, type: "dynamic" })),
      rows: rows.map((row) => names.map((n) => row[n])) };
    return route.fulfill({ headers: cors, json: { tables: [table] } });
  }
}

let browser, server, origin;
let configAnswer = () => [200, CONFIG];

before(async () => {
  browser = await chromium.launch();
  server = await serveSite(() => configAnswer());
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await browser?.close();
  server?.close();
});

// A browser profile of its own, whose requests off this computer go to the fakes or fail. Console errors fail the
// test too, except those that match `expected`.
async function open(t, entra, logs, expected = /^$/) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const problems = [];
  const elsewhere = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.hostname === "login.microsoftonline.com") return entra.handle(route, url);
    if (url.hostname === "api.loganalytics.io") return logs.handle(route, url);
    elsewhere.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  page.on("console", (m) => {
    const text = m.text();
    if (!["error", "warning"].includes(m.type()) || EXPECTED_WARNING.test(text) || expected.test(text)) return;
    problems.push(text);
  });
  page.on("pageerror", (e) => problems.push(e.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(problems, [], "script errors or Content Security Policy violations");
    assert.deepEqual(elsewhere, [], "requests to hosts other than the site, Entra and Log Analytics");
  });
  return page;
}

// Waits for the page to settle: the dashboard, or a message. Returns what it shows, and "How you were signed in".
async function settle(page) {
  await page.waitForFunction(() => !document.getElementById("dashboard").hidden ||
    /Sign in to|isn't set up|Couldn't|went wrong/.test(document.getElementById("message").textContent));
  return page.evaluate(() => ({
    message: document.getElementById("message").hidden ? null : document.getElementById("message").innerText,
    tiles: document.getElementById("dashboard").hidden ? null : Object.fromEntries(["runs24h", "passed24h",
      "cost24h", "cost30d", "tokens24h"].map((id) => [id, document.getElementById(id).textContent])),
    runs: document.querySelectorAll("#runs .run").length,
    facts: Object.fromEntries([...document.querySelectorAll("#signin-facts dt")]
      .map((dt) => [dt.textContent, dt.nextElementSibling.textContent])),
  }));
}

const EXPECTED_TILES = { runs24h: "5", passed24h: "3 passed", cost24h: "$0.30", cost30d: "$0.81", tokens24h: "1.3M" };

function assertReadAsTheUser(entra, logs, token) {
  assert.ok(logs.queries.length >= 2, "the page ran its two queries");
  for (const q of logs.queries) {
    assert.equal(q.path, `/v1/workspaces/${CONFIG.workspaceId}/query`);
    assert.equal(q.token, token, "each query carries the token from the sign-in");
    assert.equal(q.body.timespan, "P30D");
  }
  const claims = claimsOf(token);
  assert.equal(claims.aud, LOGS);
  assert.equal(claims.scp, "Data.Read");
}

test("without sign-in set up, the page says so", async (t) => {
  const error = "Sign-in isn't set up yet: deploy infra/swa-poc-signin.bicep, then infra/swa-poc.bicep again.";
  configAnswer = () => [503, { error }];
  t.after(() => { configAnswer = () => [200, CONFIG]; });
  const entra = new FakeEntra(origin);
  const page = await open(t, entra, new FakeLogs(entra), /status of 503/);
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Sign-in isn't set up yet/);
  assert.equal(entra.authorizations.length, 0, "no sign-in without the app's settings");
});

test("with no Entra session, the page tries silently, then signs in through Entra and reads the runs", async (t) => {
  const entra = new FakeEntra(origin);
  const logs = new FakeLogs(entra);
  const page = await open(t, entra, logs);
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.match(shown.message, /Sign in to see the runs/);
  assert.match(shown.facts["Not by a hidden iframe (ssoSilent)"], /login_required/);
  const [silent] = entra.authorizations;
  assert.equal(silent.prompt, "none", "the first try is silent");
  assert.deepEqual(extraScopes(silent.scope), [SCOPE], "it asks for Log Analytics with Data.Read only");
  assert.equal(entra.grants.length, 0);

  // Entra sends the sign-in to redirect.html, whose bridge hands it back to the page.
  await Promise.all([page.waitForURL((url) => url.pathname === "/redirect.html"),
    page.getByRole("button", { name: "Sign in with Microsoft" }).click()]);
  await page.waitForURL(`${origin}/`);
  shown = await settle(page);
  assert.equal(shown.message, null, shown.message);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.runs, SAMPLE.runs.length);
  assert.equal(shown.facts["Token from"], "sign-in page (redirect)");
  assert.equal(shown.facts["Signed in as"], USER.username);
  const interactive = entra.authorizations.at(-1);
  assert.equal(interactive.prompt, undefined, "the sign-in page can ask for credentials");
  assert.deepEqual(extraScopes(interactive.scope), [SCOPE]);
  assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code"]);
  assertReadAsTheUser(entra, logs, [...entra.accessTokens][0]);

  // A reload signs in from the browser's cache: no trip to Entra.
  logs.queries = [];
  await page.reload();
  shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts["Token from"], "access token cached in this browser");
  assert.equal(entra.grants.length, 1);
  assertReadAsTheUser(entra, logs, [...entra.accessTokens][0]);
});

test("with an Entra session, a hidden iframe signs in, and a token near its end is renewed with the refresh token",
  async (t) => {
    // MSAL renews tokens with less than five minutes left, so a two-minute one is due as soon as it arrives.
    const entra = new FakeEntra(origin, { session: true, lifetime: 120 });
    const logs = new FakeLogs(entra);
    const page = await open(t, entra, logs);
    await page.goto(origin + "/");
    let shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "hidden iframe, with your Entra session (ssoSilent)");
    assert.equal(entra.authorizations[0].prompt, "none");

    logs.queries = [];
    await page.reload();
    shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "refresh token cached in this browser");
    assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code", "refresh_token"]);
    assertReadAsTheUser(entra, logs, [...entra.accessTokens][1]);
  });

test("when Log Analytics refuses the token, the page says what's missing", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeLogs(entra, { refuse: true }), /status of 403/);
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Couldn't read the runs/);
  assert.match(shown.message, /403/);
  assert.match(shown.message, /read access to the factory-logs workspace/);
});
