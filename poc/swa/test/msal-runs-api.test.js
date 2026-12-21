// A browser test of the page's sign-in and its call to the runs API, with the real MSAL and no Azure. Chromium runs
// poc/swa/site from a local server that sends the config file's headers, while a fake Microsoft Entra and a fake runs
// API answer for login.microsoftonline.com and for the Logic Apps host that the Content Security Policy allows. The
// fakes check what the real services would: Entra the app, the redirect URI, PKCE, the nonce and the scope; the runs
// API the method and the token's claims, as its policy in infra/swa-poc.bicep does. Its answers carry the CORS headers
// that Logic Apps sent from Azure. The runs come from dashboard/sample.json. A request to any other host, a script
// error or a Content Security Policy violation fails the test.
//
// Needs Node and Playwright with Chromium. factory/checks.sh runs it when they're installed:
//
//   node --test poc/swa/test/msal-runs-api.test.js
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
const { globalHeaders } = JSON.parse(fs.readFileSync(path.join(SITE, "staticwebapp.config.json"), "utf8"));
const CSP = Object.fromEntries(globalHeaders["Content-Security-Policy"].split(";").map((d) => d.trim().split(/\s+/))
  .filter(([name]) => name).map(([name, ...values]) => [name, values]));
// The runs API's host, as deployed: the only Logic App the policy lets the page call.
const RUNS_HOST = new URL(CSP["connect-src"].find((source) => source.endsWith(".logic.azure.com"))).hostname;
const RUNS_URL = `https://${RUNS_HOST}/workflows/test-workflow/triggers/manual/paths/invoke?api-version=2016-10-01`;
// The factory API's app registration. On Azure, the sign-in template creates it; here they're names, not real IDs.
// The page asks for its .default scope, which gets what was granted on it: its one permission.
const API = { clientId: "test-api", scope: "api://test-tenant/test-api/.default",
  granted: "api://test-tenant/test-api/access_as_user" };
// What /api/config hands the page.
const CONFIG = { tenantId: "test-tenant", clientId: "test-client", apiScope: API.scope, runsUrl: RUNS_URL };
const USER = { oid: "test-user", name: "Test owner", username: "test-owner" };
// MSAL's hidden iframe has the sandbox attributes that make Chromium warn; that's MSAL's choice, not the page's.
const EXPECTED_WARNING = /allow-scripts and allow-same-origin/;

const b64url = (data) => Buffer.from(data).toString("base64url");
// An unsigned token in a real one's shape: MSAL reads the ID token's claims, the nonce among them, without a signature.
const jwt = (claims) => [{ typ: "JWT", alg: "none" }, claims].map((p) => b64url(JSON.stringify(p))).join(".") + ".x";
const claimsOf = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "GET, POST" };
// MSAL adds these to every request; the page should ask for nothing else than the runs API's scope.
const SIGN_IN_SCOPES = ["openid", "profile", "offline_access"];
const extraScopes = (scope) => scope.split(" ").filter((s) => !SIGN_IN_SCOPES.includes(s));

// Serves the site like Static Web Apps would for these tests: the config file's global headers on every answer, and
// a stand-in for /api/config.
function serveSite(configAnswer) {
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
// `listsDefault` says whether a token's answer lists .default along with the permission granted.
class FakeEntra {
  constructor(origin, { session = false, lifetime = 3600, listsDefault = true } = {}) {
    Object.assign(this, { origin, session, lifetime, listsDefault, codes: new Map(), refreshTokens: new Set() });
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
    if (!p.scope.split(" ").includes(API.scope)) return refuse("invalid_scope");
    const now = Math.floor(Date.now() / 1000);
    const common = { iss: `https://login.microsoftonline.com/${CONFIG.tenantId}/v2.0`, tid: CONFIG.tenantId,
      oid: USER.oid, iat: now, nbf: now, exp: now + this.lifetime, uti: crypto.randomUUID(), ver: "2.0" };
    // A version 2 token for the factory's API, as its app registration asks for: aud is its client ID, azp the page's,
    // and scp the permission granted, which .default stands for.
    const accessToken = jwt({ ...common, aud: API.clientId, azp: CONFIG.clientId, scp: API.granted.split("/").at(-1) });
    const refreshToken = crypto.randomUUID();
    this.accessTokens.add(accessToken);
    this.refreshTokens.add(refreshToken);
    return route.fulfill({ headers: cors, json: {
      // MSAL keeps the access token under these scopes, and finds it again for a request whose scopes are all here.
      token_type: "Bearer", scope: this.listsDefault ? `${API.granted} ${API.scope}` : API.granted,
      expires_in: this.lifetime, ext_expires_in: this.lifetime,
      access_token: accessToken, refresh_token: refreshToken,
      id_token: jwt({ ...common, aud: CONFIG.clientId, sub: USER.oid, name: USER.name,
        preferred_username: USER.username, ...(nonce && { nonce }) }),
      client_info: b64url(JSON.stringify({ uid: USER.oid, utid: CONFIG.tenantId })),
    } });
  }
}

// One query's answer from Log Analytics: a table of columns and rows.
function table(rows) {
  const names = Object.keys(rows[0]);
  return { tables: [{ name: "PrimaryResult", columns: names.map((name) => ({ name, type: "dynamic" })),
    rows: rows.map((row) => names.map((n) => row[n])) }] };
}

// The runs API as Logic Apps runs it. It answers any origin's preflight, and allows any origin on every answer. It
// takes GET only, and runs the workflow only for a token Entra issued whose claims all match the policy. `user` is
// the object ID the policy names; `broken` makes the workflow fail to read Log Analytics.
class FakeRunsApi {
  constructor(entra, { user = USER.oid, broken = false } = {}) {
    Object.assign(this, { entra, user, broken, calls: [] });
  }

  async handle(route, url) {
    const request = route.request();
    const anyOrigin = { "Access-Control-Allow-Origin": "*" };
    if (request.method() === "OPTIONS") {
      return route.fulfill({ headers: { ...anyOrigin, "Access-Control-Max-Age": "3600",
        "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,PATCH,OPTIONS,HEAD",
        "Access-Control-Allow-Headers": request.headers()["access-control-request-headers"] || "" } });
    }
    const token = (request.headers()["authorization"] || "").replace(/^Bearer /, "");
    this.calls.push({ method: request.method(), url: url.href, token });
    const refuse = (status, code) => route.fulfill({ status, headers: anyOrigin, json: { error: { code } } });
    if (url.href !== RUNS_URL) return refuse(404, "WorkflowNotFound");
    if (request.method() !== "GET") return refuse(400, "TriggerRequestMethodNotValid");
    if (!token) return refuse(401, "DirectApiAuthorizationRequired");
    const claims = this.entra.accessTokens.has(token) ? claimsOf(token) : {};
    const policy = { iss: `https://login.microsoftonline.com/${CONFIG.tenantId}/v2.0`, aud: API.clientId,
      azp: CONFIG.clientId, oid: this.user };
    if (Object.entries(policy).some(([name, value]) => claims[name] !== value) || claims.exp < Date.now() / 1000) {
      return refuse(403, "MisMatchingOAuthClaims");
    }
    if (this.broken) {
      return route.fulfill({ status: 502, headers: anyOrigin,
        json: { error: "The runs API couldn't read Log Analytics." } });
    }
    return route.fulfill({ headers: { ...anyOrigin, "Cache-Control": "no-store" },
      json: { totals: table(SAMPLE.totals), runs: table(SAMPLE.runs) } });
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
async function open(t, entra, runs, expected = /^$/) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const problems = [];
  const elsewhere = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.hostname === "login.microsoftonline.com") return entra.handle(route, url);
    if (url.hostname === RUNS_HOST) return runs.handle(route, url);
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
    assert.deepEqual(elsewhere, [], "requests to hosts other than the site, Entra and the runs API");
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

// One call to the runs API for each load of the page, with the sign-in's token, which is for the factory's API.
function assertCalledAsTheUser(runs, token) {
  assert.deepEqual(runs.calls, [{ method: "GET", url: RUNS_URL, token }]);
  const claims = claimsOf(token);
  assert.equal(claims.aud, API.clientId);
  assert.equal(claims.azp, CONFIG.clientId);
}

test("the Content Security Policy lets the page connect to the site, Entra and the runs API only", () => {
  assert.deepEqual(CSP["connect-src"], ["'self'", "https://login.microsoftonline.com", `https://${RUNS_HOST}`]);
});

test("/api/config hands the page the fields it reads, and nothing until all are set", async () => {
  const config = require("../api/config/index.js");
  const settings = { POC_TENANT_ID: CONFIG.tenantId, POC_CLIENT_ID: CONFIG.clientId, POC_API_SCOPE: CONFIG.apiScope,
    POC_RUNS_URL: CONFIG.runsUrl };
  const saved = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  const answer = async (env) => {
    for (const name of Object.keys(settings)) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
    const context = {};
    await config(context);
    return context.res;
  };
  try {
    assert.deepEqual((await answer(settings)).body, CONFIG);
    for (const name of Object.keys(settings)) {
      const res = await answer({ ...settings, [name]: undefined });
      assert.equal(res.status, 503, `without ${name}`);
      assert.deepEqual(Object.keys(res.body), ["error"]);
    }
  } finally {
    await answer(saved);
  }
});

test("without sign-in set up, the page says so", async (t) => {
  const error = "Sign-in isn't set up yet: deploy infra/swa-poc-signin.bicep, then infra/swa-poc.bicep again.";
  configAnswer = () => [503, { error }];
  t.after(() => { configAnswer = () => [200, CONFIG]; });
  const entra = new FakeEntra(origin);
  const page = await open(t, entra, new FakeRunsApi(entra), /status of 503/);
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Sign-in isn't set up yet/);
  assert.equal(entra.authorizations.length, 0, "no sign-in without the app's settings");
});

test("with no Entra session, the page tries silently, then signs in through Entra and reads the runs", async (t) => {
  const entra = new FakeEntra(origin);
  const runs = new FakeRunsApi(entra);
  const page = await open(t, entra, runs);
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.match(shown.message, /Sign in to see the runs/);
  assert.match(shown.facts["Not by a hidden iframe (ssoSilent)"], /login_required/);
  const [silent] = entra.authorizations;
  assert.equal(silent.prompt, "none", "the first try is silent");
  assert.deepEqual(extraScopes(silent.scope), [API.scope], "it asks for the factory API's .default scope only");
  assert.equal(entra.grants.length, 0);
  assert.equal(runs.calls.length, 0);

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
  assert.deepEqual(extraScopes(interactive.scope), [API.scope]);
  assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code"]);
  assertCalledAsTheUser(runs, [...entra.accessTokens][0]);

  // A reload signs in from the browser's cache: no trip to Entra.
  runs.calls = [];
  await page.reload();
  shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts["Token from"], "access token cached in this browser");
  assert.equal(entra.grants.length, 1);
  assertCalledAsTheUser(runs, [...entra.accessTokens][0]);
});

test("with an Entra session, a hidden iframe signs in, and a token near its end is renewed with the refresh token",
  async (t) => {
    // MSAL renews tokens with less than five minutes left, so a two-minute one is due as soon as it arrives.
    const entra = new FakeEntra(origin, { session: true, lifetime: 120 });
    const runs = new FakeRunsApi(entra);
    const page = await open(t, entra, runs);
    await page.goto(origin + "/");
    let shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "hidden iframe, with your Entra session (ssoSilent)");
    assert.equal(entra.authorizations[0].prompt, "none");

    runs.calls = [];
    await page.reload();
    shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "refresh token cached in this browser");
    assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code", "refresh_token"]);
    assertCalledAsTheUser(runs, [...entra.accessTokens][1]);
  });

// MSAL finds a cached token again only if Entra's answer listed .default, which the page asks for. If it doesn't, each
// load costs one more trip to Entra, but still works.
test("when Entra's answers don't list .default, each load renews the token with the refresh token", async (t) => {
  const entra = new FakeEntra(origin, { session: true, listsDefault: false });
  const runs = new FakeRunsApi(entra);
  const page = await open(t, entra, runs);
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts["Token from"], "hidden iframe, with your Entra session (ssoSilent)");

  runs.calls = [];
  await page.reload();
  shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.ok(shown.facts["Not by access token cached in this browser"], "the cached token isn't found");
  assert.equal(shown.facts["Token from"], "refresh token cached in this browser");
  assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code", "refresh_token"]);
  assertCalledAsTheUser(runs, [...entra.accessTokens][1]);
});

test("when the runs API takes someone else's tokens only, the page says whose it takes", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeRunsApi(entra, { user: "someone-else" }), /status of 403/);
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Couldn't read the runs/);
  assert.match(shown.message, /The runs API answered 403/);
  assert.match(shown.message, /account that deployed infra\/swa-poc-signin\.bicep/);
});

test("when the runs API can't read Log Analytics, the page says so", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeRunsApi(entra, { broken: true }), /status of 502/);
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /The runs API answered 502/);
  assert.match(shown.message, /couldn't read Log Analytics/);
});
