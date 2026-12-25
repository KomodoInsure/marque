#!/usr/bin/env node
// A small publisher site with one configured action, and all four stages of
// marque.action.v1. Marque compacts /products, describes the action there and
// counts exposures. The publisher runs /api/availability and counts the rest.
//
//   node examples/configured-actions-demo/server.mjs --port 8788 --events events.ndjson
//
// Node built-ins only. Listens on 127.0.0.1 alone, and keeps no access log.
import { once } from "node:events";
import { createWriteStream, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createActionPublisher, createAnalyticsCollector, readerFamily } from "../../analytics/index.mjs";
import { optimize, prepareActions } from "../../core/index.mjs";

const LOOPBACK = "127.0.0.1";

export const PAGE_PATH = "/products";
/** The only name the endpoint has in analytics. */
export const ACTION_ID = "check_stock";
/** The file an operator would give to an adapter or to `marque check --actions`. */
export const ACTIONS_FILE = fileURLToPath(new URL("../configured-actions/actions.json", import.meta.url));

const PATHS = [PAGE_PATH];

/**
 * Checks a configuration with core, then for what this shop's code relies on:
 * one action with two required selects, `sku` and `store`.
 */
export function loadActions(config) {
  const prepared = prepareActions(config, { paths: PATHS });
  const isExpected = prepared.actions.length === 1 &&
    prepared.actions[0].fields.map(({ name }) => name).join() === "sku,store" &&
    prepared.actions[0].fields.every(({ type, required }) => type === "select" && required === true);
  if (!isExpected) throw new TypeError("This demo needs exactly one action, with the required select fields sku and store");
  return prepared;
}

const ACTIONS = loadActions(JSON.parse(readFileSync(ACTIONS_FILE, "utf8")));
const [ACTION] = ACTIONS.actions;
export const ENDPOINT = ACTION.endpoint;

// ---------------------------------------------------------------------------
// The page

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = text => String(text).replace(/[&<>"']/g, c => HTML_ESCAPES[c]);
/** JSON that cannot end the <script> it is in. */
const scriptJson = value => JSON.stringify(value).replaceAll("<", "\\u003c");

const PRODUCTS = [
  { name: "Alder standing desk", price: "$640", facts: ["Solid oak top, 140 by 70 cm", "Adjusts from 65 to 128 cm", "Holds up to 80 kg"] },
  { name: "Alder task chair", price: "$310", facts: ["Steel frame with a mesh back", "Adjustable arms and lumbar support", "Holds up to 130 kg"] },
];

// What page builders leave behind: styles for every component, used here or not.
const STYLES = Array.from({ length: 60 }, (_, i) =>
  `.ui-block-${i}{display:grid;gap:${i % 9}px;padding:${8 + (i % 5) * 4}px;border-radius:6px;transition:opacity .2s ease}`).join("\n");
const PAGE_STATE = scriptJson({
  build: "demo",
  components: Array.from({ length: 40 }, (_, i) => ({ id: `block-${i}`, hydrate: true, variant: i % 2 ? "wide" : "narrow" })),
});

// The visitor's stock checker. Without this script its button does nothing,
// which is why the page needs a configured action for assistants.
const CHECKER_SCRIPT = `
const checker = document.getElementById("stock-checker");
checker.querySelector("button").addEventListener("click", async () => {
  const [sku, store] = [...checker.querySelectorAll("select")].map(select => select.value);
  const result = checker.querySelector("[role=status]");
  try {
    const response = await fetch(${scriptJson(ENDPOINT)} + "?" + new URLSearchParams({ sku, store }));
    if (!response.ok) throw new Error("lookup failed");
    result.textContent = (await response.json()).available ? "In stock" : "Out of stock";
  } catch {
    result.textContent = "We could not check stock. Please try again.";
  }
});
`;

const renderProduct = ({ name, price, facts }) => `<article class="ui-block-1 ui-block-7 product-card product-card--default">
<div class="product-card__inner"><h2 class="product-card__title">${escapeHtml(name)}</h2>
<p class="product-card__price"><span class="product-card__amount">${escapeHtml(price)}</span></p>
<ul class="product-card__facts product-card__facts--bulleted">
${facts.map(fact => `<li class="product-card__fact"><span class="product-card__fact-label">${escapeHtml(fact)}</span></li>`).join("\n")}
</ul></div>
</article>`;

const renderSelect = ({ label, options }) => `<select class="stock-checker__select" aria-label="${escapeHtml(label)}">${
  options.map(({ value, label: text }) => `<option value="${escapeHtml(value)}">${escapeHtml(text)}</option>`).join("")}</select>`;

/** The publisher's own page, exactly as every browser gets it. */
export function renderProductsPage({ products = PRODUCTS, fields = ACTION.fields } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Desks and chairs | Alder Office</title>
<meta name="description" content="Desks and chairs from Alder Office, sold in our North and South stores.">
<style>
${STYLES}
</style>
<script id="page-state" type="application/json">${PAGE_STATE}</script>
</head>
<body>
<header class="ui-block-2"><p>Alder Office</p></header>
<main class="ui-block-3">
<h1>Desks and chairs</h1>
<p>Every desk and chair ships with a five-year warranty.</p>
${products.map(renderProduct).join("\n")}
<div class="ui-block-4 stock-checker" id="stock-checker">
${fields.map(renderSelect).join("\n")}
<button type="button">Check stock</button>
<p role="status"></p>
</div>
</main>
<footer class="ui-block-5"><p>Orders leave our warehouse within three working days.</p></footer>
<script>${CHECKER_SCRIPT}</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// The publisher's stock lookup

const STOCK = new Map([["desk north", 12], ["desk south", 0], ["chair north", 7], ["chair south", 31]]);

/** Stands in for the publisher's own inventory system. It only reads. */
const readStock = async ({ sku, store }) => STOCK.get(`${sku} ${store}`);

// The configured options are the allowlist, so the form that assistants see and
// the values the endpoint accepts cannot drift apart.
const ALLOWED = Object.fromEntries(ACTION.fields.map(({ name, options }) => [name, options.map(({ value }) => value)]));
const FIELDS = Object.keys(ALLOWED);

/** The lookup's parameters, or null unless each is given exactly once, with a listed value, and nothing else is. */
function readQuery(searchParams) {
  const isExact = searchParams.size === FIELDS.length && FIELDS.every(name => ALLOWED[name].includes(searchParams.get(name)));
  return isExact ? Object.fromEntries(FIELDS.map(name => [name, searchParams.get(name)])) : null;
}

const NO_STORE = "private, no-store";

const respond = (status, contentType, body, headers) =>
  new Response(body, { status, headers: { "content-type": contentType, "x-content-type-options": "nosniff", ...headers } });
const json = (status, value, headers) =>
  respond(status, "application/json; charset=utf-8", `${JSON.stringify(value)}\n`, { "cache-control": NO_STORE, ...headers });
const refuse = (status, text, headers) =>
  respond(status, "text/plain; charset=utf-8", `${text}\n`, { "cache-control": NO_STORE, ...headers });

const ROUTES = new Map([[PAGE_PATH, ["GET", "HEAD"]], [ENDPOINT, ["GET"]]]);

/** The refusal for a path or method this site does not answer, or null. */
function refuseRoute(pathname, method) {
  const methods = ROUTES.get(pathname);
  if (!methods) return refuse(404, "Not Found");
  return methods.includes(method) ? null : refuse(405, "Method Not Allowed", { allow: methods.join(", ") });
}

// ---------------------------------------------------------------------------
// The site

/** The origin of a configured `siteOrigin`. A bare host or a page address is an error, not a guess. */
function readSiteOrigin(value) {
  const url = typeof value === "string" && !/[?#]/.test(value) && URL.canParse(value) ? new URL(value) : null;
  const isOrigin = url !== null && (url.protocol === "https:" || url.protocol === "http:") &&
    url.pathname === "/" && url.username === "" && url.password === "";
  if (!isOrigin) throw new TypeError("siteOrigin must be an origin such as https://example.com, without a path, query or credentials");
  return url.origin;
}

/**
 * The whole site on Web APIs, as a custom handler would have it.
 * @param {object} options
 * @param {string} options.siteOrigin the public origin, configured and never read from a request
 * @param {(line: string) => unknown} options.writeEvent gets each event as one line of JSON
 * @param {string} [options.environment] "test" by default, so that demo events never mix with real ones
 * @param {(query: { sku: string, store: string }, options: { signal: AbortSignal }) => Promise<number>} [options.lookupStock]
 *   `signal` aborts when the time is up
 * @param {number} [options.lookupTimeoutMs] the longest a lookup may take
 * @param {(line: string) => void} [options.log] gets fixed codes only
 */
export function createSite({
  siteOrigin, writeEvent, environment = "test", lookupStock = readStock, lookupTimeoutMs = 2000, log = line => console.error(line),
}) {
  const pageUrl = readSiteOrigin(siteOrigin) + PAGE_PATH;
  // Two switches. Either works without the other, and their events are never joined.
  const analytics = { paths: PATHS, adapter: "custom", environment, jsonLog: writeEvent };
  const collector = createAnalyticsCollector(analytics);
  const publisher = createActionPublisher({ ...analytics, actionIds: { [ENDPOINT]: ACTION_ID } });

  /** Marque's part: compact the page for a named reader, add the action, count the exposure. */
  async function serveProducts(request, waitUntil) {
    const tracker = collector.startRequest(request, { waitUntil }); // null for a browser
    const original = respond(200, "text/html; charset=utf-8", renderProductsPage(), { "cache-control": "public, max-age=300" });
    const response = await optimize(request, original, PATHS, {
      markdown: true,
      actions: ACTIONS,
      url: pageUrl,
      onDecision: decision => tracker?.observeDecision(decision),
      onActionDelivery: publisher.createDeliveryCallback({
        page: PAGE_PATH,
        reader: readerFamily(request.headers.get("user-agent")),
        waitUntil,
      }),
      // Every browser visit is a request_bypass. Any other reason means that a reader went without the action.
      onActions: ({ status, reason }) => {
        if (status === "skipped" && reason !== "request_bypass") log(`action_skipped ${reason}`);
      },
    });
    tracker?.recordResponse(response);
    return response;
  }

  /** lookupStock() with a time limit. A lookup that ignores the signal is left behind. */
  async function lookUp(query) {
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("the lookup took too long"));
        controller.abort();
      }, lookupTimeoutMs);
    });
    try {
      return await Promise.race([lookupStock(query, { signal: controller.signal }), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The answer to one lookup, with the outcome to count. */
  async function checkStock(searchParams) {
    const query = readQuery(searchParams);
    // The answer lists what is allowed and never repeats what was sent.
    if (query === null) return { outcome: "invalid", response: json(400, { error: "invalid_request", allowed: ALLOWED }) };
    try {
      const count = await lookUp(query);
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("unusable stock count");
      const available = count > 0;
      return {
        outcome: available ? "success" : "unavailable",
        response: json(200, { ...query, available }, { "cache-control": "public, max-age=60" }),
      };
    } catch {
      return { outcome: "error", response: json(503, { error: "stock_unknown" }, { "retry-after": "30" }) };
    }
  }

  /** The publisher's part: run the endpoint, and count the call and how it ended. */
  async function serveAvailability(request, searchParams, waitUntil) {
    // Only fixed names go into an event: never the query, a header or an address.
    const seen = { page: PAGE_PATH, action: ACTION_ID, reader: readerFamily(request.headers.get("user-agent")) };
    publisher.recordInvocation(seen, { waitUntil });
    const { outcome, response } = await checkStock(searchParams);
    publisher.recordOutcome({ ...seen, outcome }, { waitUntil });
    return response;
  }

  return {
    /**
     * @param {Request} request
     * @param {{ waitUntil?: (promise: Promise<unknown>) => void }} [context] pass your platform's `waitUntil`
     *   if it has one, so that a destination that returns a promise can finish after the response
     * @returns {Promise<Response>}
     */
    async handle(request, { waitUntil } = {}) {
      const { pathname, searchParams } = new URL(request.url);
      const refusal = refuseRoute(pathname, request.method);
      if (refusal !== null) return refusal;
      return pathname === PAGE_PATH ? serveProducts(request, waitUntil) : serveAvailability(request, searchParams, waitUntil);
    },

    /**
     * Call this where your own systems confirm the result you count, such as a
     * paid order. It takes no order, user or visit, so there is nothing to join.
     * It is not a route: a public one would let anyone add conversions.
     */
    recordConversion: ({ waitUntil } = {}) =>
      publisher.recordConversion({ page: PAGE_PATH, action: ACTION_ID, reader: null }, { waitUntil }),
  };
}

// ---------------------------------------------------------------------------
// The server

/** The address of a request, or null for a target that is not a root-relative path. */
const readUrl = (target, origin) => (/^\/(?!\/)/.test(target) && URL.canParse(origin + target) ? new URL(origin + target) : null);

function toWebRequest(req, url) {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  return new Request(url, { method: req.method, headers });
}

/** Headers for writeHead(). Set-Cookie is the one name that can have several lines. */
export function toNodeHeaders(headers) {
  const cookies = headers.getSetCookie();
  return { ...Object.fromEntries(headers), ...(cookies.length > 0 && { "set-cookie": cookies }) };
}

/** What may wait in memory for a slow disk or pipe, in bytes. */
const MAX_BUFFERED = 1024 * 1024;

/**
 * Writes lines to a stream without ever waiting for it or failing a request.
 * While MAX_BUFFERED bytes are waiting, new lines are dropped. After a write error,
 * such as a full disk or a closed pipe, all are, until a restart. Each is logged once.
 */
export function createLineWriter(stream, log = line => console.error(line)) {
  const logged = new Set();
  const logOnce = code => {
    if (!logged.has(code)) log(code);
    logged.add(code);
  };
  let failed = false;
  stream.on("error", () => {
    failed = true;
    logOnce("events_write_failed");
  });
  return line => {
    if (failed) return;
    if (stream.writableLength >= MAX_BUFFERED) logOnce("events_dropped");
    else stream.write(`${line}\n`);
  };
}

/** A line writer for a file, or for stdout without one. */
async function openEvents(path) {
  if (path === undefined) return { write: createLineWriter(process.stdout), close: async () => {} };
  const stream = createWriteStream(path, { flags: "a", mode: 0o600 });
  await once(stream, "open"); // rejects if the file cannot be opened
  return {
    write: createLineWriter(stream),
    close: () => new Promise(done => { stream.end(() => done()); }),
  };
}

/**
 * Serve the site on 127.0.0.1.
 * @param {object} [options] and the other options of createSite()
 * @param {number} [options.port] 0 picks a free one
 * @param {string} [options.eventsFile] NDJSON to append to, stdout by default
 * @param {string} [options.siteOrigin] the address of this server by default
 * @param {number} [options.shutdownMs] how long close() waits for requests in progress. Keep it
 *   above `lookupTimeoutMs`, or their outcomes can be lost
 */
export async function startServer({ port = 0, eventsFile, siteOrigin, shutdownMs = 5000, ...options } = {}) {
  const events = await openEvents(eventsFile);
  let url, site; // set as soon as the port is known, before any request is read

  async function answer(req) {
    const target = readUrl(req.url, url);
    if (target === null) return refuse(400, "Bad Request");
    // Before a Request is made, which cannot have a method such as TRACE.
    return refuseRoute(target.pathname, req.method) ?? site.handle(toWebRequest(req, target));
  }

  async function serve(req, res) {
    try {
      const response = await answer(req);
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, { ...toNodeHeaders(response.headers), "content-length": body.length });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      console.error("request_failed"); // a fixed code: the error could quote the request
      if (!res.headersSent) res.writeHead(500, { "cache-control": NO_STORE });
      res.end();
    }
  }

  /** Requests whose events or response are not finished. */
  const active = new Set();
  const server = createServer((req, res) => {
    const sent = new Promise(done => { res.once("close", done); }); // also when the client leaves
    const work = Promise.all([serve(req, res), sent]).finally(() => active.delete(work));
    active.add(work);
  });
  try {
    server.listen(port, LOOPBACK);
    await once(server, "listening");
    url = `http://${LOOPBACK}:${server.address().port}`;
    site = createSite({ ...options, siteOrigin: siteOrigin ?? url, writeEvent: events.write });
  } catch (error) {
    server.close();
    await events.close();
    throw error;
  }

  async function shutDown() {
    const closed = new Promise(done => { server.close(done); }); // no new connections
    server.closeIdleConnections();
    let timer;
    const expired = new Promise(done => { timer = setTimeout(done, shutdownMs, "expired"); });
    while (active.size > 0 && (await Promise.race([Promise.all(active), expired])) !== "expired");
    clearTimeout(timer);
    server.closeAllConnections();
    await closed;
    await events.close();
  }

  let closing;
  return {
    url,
    recordConversion: site.recordConversion,
    /** Take no new connections, let requests in progress finish, then finish writing the events. */
    close: () => (closing ??= shutDown()),
  };
}

// ---------------------------------------------------------------------------
// Command line

const USAGE = `Usage:
  node examples/configured-actions-demo/server.mjs [--port <0-65535>] [--events <file>] [--fail-lookups]

  --port <n>       Port on ${LOOPBACK}, default 8788. 0 picks a free one
  --events <file>  Append events to this file, one JSON object per line. Default: stdout
  --fail-lookups   Make every stock lookup fail, to see the error outcome
`;

async function main(argv) {
  let options;
  try {
    options = parseArgs({
      args: argv,
      options: {
        port: { type: "string", default: "8788" },
        events: { type: "string" },
        "fail-lookups": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
    if (!/^\d{1,5}$/.test(options.port) || Number(options.port) > 65535) throw new Error("--port must be 0 to 65535");
    if (options.events === "") throw new Error("--events needs a file name");
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    process.exitCode = 5;
    return;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  process.stderr.on("error", () => {}); // a closed stderr must not stop the server either
  try {
    const server = await startServer({
      port: Number(options.port),
      eventsFile: options.events,
      ...(options["fail-lookups"] && { lookupStock: async () => { throw new Error("simulated outage"); } }),
    });
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, server.close);
    console.error(`Listening on ${server.url}${PAGE_PATH}`); // stderr, so that stdout holds events only
  } catch (error) {
    console.error(`Could not start: ${error.code ?? error.message}`);
    process.exitCode = 4;
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) await main(process.argv.slice(2));
