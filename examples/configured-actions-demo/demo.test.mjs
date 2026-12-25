// Offline tests of the demo: the site in memory, the server on loopback, its
// command line, and the walkthrough. Files stay in a temporary directory.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ACTION_EVENT_KEYS, EVENT_KEYS, validateActionEvent, validateAnalyticsEvent, validateEvent } from "../../analytics/schema.mjs";
import { extractActions } from "../../core/index.mjs";
import { runDemo } from "./demo.mjs";
import {
  ACTION_ID, ACTIONS_FILE, createLineWriter, createSite, ENDPOINT, loadActions, PAGE_PATH, renderProductsPage, startServer, toNodeHeaders,
} from "./server.mjs";

const ORIGIN = "https://shop.example";
const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const DEMO = fileURLToPath(new URL("./demo.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../../cli/check.mjs", import.meta.url));
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const CLAUDE = { "user-agent": "Claude-User/1.0", accept: "text/html" };
const CHATGPT = { "user-agent": "ChatGPT-User/1.0", accept: "text/markdown" };
const IN_STOCK = `${ENDPOINT}?sku=desk&store=north`;
const SOLD_OUT = `${ENDPOINT}?sku=desk&store=south`;

const work = mkdtempSync(join(tmpdir(), "marque-actions-demo-test-"));
after(() => rmSync(work, { recursive: true, force: true }));

/** The site in memory, with everything it recorded. */
function openSite(options = {}) {
  const lines = [];
  const site = createSite({ siteOrigin: ORIGIN, writeEvent: line => lines.push(line), ...options });
  return {
    ...site,
    lines,
    events: () => lines.map(line => JSON.parse(line)),
    get: (path, headers = {}, method = "GET") => site.handle(new Request(ORIGIN + path, { method, headers })),
  };
}

const actionEvent = fields => ({
  schema: "marque.action.v1", environment: "test", adapter: "custom", page: PAGE_PATH, action: ACTION_ID,
  reader: null, format: null, outcome: null, ...fields,
});
const withoutTime = ({ ts, ...event }) => event;
const actionsIn = events => events.filter(({ schema }) => schema === "marque.action.v1").map(withoutTime);

// ---------------------------------------------------------------------------

describe("the products page", () => {
  test("uses the shared configuration as it is", () => {
    const [action, ...others] = JSON.parse(readFileSync(ACTIONS_FILE, "utf8"));
    assert.equal(others.length, 0);
    assert.deepEqual([action.path, action.endpoint], [PAGE_PATH, ENDPOINT]);
    assert.deepEqual([PAGE_PATH, ENDPOINT], ["/products", "/api/availability"]);
  });

  test("a configuration that the shop's code does not fit is refused at startup", () => {
    const config = () => JSON.parse(readFileSync(ACTIONS_FILE, "utf8"));
    assert.equal(loadActions(config()).actions.length, 1);
    const change = edit => {
      const actions = config();
      edit(actions);
      return actions;
    };
    for (const [name, actions] of Object.entries({
      none: [],
      "two actions": change(a => a.push({ ...a[0], endpoint: "/api/other" })),
      "an optional field": change(a => { a[0].fields[1].required = false; }),
      "another type": change(a => { a[0].fields[1] = { name: "store", label: "Store", type: "number", required: true }; }),
      "another name": change(a => { a[0].fields[1].name = "shop"; }),
      "a missing field": change(a => a[0].fields.pop()),
    })) {
      assert.throws(() => loadActions(actions), { name: "TypeError", message: /^This demo needs exactly one action/ }, name);
    }
  });

  test("product text, labels and values are escaped", () => {
    const attack = `"><script>alert('x')</script>&`;
    const escaped = "&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;";
    const html = renderProductsPage({
      products: [{ name: attack, price: attack, facts: [attack] }],
      fields: [{ label: attack, options: [{ value: attack, label: attack }] }],
    });
    assert.ok(!html.includes("alert('x')"));
    assert.equal(html.split(escaped).length - 1, 6);
  });

  test("a browser gets the original, cacheable, and leaves no event", async () => {
    const site = openSite();
    for (const headers of [
      { "user-agent": CHROME, accept: "text/html", "sec-fetch-mode": "navigate", "upgrade-insecure-requests": "1" },
      { "user-agent": CHROME },
      {},
    ]) {
      const response = await site.get(PAGE_PATH, headers);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "public, max-age=300");
      assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
      assert.equal(response.headers.get("set-cookie"), null);
      assert.equal(await response.text(), renderProductsPage());
    }
    assert.deepEqual(site.lines, []);
  });

  test("the original has a checker that only its script can run", () => {
    const html = renderProductsPage();
    assert.match(html, /id="stock-checker"/);
    assert.match(html, /<button type="button">/);
    assert.doesNotMatch(html, /<form/);
    assert.deepEqual(extractActions(html, { url: ORIGIN + PAGE_PATH }).actions, []);
  });

  test("Claude-User gets compact HTML with the action", async () => {
    const site = openSite();
    const response = await site.get(PAGE_PATH, CLAUDE);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.match(response.headers.get("vary"), /user-agent/i);
    assert.match(response.headers.get("vary"), /accept/i);
    assert.ok(Buffer.byteLength(html) < Buffer.byteLength(renderProductsPage()) / 2);
    assert.doesNotMatch(html, /<script|<style/);
    for (const fact of ["$640", "$310", "five-year warranty"]) assert.ok(html.includes(fact), fact);

    const { actions } = extractActions(html, { url: ORIGIN + PAGE_PATH });
    assert.equal(actions.length, 1);
    assert.deepEqual([actions[0].method, actions[0].endpoint], ["GET", ORIGIN + ENDPOINT]);
    assert.deepEqual(actions[0].fields.map(({ name }) => name), ["sku", "store"]);

    const [page, ...actionEvents] = site.events().sort((a, b) => b.schema.localeCompare(a.schema));
    assert.deepEqual(validateEvent(page), { ok: true });
    assert.deepEqual([page.reader, page.result, page.metrics.format], ["Claude-User", "compact", "html"]);
    assert.deepEqual(actionsIn(actionEvents), [actionEvent({ stage: "exposure", reader: "Claude-User", format: "html" })]);
  });

  test("ChatGPT-User gets Markdown with the action, under the configured origin", async () => {
    const site = openSite();
    const response = await site.get(PAGE_PATH, { ...CHATGPT, host: "attacker.example" });
    const markdown = await response.text();
    assert.equal(response.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.ok(markdown.includes(`GET ${ORIGIN}${ENDPOINT}?sku={sku}&store={store}`), markdown);
    assert.ok(!markdown.includes("attacker.example"));
    assert.deepEqual(actionsIn(site.events()), [actionEvent({ stage: "exposure", reader: "ChatGPT-User", format: "markdown" })]);
  });

  test("siteOrigin is an origin, or the site does not start", async () => {
    for (const siteOrigin of [ORIGIN, `${ORIGIN}/`, "https://SHOP.example:443/"]) {
      const markdown = await (await openSite({ siteOrigin }).get(PAGE_PATH, CHATGPT)).text();
      assert.ok(markdown.startsWith(`Source: ${ORIGIN}${PAGE_PATH}\n`), siteOrigin);
      assert.ok(markdown.includes(`GET ${ORIGIN}${ENDPOINT}?sku={sku}`), siteOrigin);
    }
    for (const siteOrigin of [
      "shop.example", "localhost:8788", "//shop.example", "", undefined, null, new URL(ORIGIN), "ftp://shop.example",
      `${ORIGIN}${PAGE_PATH}`, `${ORIGIN}?a=1`, `${ORIGIN}/?`, `${ORIGIN}#a`, "https://user@shop.example", "https://user:canary@shop.example",
    ]) {
      assert.throws(() => openSite({ siteOrigin }), error => {
        assert.ok(error instanceof TypeError, String(siteOrigin));
        assert.match(error.message, /^siteOrigin must be an origin/);
        return !error.message.includes("canary");
      });
    }
    await assert.rejects(startServer({ siteOrigin: "shop.example", eventsFile: join(work, "origin.ndjson") }), TypeError);
  });

  test("a reader that goes without the action is logged by a fixed code, and a browser is not", async () => {
    const log = [];
    const site = openSite({ siteOrigin: "http://shop.example", log: line => log.push(line) }); // actions need https here
    await site.get(PAGE_PATH, { "user-agent": CHROME });
    assert.deepEqual(log, []);
    const html = await (await site.get(PAGE_PATH, CLAUDE)).text();
    assert.ok(!html.includes("<form"));
    assert.deepEqual(log, ["action_skipped invalid_public_url"]);
    assert.deepEqual(actionsIn(site.events()), []);

    const working = openSite({ log: line => log.push(line) });
    await working.get(PAGE_PATH, CLAUDE);
    assert.equal(log.length, 1);
  });

  test("a page served without the action records no exposure", async () => {
    const site = openSite();
    for (const [path, headers] of [
      [PAGE_PATH, { "user-agent": "GPTBot/1.2" }],
      [PAGE_PATH, { "user-agent": "OtherAgent/1.0", accept: "text/markdown" }],
      [PAGE_PATH, { ...CLAUDE, cookie: "session=1" }],
      [`${PAGE_PATH}?ref=mail`, CLAUDE],
    ]) {
      assert.equal(await (await site.get(path, headers)).text(), renderProductsPage());
    }
    assert.equal((await site.get(PAGE_PATH, CLAUDE, "HEAD")).status, 200);
    assert.deepEqual(actionsIn(site.events()), []);
  });

  test("other methods and paths are refused without an event", async () => {
    const site = openSite();
    const post = await site.get(PAGE_PATH, CLAUDE, "POST");
    assert.deepEqual([post.status, post.headers.get("allow")], [405, "GET, HEAD"]);
    for (const path of ["/", "/products/", `${ENDPOINT}/`, "/api", "/conversion"]) {
      const response = await site.get(path, CLAUDE);
      assert.deepEqual([response.status, response.headers.get("cache-control")], [404, "private, no-store"], path);
    }
    assert.deepEqual(site.lines, []);
  });
});

// ---------------------------------------------------------------------------

describe("the availability endpoint", () => {
  test("in stock: a cacheable answer, an invocation and a success", async () => {
    const site = openSite();
    const response = await site.get(IN_STOCK, CLAUDE);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "public, max-age=60");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.deepEqual(await response.json(), { sku: "desk", store: "north", available: true });
    assert.deepEqual(site.events().map(withoutTime), [
      actionEvent({ stage: "invocation", reader: "Claude-User" }),
      actionEvent({ stage: "outcome", reader: "Claude-User", outcome: "success" }),
    ]);
  });

  test("out of stock is an answer too, counted as unavailable", async () => {
    const site = openSite();
    const response = await site.get(SOLD_OUT, CHATGPT);
    assert.deepEqual([response.status, response.headers.get("cache-control")], [200, "public, max-age=60"]);
    assert.deepEqual(await response.json(), { sku: "desk", store: "south", available: false });
    assert.deepEqual(site.events().map(({ stage, outcome }) => [stage, outcome]), [["invocation", null], ["outcome", "unavailable"]]);
  });

  test("the answer is the same for everyone, so a shared cache may keep it", async () => {
    const site = openSite();
    const answers = [];
    for (const headers of [CLAUDE, CHATGPT, { "user-agent": CHROME, cookie: "session=1" }, {}]) {
      answers.push(await (await site.get(IN_STOCK, headers)).text());
    }
    assert.equal(new Set(answers).size, 1);
    assert.deepEqual([...new Set(site.events().map(({ reader }) => reader))], ["Claude-User", "ChatGPT-User", null]);
  });

  test("anything but the two listed values is refused, never repeated and never looked up", async () => {
    let lookups = 0;
    const site = openSite({ lookupStock: async () => { lookups += 1; return 1; } });
    const queries = [
      "", "?sku=desk", "?store=north", "?sku=&store=", "?sku=canary&store=north", "?sku=desk&store=canary",
      "?sku=Desk&store=north", "?sku=desk%20&store=north", "?sku=desk&store=north&store=north", "?sku=desk&store=north&sku=chair",
      "?sku=desk&store=north&canary=1", "?sku=desk&sku=desk", "?__proto__=desk&constructor=north",
      "?sku=%3Cscript%3Ecanary%3C/script%3E&store=north", "?sku=desk%00&store=north",
    ];
    for (const query of queries) {
      const response = await site.get(ENDPOINT + query, CLAUDE);
      const body = await response.text();
      assert.equal(response.status, 400, query);
      assert.equal(response.headers.get("cache-control"), "private, no-store", query);
      assert.deepEqual(JSON.parse(body), { error: "invalid_request", allowed: { sku: ["desk", "chair"], store: ["north", "south"] } }, query);
    }
    assert.equal(lookups, 0);
    const events = site.events();
    assert.equal(events.length, queries.length * 2, "each refused call is an invocation and an outcome");
    assert.ok(events.every(({ stage, outcome }) => (stage === "invocation" ? outcome === null : outcome === "invalid")));
    assert.ok(!site.lines.join().includes("canary"));
  });

  test("a failed lookup is a 503 that nobody caches and that says nothing about the cause", async () => {
    for (const lookupStock of [
      async () => { throw new Error("canary: db.internal refused"); },
      () => { throw new Error("canary"); },
      async () => undefined,
      async () => -1,
    ]) {
      const site = openSite({ lookupStock });
      const response = await site.get(IN_STOCK, CLAUDE);
      assert.deepEqual([response.status, response.headers.get("cache-control")], [503, "private, no-store"]);
      assert.deepEqual(await response.json(), { error: "stock_unknown" });
      assert.deepEqual(site.events().map(({ stage, outcome }) => [stage, outcome]), [["invocation", null], ["outcome", "error"]]);
      assert.ok(!site.lines.join().includes("canary"));
    }
  });

  test("a lookup that takes too long is aborted, answered with a 503 and counted as an error", async () => {
    let signal;
    const site = openSite({
      lookupTimeoutMs: 20,
      lookupStock: (query, options) => {
        ({ signal } = options);
        return new Promise(() => {}); // ignores the signal
      },
    });
    const response = await site.get(IN_STOCK, CLAUDE);
    assert.deepEqual([response.status, response.headers.get("cache-control")], [503, "private, no-store"]);
    assert.equal(signal.aborted, true);
    assert.deepEqual(site.events().map(({ stage, outcome }) => [stage, outcome]), [["invocation", null], ["outcome", "error"]]);
  });

  test("a lookup that ends in time leaves no timer behind", async () => {
    let signal;
    for (const lookup of [async () => 1, async () => { throw new Error("failed"); }, () => { throw new Error("failed"); }]) {
      const site = openSite({ lookupTimeoutMs: 20, lookupStock: (query, options) => { ({ signal } = options); return lookup(); } });
      await site.get(IN_STOCK, CLAUDE);
      await sleep(40);
      assert.equal(signal.aborted, false);
    }
  });

  test("only GET is answered, and nothing else is counted", async () => {
    const site = openSite();
    for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const response = await site.get(IN_STOCK, CLAUDE, method);
      assert.deepEqual([response.status, response.headers.get("allow")], [405, "GET"], method);
    }
    assert.deepEqual(site.lines, []);
  });
});

// ---------------------------------------------------------------------------

describe("events", () => {
  test("a conversion stands alone", async () => {
    const site = openSite();
    assert.deepEqual(withoutTime(site.recordConversion({ user: "canary", order: "canary" })), actionEvent({ stage: "conversion" }));
    assert.equal(site.lines.length, 1, "it needs no exposure or invocation, and implies none");
    await site.get(PAGE_PATH, CLAUDE);
    await site.get(IN_STOCK, CLAUDE);
    assert.equal(site.events().filter(({ stage }) => stage === "conversion").length, 1, "nothing else records one");
    assert.ok(!site.lines.join().includes("canary"));
  });

  test("every event is valid, with exactly the keys of its schema", async () => {
    const site = openSite();
    for (const [path, headers] of [[PAGE_PATH, CLAUDE], [PAGE_PATH, CHATGPT], [IN_STOCK, CLAUDE], [SOLD_OUT, CHATGPT], [ENDPOINT, {}]]) {
      await site.get(path, headers);
    }
    site.recordConversion();
    const events = site.events();
    assert.equal(events.length, 2 * 2 + 3 * 2 + 1);
    for (const event of events) {
      assert.deepEqual(validateAnalyticsEvent(event), { ok: true }, JSON.stringify(event));
      assert.equal(event.environment, "test");
      if (event.schema !== "marque.action.v1") {
        assert.deepEqual(Object.keys(event), [...EVENT_KEYS, "metrics"]);
        continue;
      }
      assert.deepEqual(validateActionEvent(event), { ok: true });
      assert.deepEqual(Object.keys(event), [...ACTION_EVENT_KEYS]);
      assert.equal(event.format !== null, event.stage === "exposure");
      assert.equal(event.outcome !== null, event.stage === "outcome");
    }
  });

  test("waitUntil gets every event's delivery, and no response waits for one", async () => {
    const stored = [];
    let deliver;
    const delivery = new Promise(done => { deliver = done; });
    const site = openSite({ writeEvent: line => delivery.then(() => { stored.push(JSON.parse(line)); }) });
    const pending = [];
    const context = { waitUntil: promise => { pending.push(promise); } };
    const visit = (path, headers) => site.handle(new Request(ORIGIN + path, { headers }), context);

    assert.equal((await visit(PAGE_PATH, CLAUDE)).status, 200);
    assert.equal(pending.length, 2, "the reader response and the exposure");
    assert.equal((await visit(IN_STOCK, CLAUDE)).status, 200);
    assert.equal(pending.length, 4, "the invocation and the outcome");
    assert.notEqual(site.recordConversion(context), null);
    assert.equal(pending.length, 5, "the conversion");
    assert.deepEqual(stored, []);

    deliver();
    await Promise.all(pending);
    assert.deepEqual(stored.map(({ stage }) => stage).filter(Boolean).sort(), ["conversion", "exposure", "invocation", "outcome"]);
    assert.equal(stored.length, 5);
  });

  test("a stream that fails or falls behind loses events, says so once and never throws", () => {
    const log = [];
    const stuck = new Writable({ write() {} }); // never finishes a write
    const write = createLineWriter(stuck, line => log.push(line));
    const line = "x".repeat(256 * 1024);
    for (let i = 0; i < 20; i++) write(line);
    assert.ok(stuck.writableLength < 2 * 1024 * 1024, `${stuck.writableLength} bytes are waiting`);
    assert.deepEqual(log, ["events_dropped"]);
    stuck.emit("error", new Error("canary"));
    stuck.emit("error", new Error("canary"));
    write(line);
    assert.deepEqual(log, ["events_dropped", "events_write_failed"]);
  });

  test("a destination that throws never changes a response", async () => {
    const site = openSite({ writeEvent: () => { throw new Error("disk full"); } });
    assert.equal((await site.get(PAGE_PATH, CLAUDE)).status, 200);
    assert.equal((await site.get(IN_STOCK, CLAUDE)).status, 200);
  });
});

// ---------------------------------------------------------------------------

/** One request over a socket, with any headers and any request target. */
const send = (base, path, headers = {}, method = "GET") => new Promise((resolve, reject) => {
  const { hostname, port } = new URL(base);
  httpRequest({ hostname, port, path, method, headers }, response => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", chunk => { body += chunk; });
    response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
  }).on("error", reject).end();
});

describe("the server", () => {
  const eventsFile = join(work, "server.ndjson");
  const CANARIES = {
    host: "canary-host.example", cookie: "session=canary-cookie", authorization: "Bearer canary-token",
    referer: "https://canary-referer.example/", "x-forwarded-for": "203.0.113.77", "x-user-id": "canary-user", from: "canary@example.com",
  };
  let server;
  before(async () => { server = await startServer({ port: 0, eventsFile }); });
  after(() => server?.close());

  test("serves both paths, and HEAD without a body", async () => {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    const page = await send(server.url, PAGE_PATH, { "user-agent": CHROME });
    assert.deepEqual([page.status, page.body], [200, renderProductsPage()]);
    assert.equal(page.headers["content-length"], String(Buffer.byteLength(page.body)));
    const head = await send(server.url, PAGE_PATH, {}, "HEAD");
    assert.deepEqual([head.status, head.body, head.headers["content-length"]], [200, "", page.headers["content-length"]]);
    assert.equal((await send(server.url, PAGE_PATH, { "user-agent": CHROME }, "POST")).status, 405);
  });

  test("listens on 127.0.0.1 only", async t => {
    const other = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === "IPv4" && !internal);
    if (!other) return t.skip("no other IPv4 address on this machine");
    const socket = connect({ host: other.address, port: Number(new URL(server.url).port), timeout: 2000 });
    const result = await new Promise(resolve => {
      socket.once("connect", () => resolve("connected")).once("error", () => resolve("refused")).once("timeout", () => resolve("refused"));
    });
    socket.destroy();
    assert.equal(result, "refused");
  });

  test("a request target that is not a plain path is a 400", async () => {
    for (const target of [`//canary-host.example${PAGE_PATH}`, `http://canary-host.example${PAGE_PATH}`, "*"]) {
      assert.equal((await send(server.url, target, CLAUDE)).status, 400, target);
    }
  });

  test("a method that a Request cannot have is a 405 too", async () => {
    for (const [path, allow] of [[PAGE_PATH, "GET, HEAD"], [IN_STOCK, "GET"]]) {
      const { status, headers } = await send(server.url, path, CLAUDE, "TRACE");
      assert.deepEqual([status, headers.allow], [405, allow]);
    }
    assert.equal((await send(server.url, "/other", CLAUDE, "TRACE")).status, 404);
  });

  test("every Set-Cookie header keeps its own line", () => {
    const headers = new Headers({ "content-type": "text/html" });
    assert.deepEqual(toNodeHeaders(headers), { "content-type": "text/html" });
    headers.append("set-cookie", "a=1; Expires=Thu, 01 Jan 2032 00:00:00 GMT");
    headers.append("set-cookie", "b=2");
    assert.deepEqual(toNodeHeaders(headers)["set-cookie"], ["a=1; Expires=Thu, 01 Jan 2032 00:00:00 GMT", "b=2"]);
  });

  /** A server whose lookup waits, with one request already in it. */
  async function openWaiting(name, options) {
    const file = join(work, name);
    let finish, entered;
    const started = new Promise(done => { entered = done; });
    const waiting = await startServer({
      eventsFile: file,
      lookupStock: () => new Promise(done => { finish = done; entered(); }),
      ...options,
    });
    const response = send(waiting.url, IN_STOCK, CLAUDE).catch(error => error);
    await started;
    return { ...waiting, response, finish: count => finish(count), stages: () => readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line).stage) };
  }

  test("close() lets a request in progress finish, with its outcome", async () => {
    const waiting = await openWaiting("graceful.ndjson");
    let closed = false;
    const closing = waiting.close().then(() => { closed = true; });
    await sleep(50);
    assert.equal(closed, false);
    await assert.rejects(send(waiting.url, PAGE_PATH), "no new connections");
    waiting.finish(1);
    const { status, body } = await waiting.response;
    assert.deepEqual([status, JSON.parse(body).available], [200, true]);
    await closing;
    assert.deepEqual(waiting.stages(), ["invocation", "outcome"]);
  });

  test("close() stops waiting after shutdownMs", async () => {
    const waiting = await openWaiting("deadline.ndjson", { shutdownMs: 50, lookupTimeoutMs: 60_000 });
    await waiting.close();
    assert.ok((await waiting.response) instanceof Error, "the connection was cut");
    waiting.finish(1); // so that its timer is cleared
    assert.deepEqual(waiting.stages(), ["invocation"]);
  });

  test("events hold no endpoint, query, header or address", async () => {
    const reader = { ...CANARIES, "user-agent": "Mozilla/5.0 (compatible; Claude-User/1.0; +canary-agent)" };
    await send(server.url, PAGE_PATH, reader);
    await send(server.url, PAGE_PATH, CLAUDE);
    const page = await send(server.url, PAGE_PATH, CHATGPT);
    assert.ok(page.body.includes(server.url + ENDPOINT));
    await send(server.url, IN_STOCK, reader);
    await send(server.url, `${ENDPOINT}?sku=canary-sku&store=north&email=canary@example.com`, reader);
    server.recordConversion();
    await server.close(); // also finishes writing the file

    const text = readFileSync(eventsFile, "utf8");
    const events = text.trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(({ stage }) => stage).filter(Boolean).sort(), [
      "conversion", "exposure", "exposure", "invocation", "invocation", "outcome", "outcome",
    ]);
    for (const event of events) assert.deepEqual(validateAnalyticsEvent(event), { ok: true });
    for (const secret of ["canary", "203.0.113.77", "127.0.0.1", ENDPOINT, "availability", "sku", "desk", "north", "?", "http", "Mozilla", "/1.0"]) {
      assert.ok(!text.includes(secret), `the events contain ${secret}`);
    }
    if (process.platform !== "win32") assert.equal(statSync(eventsFile).mode & 0o777, 0o600);
  });
});

// ---------------------------------------------------------------------------

describe("the command line", () => {
  /** Runs server.mjs until it listens, calls `use` with its address, and stops it. */
  async function withServer(args, use) {
    const child = spawn(process.execPath, [SERVER, "--port", "0", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "" };
    const exited = once(child, "close");
    try {
      const url = await new Promise((resolve, reject) => {
        child.stdout.on("data", chunk => { output.stdout += chunk; });
        child.stderr.on("data", chunk => {
          output.stderr += chunk;
          const found = /^Listening on (http:\/\/127\.0\.0\.1:\d+)\/products$/m.exec(output.stderr);
          if (found) resolve(found[1]);
        });
        exited.then(() => reject(new Error(`the server stopped: ${output.stderr}`)));
      });
      await use(url, child);
    } finally {
      child.kill("SIGTERM");
    }
    const [code, signal] = await exited;
    return { ...output, code, signal };
  }

  test("--events appends NDJSON to the file, and nothing is logged", async () => {
    const file = join(work, "cli.ndjson");
    writeFileSync(file, '{"kept":true}\n');
    const { stdout, stderr, code } = await withServer(["--events", file], async url => {
      await send(url, PAGE_PATH, CLAUDE);
      await send(url, SOLD_OUT, CLAUDE);
    });
    assert.equal(stdout, "");
    assert.equal(stderr.trimEnd().split("\n").length, 1, "stderr has the address only");
    if (process.platform !== "win32") assert.equal(code, 0);
    const [kept, ...events] = readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(kept, { kept: true });
    assert.equal(events.length, 4);
  });

  test("without --events, stdout is ready for marque report", async () => {
    const { stdout } = await withServer(["--fail-lookups"], async url => {
      assert.equal((await send(url, IN_STOCK, CLAUDE)).status, 503);
    });
    assert.deepEqual(stdout.trimEnd().split("\n").map(line => JSON.parse(line).outcome), [null, "error"]);
  });

  test("a closed stdout loses events and nothing else", async () => {
    const { stderr } = await withServer([], async (url, child) => {
      child.stdout.destroy();
      for (let i = 0; i < 5; i++) {
        assert.equal((await send(url, IN_STOCK, CLAUDE)).status, 200, `request ${i}`);
        await sleep(20); // a broken pipe is reported after the write
      }
    });
    assert.equal(stderr.split("events_write_failed").length - 1, 1, stderr);
    assert.equal(stderr.trimEnd().split("\n").length, 2, stderr);
  });

  test("a closed stderr doesn't stop the server either", async () => {
    await withServer([], async (url, child) => {
      child.stdout.destroy();
      child.stderr.destroy();
      for (let i = 0; i < 5; i++) {
        assert.equal((await send(url, IN_STOCK, CLAUDE)).status, 200, `request ${i}`);
        await sleep(20);
      }
    });
  });

  test("bad arguments are a usage error, and a file that cannot be opened stops the start", () => {
    const run = (...args) => spawnSync(process.execPath, [SERVER, ...args], { encoding: "utf8", timeout: 10_000 });
    for (const args of [["--port", "65536"], ["--port", "-1"], ["--port", "x"], ["--events", ""], ["--host", "0.0.0.0"], ["extra"]]) {
      const { status, stderr } = run(...args);
      assert.equal(status, 5, args.join(" "));
      assert.match(stderr, /^Usage:$/m);
    }
    assert.equal(run("--help").status, 0);
    const { status, stderr } = run("--port", "0", "--events", join(work, "missing", "events.ndjson"));
    assert.deepEqual([status, stderr], [4, "Could not start: ENOENT\n"]);
  });
});

// ---------------------------------------------------------------------------

describe("the walkthrough", () => {
  const report = (input, ...args) => spawnSync(process.execPath, [CLI, "report", ...args], { encoding: "utf8", input });

  test("marque report keeps readers and action stages apart", async () => {
    const { ndjson } = await runDemo();
    const { status, stdout } = report(ndjson, "--environment", "test", "--json");
    assert.equal(status, 0);
    const { input, totals, actions } = JSON.parse(stdout);
    assert.deepEqual([input.invalidLines, input.excludedByEnvironment], [0, 0]);
    assert.deepEqual([totals.compact, totals.original, totals.errors], [2, 0, 0], "action events are no reader responses");
    assert.deepEqual(actions.totals.stages, { exposure: 2, invocation: 4, outcome: 4, conversion: 1 });
    assert.deepEqual(actions.totals.outcomes, { success: 2, unavailable: 1, invalid: 1, error: 0 });
    assert.deepEqual(actions.byAction.map(({ action }) => action), [ACTION_ID]);
    assert.ok(!stdout.includes(ENDPOINT));
  });

  test("its events never enter a production report by accident", async () => {
    const { ndjson } = await runDemo();
    const { input, totals } = JSON.parse(report(ndjson, "--json").stdout);
    assert.deepEqual([totals.compact, input.excludedByEnvironment], [0, ndjson.trimEnd().split("\n").length]);
  });

  test("a reader that closes the pipe early gets no crash", async () => {
    const child = spawn(process.execPath, [DEMO], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdout.once("data", () => child.stdout.destroy());
    const [code] = await once(child, "close");
    assert.deepEqual([code, stderr], [0, ""]);
  });

  test("one command prints every step and both summaries", () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [DEMO], { encoding: "utf8", cwd: work, timeout: 60_000 });
    assert.deepEqual([status, stderr], [0, ""]);
    for (const text of [
      /^ {2}Compact HTML pass: .* action kept$/m, /^ {2}Markdown +pass: .* action kept$/m,
      /^ {2}compact +2$/m, /^ {2}stages +exposure 2, invocation 4, outcome 4, conversion 1$/m,
    ]) assert.match(stdout, text);
  });
});
