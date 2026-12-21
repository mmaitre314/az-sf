// The page's telemetry, so that what goes wrong when you use it can be looked into, sign-in above all: page views, the
// sign-in's steps, calls to /api/config and the runs API, script errors and Content Security Policy violations. They go
// to Application Insights as the envelopes Microsoft's browser SDK sends, without its weight or its cookies.
//
// It sends nothing unless /api/config names an Application Insights resource, which takes an exception to the
// repository's rule of no keys: infra/dashboard.bicep says why. No token is needed: the page sends the resource's
// instrumentation key, so that a browser that can't sign in can still say why. docs/06-static-web-apps-poc.md says how
// to read what arrives.
//
// What it never sends: tokens, authorization codes, the query or fragment of any URL, which can carry them, your name
// or email address, or the runs. It removes whatever looks like a token or an email address from every text it sends.
//
// Events wait in localStorage until the page knows where to send them, so that those of a load that couldn't reach
// /api/config go with the next load. They leave in batches, and with sendBeacon when the page goes away. A load sends
// 100 at most, so that a page stuck in a loop can't flood Application Insights.
"use strict";
const telemetry = (() => {
  const QUEUE = "factory.telemetry.queue";
  const MAX_QUEUE = 200; // events kept for later; past it, the oldest go
  const MAX_PER_LOAD = 100; // so that a loop can't flood the workspace
  const MAX_BATCH = 50;
  const MAX_BYTES = 60000; // a beacon, and a fetch that outlives the page, carry 64 KB at most
  const MAX_AGE = 47 * 3600e3; // Application Insights refuses events older than 48 hours
  const MAX_TEXT = 8192;
  const DELAY = 2000; // how long to wait for more events before sending, in ms

  const randomHex = (bytes) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

  // A random ID that lasts as long as the storage: the tab's session, or this browser's user. Browsers that block
  // storage throw as soon as the page touches it.
  function storedId(storage, key) {
    try {
      let id = storage().getItem(key);
      if (!id) storage().setItem(key, (id = randomHex(8)));
      return id;
    } catch {
      return randomHex(8);
    }
  }

  const tags = {
    "ai.session.id": storedId(() => sessionStorage, "factory.telemetry.session"),
    "ai.user.id": storedId(() => localStorage, "factory.telemetry.user"),
    "ai.operation.id": randomHex(16), // this load of the page: its events have it in common
    "ai.operation.name": location.pathname.slice(0, 1024),
    "ai.cloud.role": "factory page",
    "ai.device.type": "Browser",
    "ai.internal.sdkVersion": "factory-page:1",
  };

  // What looks like a token or an email address, the query and fragment of URLs, and the fields of a sign-in response.
  const SECRETS = [
    [/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, "<token>"],
    [/[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}\b/gi, "<email>"], // but not a package's name@version
    [/(https?:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/g, "$1"],
    [/\b(code|state|nonce|session_state|client_info|id_token|access_token|refresh_token)=[^&\s"'<>]+/g, "$1=<removed>"],
  ];
  function scrub(value, max = MAX_TEXT) {
    let text = String(value ?? "");
    for (const [pattern, replacement] of SECRETS) text = text.replace(pattern, replacement);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  // A URL without its query or fragment.
  function bareUrl(url) {
    try {
      const u = new URL(url, location.href);
      return u.origin + u.pathname;
    } catch {
      return "";
    }
  }

  // Application Insights' durations: hh:mm:ss.fff, with days in front past 24 hours.
  function timespan(ms) {
    ms = Math.max(0, Math.round(ms || 0));
    const pad = (n, width = 2) => String(n).padStart(width, "0");
    const days = Math.floor(ms / 86400e3);
    const [h, m, s] = [3600e3, 60e3, 1e3].map((unit, i) => pad(Math.floor(ms / unit) % (i ? 60 : 24)));
    return `${days ? `${days}.` : ""}${h}:${m}:${s}.${pad(ms % 1000, 3)}`;
  }

  // Custom properties are strings, scrubbed; measurements are numbers.
  const properties = (object) => Object.fromEntries(Object.entries(object || {})
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .slice(0, 32).map(([name, value]) => [name, scrub(value)]));
  const measurements = (object) => Object.fromEntries(Object.entries(object || {})
    .filter(([, value]) => Number.isFinite(value)).slice(0, 32));

  function load() {
    try {
      const queue = JSON.parse(localStorage.getItem(QUEUE));
      return Array.isArray(queue) ? queue.filter((envelope) => envelope instanceof Object) : [];
    } catch {
      return [];
    }
  }
  function save(queue) {
    try {
      localStorage.setItem(QUEUE, JSON.stringify(queue.slice(-MAX_QUEUE)));
    } catch {
      // Storage is full or blocked: the events are lost, and the page carries on.
    }
  }
  const fresh = (envelope) => Date.now() - Date.parse(envelope.time) < MAX_AGE;

  let tracked = 0;
  let over = 0; // events past the limit, not sent
  let off = false; // /api/config named no Application Insights resource
  function track(kind, baseType, baseData) {
    if (off) return;
    if (tracked >= MAX_PER_LOAD) {
      over++;
      return;
    }
    tracked++;
    const queue = load();
    queue.push({ ver: 1, name: `Microsoft.ApplicationInsights.${kind}`, time: new Date().toISOString(), sampleRate: 100,
      tags, data: { baseType, baseData: { ver: 2, ...baseData } } });
    save(queue);
    schedule();
  }

  // Where to send: the ingestion endpoint and the instrumentation key, from the connection string /api/config hands the
  // page. The key goes into each envelope as it leaves, never into storage.
  let target = null;
  let ingestionOrigin = "";
  let timer = null;
  let sending = null;
  let delivered = 0; // events Application Insights took in this load
  let status = "kept for later: nowhere to send them yet";
  const body = (batch) => JSON.stringify(batch.map((envelope) => ({ ...envelope, iKey: target.iKey })));

  function configure(connectionString) {
    const fields = Object.fromEntries(String(connectionString || "").split(";")
      .map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));
    target = null;
    off = !fields.InstrumentationKey || !/^https:\/\//.test(fields.IngestionEndpoint || "");
    if (off) {
      save([]);
      status = "off: /api/config named no Application Insights resource";
      return;
    }
    const url = new URL("v2/track", fields.IngestionEndpoint);
    target = { url: url.href, iKey: fields.InstrumentationKey };
    ingestionOrigin = url.origin;
    schedule();
  }

  function schedule() {
    if (target && !timer) timer = setTimeout(() => { timer = null; flush(); }, DELAY);
  }

  // The next request: as many of the first events as fit, its body, and whether it fits in 64 KB.
  function nextBatch(queue) {
    let batch = queue.slice(0, MAX_BATCH);
    let text = body(batch);
    while (batch.length > 1 && new Blob([text]).size > MAX_BYTES) {
      batch = batch.slice(0, batch.length >> 1);
      text = body(batch);
    }
    return [batch, text, new Blob([text]).size <= MAX_BYTES];
  }

  // Sends what waits, a batch at a time, as requests that need no preflight. After a failure, not again in this load:
  // the events wait for the next one if Application Insights may take them then. Resolves to what happened, in words.
  async function send() {
    while (target) {
      const queue = load().filter(fresh);
      if (!queue.length) {
        save([]);
        status = `${delivered} events sent to Application Insights`;
        break;
      }
      const [batch, text, fits] = nextBatch(queue);
      save(queue.slice(batch.length));
      let response;
      try {
        // keepalive lets the request finish if the page goes away meanwhile, as it does when you sign in.
        response = await fetch(target.url, { method: "POST", body: text, credentials: "omit", keepalive: fits,
          headers: { "Content-Type": "text/plain;charset=UTF-8" } });
      } catch {
        // The network, or the Content Security Policy if Application Insights moved to another host.
        save([...batch, ...load()]);
        target = null;
        status = "kept for later: couldn't reach Application Insights";
        break;
      }
      const answer = await response.json().catch(() => ({}));
      if (!response.ok) {
        // Kept if Application Insights may take them later; dropped if it would refuse them again, such as with
        // another resource's key.
        const later = response.status === 408 || response.status === 429 || response.status >= 500;
        if (later) save([...batch, ...load()]);
        target = null;
        status = `${later ? "kept for later" : "dropped"}: Application Insights answered ${response.status}` +
          (answer.errors?.length ? `, ${scrub(answer.errors[0].message, 200)}` : "");
        break;
      }
      // A partial success lists the events refused, which would be refused again.
      delivered += answer.itemsAccepted ?? batch.length;
    }
    return over ? `${status}; ${over} more not sent: a load sends ${MAX_PER_LOAD} at most` : status;
  }
  function flush() {
    sending ??= send().finally(() => { sending = null; });
    return sending;
  }

  // When the page goes away, what waits goes with sendBeacon, which outlives the page. Phones may hide a page and never
  // show it again, so hiding counts too.
  function beacon() {
    if (!target) return;
    const queue = load().filter(fresh);
    if (!queue.length) return;
    const [batch, text] = nextBatch(queue);
    if (navigator.sendBeacon(target.url, text)) save(queue.slice(batch.length));
  }
  addEventListener("pagehide", beacon);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") beacon(); });

  function trace(message, severityLevel = 1, props) {
    track("Message", "MessageData", { message: scrub(message), severityLevel, properties: properties(props) });
  }

  function event(name, props, numbers) {
    track("Event", "EventData", { name: scrub(name, 512), properties: properties(props),
      measurements: measurements(numbers) });
  }

  // An error, with what MSAL adds to its own: the error code, Microsoft Entra's AADSTS number, and the IDs that Entra's
  // sign-in logs know the sign-in by.
  function exception(error, props) {
    const e = error instanceof Object ? error : { message: String(error) };
    track("Exception", "ExceptionData", {
      exceptions: [{ typeName: scrub(e.name || "Error", 200), message: scrub(e.message || e.errorMessage || error),
        hasFullStack: Boolean(e.stack), stack: scrub(e.stack || "") }],
      severityLevel: 3,
      properties: properties({ ...props, errorCode: e.errorCode, subError: e.subError, errorNo: e.errorNo,
        correlationId: e.correlationId, traceId: e.traceId, timestamp: e.timestamp }),
    });
  }

  // A call the page made: to what, how it answered and how long it took. Never what it sent or got back.
  function dependency({ name, url, status, duration, success, props }) {
    track("RemoteDependency", "RemoteDependencyData", { name: scrub(name, 1024), id: randomHex(8),
      resultCode: String(status), duration: timespan(duration), success: Boolean(success), data: bareUrl(url),
      target: new URL(url, location.href).host, type: "Fetch", properties: properties(props) });
  }

  // How the load ended, and how long the browser took to load the page, from the Navigation Timing API.
  function pageView(props) {
    const view = { name: document.title, url: bareUrl(location.href) };
    track("Pageview", "PageviewData", { ...view, duration: timespan(performance.now()), id: tags["ai.operation.id"],
      properties: properties(props) });
    const timing = performance.getEntriesByType?.("navigation")?.[0];
    if (timing && timing.loadEventEnd > 0) {
      track("PageviewPerformance", "PageviewPerformanceData", { ...view, duration: timespan(timing.loadEventEnd),
        perfTotal: timespan(timing.loadEventEnd), networkConnect: timespan(timing.connectEnd),
        sentRequest: timespan(timing.responseStart - timing.requestStart),
        receivedResponse: timespan(timing.responseEnd - timing.responseStart),
        domProcessing: timespan(timing.loadEventEnd - timing.responseEnd) });
    }
  }

  // What the page didn't catch.
  addEventListener("error", (e) => exception(e.error || { name: "Error", message: e.message,
    stack: `at ${bareUrl(e.filename)}:${e.lineno}:${e.colno}` }, { source: "window error" }));
  addEventListener("unhandledrejection", (e) => exception(e.reason, { source: "unhandled rejection" }));
  // A call that the Content Security Policy blocks fails without saying why. Its own calls it can't report.
  document.addEventListener("securitypolicyviolation", (e) => {
    if (ingestionOrigin && e.blockedURI.startsWith(ingestionOrigin)) return;
    const blocked = bareUrl(e.blockedURI) || e.blockedURI;
    trace(`Blocked by the Content Security Policy: ${blocked} (${e.effectiveDirective})`, 2,
      { source: "Content Security Policy" });
  });

  // Telemetry never breaks the page: whatever it fails at, the page carries on.
  const safe = (f) => (...args) => {
    try {
      return f(...args);
    } catch {
      return undefined;
    }
  };
  return { configure: safe(configure), flush: () => flush().catch(() => "not sent: telemetry failed"),
    trace: safe(trace), event: safe(event), exception: safe(exception), dependency: safe(dependency),
    pageView: safe(pageView) };
})();
