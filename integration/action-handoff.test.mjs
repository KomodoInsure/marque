// A buyer handoff from end to end: an AI reader reads a page through the AWS adapter, finds the site's configured
// lookup in it and calls that itself. The answer links to an ordinary page of the site, where a person confirms in a
// browser. Only the site can say that it worked, and it says so once.
//
// Offline, with no port, browser or cloud. The CloudFront function, the Lambda handler, core and analytics are the
// real ones, in the AWS adapter's own CloudFront simulator. The shop is fixtures/action-handoff-site.mjs, and
// openBrowser() below stands in for the browser. ACTION_HANDOFF.md is the guide to the same checks on a real site.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { canonicalQuery, createCloudFrontCacheSimulator, ENROLLED_DEFAULT_BEHAVIOR_POLICY } from "../adapters/aws/cloudfront.fixtures.mjs";
import { createHandler } from "../adapters/aws/handler.mjs";
import { assertValidLambdaUrlV2Response, createOacSignedEvent } from "../adapters/aws/lambda-url-v2.fixtures.mjs";
import { ACTION_EVENT_SCHEMA, validateActionEvent } from "../analytics/index.mjs";
import { compareActionContracts, extractActions, parseMarkdownActions } from "../core/actions.mjs";
import { decodeAttribute, parseTag } from "../core/html.mjs";
import { ALIAS, CONFIRM, createHandoffSite, LOOKUP, PAGE, PRODUCTS_HTML } from "./fixtures/action-handoff-site.mjs";
import { NON_READER_USER_AGENTS, USER_AGENTS } from "./fixtures/cases.mjs";

const ACTIONS = JSON.parse(readFileSync(new URL("../examples/configured-actions/actions.json", import.meta.url), "utf8"));
const SITE = "https://shop.example";
const BACKEND = "https://backend.shop.example"; // private, and must never be shown to anyone
const READER = USER_AGENTS.readers["Claude-User"];
const FORMATS = { html: "text/html", markdown: "text/markdown" };
const DESK = { sku: "desk", store: "north" };
const CONFIRM_DESK = `${SITE}${CONFIRM}?sku=desk&store=north`;

/**
 * Run every read through the viewer-request function, including the lookup and confirmation page.
 * The shop handles confirmation POSTs directly. The simulator does not forward request bodies.
 */
function openShop(options = {}) {
  const [marqueEvents, siteEvents, marqueFetches] = [[], [], []];
  const site = createHandoffSite({ siteOrigin: SITE, onEvent: (event) => { siteEvents.push(event); }, ...options });
  const lambda = createHandler({
    originBaseUrl: BACKEND, siteOrigin: SITE, paths: [PAGE], actions: ACTIONS, markdown: true,
    actionIds: { [LOOKUP]: ALIAS }, analytics: { environment: "test", onEvent: (event) => { marqueEvents.push(event); } },
    fetch: (url, init) => { marqueFetches.push(`${init?.method ?? "GET"} ${url}`); return site(new Request(url, init)); },
  });
  const flat = (headers) => Object.fromEntries(Object.entries(headers).map(([name, { value }]) => [name, value]));
  const edge = createCloudFrontCacheSimulator({
    behaviorPolicy: ENROLLED_DEFAULT_BEHAVIOR_POLICY,
    routerConfig: { publicPaths: [PAGE] },
    lambdaOrigin: {
      async handler({ uri, headers }) {
        const result = assertValidLambdaUrlV2Response(await lambda(createOacSignedEvent({ rawPath: uri, headers: flat(headers) })));
        return { status: result.statusCode, headers: result.headers, body: result.body };
      },
    },
    defaultOrigin: {
      async handler({ method, uri, querystring, headers }) {
        const query = canonicalQuery(querystring);
        const response = await site(new Request(BACKEND + uri + (query ? "?" + query : ""), { method, headers: flat(headers) }));
        return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
      },
    },
  });

  async function request(url, { method = "GET", headers = {}, body } = {}) {
    const { origin, pathname, search } = new URL(url);
    assert.equal(origin, SITE, "nobody is sent anywhere but the public site");
    if (method === "POST") return site(new Request(BACKEND + pathname + search, { method, headers, body }));
    const { response, selectedOriginId } = await edge.request({ method, uri: pathname + search, headers, userAgent: null });
    if (pathname !== PAGE) assert.equal(selectedOriginId, edge.origins.site.id, "only the shop handles the lookup and confirmation");
    return new Response(method === "HEAD" ? null : response.body, { status: response.status, headers: response.headers });
  }
  const actionEvents = () => [...marqueEvents, ...siteEvents].filter(({ schema }) => schema === ACTION_EVENT_SCHEMA);
  /** How many events there are of each stage. */
  const counts = () => Object.fromEntries(["exposure", "invocation", "outcome", "conversion"].map((stage) => [stage, actionEvents().filter((event) => event.stage === stage).length]));
  return { request, marqueEvents, siteEvents, marqueFetches, actionEvents, counts };
}

const NOTHING = { exposure: 0, invocation: 0, outcome: 0, conversion: 0 };
const askAs = (shop, userAgent, accept = "*/*") => (url) => shop.request(url, { headers: { "user-agent": userAgent, accept } });

/** The action that a reader finds in the page it is served, read back with core's own parsers. */
async function discover(shop, format) {
  const response = await askAs(shop, READER, FORMATS[format])(SITE + PAGE);
  assert.match(response.headers.get("content-type"), new RegExp(`^${FORMATS[format]}`));
  const body = await response.text();
  assert.ok(body.length < PRODUCTS_HTML.length && !body.includes(BACKEND), format);
  const actions = format === "html" ? extractActions(body, { url: SITE + PAGE }).actions : parseMarkdownActions(body);
  assert.equal(actions.length, 1, format);
  return actions[0];
}

/** What a reader does with an action: fill in values that it allows, and send a GET. */
function lookUp(shop, action, values) {
  assert.equal(action.method, "GET");
  for (const { name, options } of action.fields) assert.ok(options.some(({ value }) => value === values[name]), `${name} allows ${values[name]}`);
  return askAs(shop, READER)(`${action.endpoint}?${new URLSearchParams(values)}`);
}

/** The controls of the page's one form, or null: `{ action, method, controls: [{ name, value, type, required, checked }] }`. */
function readForm(html) {
  let form = null;
  for (let i = html.indexOf("<"); i !== -1; i = html.indexOf("<", i + 1)) {
    const tag = parseTag(html, i);
    if (!tag || tag.end) continue;
    const get = (name) => decodeAttribute(tag.attrs.get(name) ?? "");
    if (tag.name === "form") form = { action: get("action"), method: get("method"), controls: [] };
    if (tag.name === "input") form.controls.push({ name: get("name"), value: get("value"), type: get("type"), required: tag.attrs.has("required"), checked: tag.attrs.has("checked") });
  }
  return form;
}

/** Only what this path needs of a browser: open a page, tick boxes, and send the page's own form as it is. */
function openBrowser(shop) {
  const headers = {
    "user-agent": USER_AGENTS.browsers.Chrome, accept: "text/html,application/xhtml+xml,*/*;q=0.8", "upgrade-insecure-requests": "1",
    "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1",
  };
  async function load(url, init) {
    const response = await shop.request(url, { ...init, headers: { ...headers, ...init?.headers } });
    const html = await response.text();
    return { url, status: response.status, headers: response.headers, html, form: readForm(html) };
  }
  return {
    open: (url) => load(url),
    /** The body that Confirm would send, or null when a required box is not ticked and a browser sends nothing. */
    fillIn({ form }, { tick = [] } = {}) {
      const isOn = ({ name, type, checked }) => type !== "checkbox" || checked || tick.includes(name);
      if (form.controls.some((control) => control.required && !isOn(control))) return null;
      return new URLSearchParams(form.controls.filter(isOn).map(({ name, value }) => [name, value])).toString();
    },
    send: ({ url, form }, body) => load(new URL(form.action, url).href, {
      method: form.method.toUpperCase(), body, headers: { origin: SITE, "content-type": "application/x-www-form-urlencoded" },
    }),
  };
}

/** A person's browser on the page that asks, with the body that ticking the box and pressing Confirm sends. */
async function readyToConfirm(shop) {
  const browser = openBrowser(shop);
  const page = await browser.open(CONFIRM_DESK);
  return { browser, page, body: browser.fillIn(page, { tick: ["consent"] }) };
}

/** A booking system that keeps what it was asked, and gives `answers` in turn. An Error is thrown. */
function bookings(...answers) {
  const asked = [];
  const placeHold = async (hold) => {
    asked.push(hold);
    const answer = answers.length > 1 ? answers.shift() : answers[0] ?? "held";
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { asked, placeHold };
}

const networkCalls = [];
const { fetch: realFetch } = globalThis;
before(() => { globalThis.fetch = async (input) => { networkCalls.push(String(input?.url ?? input)); throw new Error("unexpected network call"); }; });
after(() => { globalThis.fetch = realFetch; assert.deepEqual(networkCalls, []); });

describe("the whole path", () => {
  for (const format of Object.keys(FORMATS)) {
    test(`${format}: read, look up, open the link, confirm`, async () => {
      const { asked, placeHold } = bookings();
      const shop = openShop({ placeHold });

      // 1. The reader reads the page. Marque counts that the action was shown, and calls nothing but the page.
      const action = await discover(shop, format);
      assert.deepEqual([action.endpoint, action.fields.map(({ name }) => name).sort()], [SITE + LOOKUP, ["sku", "store"]]);
      assert.deepEqual(shop.marqueFetches, [`GET ${BACKEND}${PAGE}`]);
      assert.deepEqual(shop.counts(), { ...NOTHING, exposure: 1 });

      // 2. The reader calls the lookup itself. The answer has a link on the same site.
      const answer = await (await lookUp(shop, action, DESK)).json();
      assert.deepEqual([answer.status, answer.continueUrl], ["available", CONFIRM_DESK]);
      const lookedUp = { ...NOTHING, exposure: 1, invocation: 1, outcome: 1 };
      assert.deepEqual(shop.counts(), lookedUp);

      // 3. The person opens the link: an ordinary page, with nothing agreed in advance.
      const browser = openBrowser(shop);
      const page = await browser.open(answer.continueUrl);
      assert.equal(page.status, 200);
      assert.equal(page.form.controls.find(({ name }) => name === "consent").checked, false);
      assert.deepEqual([asked, shop.counts()], [[], lookedUp]);

      // 4. The person ticks the box and confirms. The shop places one hold, and then counts one conversion.
      const done = await browser.send(page, browser.fillIn(page, { tick: ["consent"] }));
      assert.deepEqual([done.status, done.html.includes("Held for you")], [200, true]);
      assert.deepEqual(asked.map(({ sku, store }) => ({ sku, store })), [DESK]);
      assert.deepEqual(shop.counts(), { ...lookedUp, conversion: 1 });
      assert.equal(shop.marqueFetches.length, 1, "Marque had no part in steps 2 to 4");
    });
  }

  test("compact HTML and Markdown describe the same lookup", async () => {
    const shop = openShop();
    assert.equal(compareActionContracts(await discover(shop, "html"), await discover(shop, "markdown")), null);
  });
});

test("reading never converts, whoever reads and however often", async () => {
  const { asked, placeHold } = bookings();
  const shop = openShop({ placeHold });
  const { body } = await readyToConfirm(shop);
  const urls = [PAGE, `${LOOKUP}?sku=desk&store=north`, `${CONFIRM}?sku=desk&store=north`, `${CONFIRM}?${body}`, `${CONFIRM}?sku=desk&store=north&consent=yes`];
  for (const userAgent of [...Object.values(USER_AGENTS.readers), ...Object.values(NON_READER_USER_AGENTS)]) {
    for (const url of urls) {
      for (const method of ["GET", "HEAD", "GET"]) await shop.request(SITE + url, { method, headers: { "user-agent": userAgent, accept: "text/markdown" } });
    }
  }
  assert.ok(shop.counts().invocation > 0, "control: the lookups were counted");
  assert.deepEqual([asked, shop.counts().conversion], [[], 0]);
});

test("Marque does not offer the confirmation as an action, and does not touch its page", async () => {
  const shop = openShop();
  const response = await askAs(shop, READER, "text/markdown")(CONFIRM_DESK);
  const html = await response.text();
  assert.match(response.headers.get("content-type"), /^text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/, "no other site can put its own page over the button");
  const { actions, rejected } = extractActions(html, { url: CONFIRM_DESK });
  assert.deepEqual([actions, rejected.map(({ reason }) => reason)], [[], ["unsupported_method"]]);
  assert.deepEqual([shop.marqueFetches, shop.counts()], [[], NOTHING]);
});

test("refusing: without the ticked box, or on Back to products, nothing is held", async () => {
  const { asked, placeHold } = bookings();
  const shop = openShop({ placeHold });
  const { browser, page, body } = await readyToConfirm(shop);
  assert.equal(browser.fillIn(page), null, "the browser itself sends nothing");
  for (const consent of [null, "", "no"]) { // so ask the shop without a browser's help
    const forged = new URLSearchParams(body);
    if (consent === null) forged.delete("consent"); else forged.set("consent", consent);
    const again = await browser.send(page, forged.toString());
    assert.deepEqual([again.status, again.form.controls.find(({ name }) => name === "consent").checked], [422, false]);
  }
  const [, back] = /<a href="([^"]+)">Back to products<\/a>/.exec(page.html);
  assert.equal((await browser.open(new URL(back, page.url).href)).html, PRODUCTS_HTML);
  assert.deepEqual([asked, shop.counts()], [[], NOTHING]);
});

test("a lookup without a result gives no link, and its page has nothing to confirm", async () => {
  const broken = () => { throw new Error("stock system is down"); };
  for (const [query, status, answer, outcome, pageStatus, options] of [
    ["sku=desk&store=south", 200, "unavailable", "unavailable", 409],
    ["sku=desk", 400, "invalid", "invalid", 400],
    ["sku=lamp&store=north", 400, "invalid", "invalid", 400],
    ["sku=constructor&store=name", 400, "invalid", "invalid", 400],
    ["sku=desk&store=north&store=south", 400, "invalid", "invalid", 400],
    ["sku=desk&store=north&next=https://evil.example", 400, "invalid", "invalid", 400],
    ["sku=desk&store=north", 503, "error", "error", 503, { countStock: broken }],
  ]) {
    const { asked, placeHold } = bookings();
    const shop = openShop({ placeHold, ...options });
    const response = await askAs(shop, READER)(`${SITE}${LOOKUP}?${query}`);
    assert.deepEqual([response.status, await response.json()], [status, { status: answer }], query);
    assert.deepEqual(shop.siteEvents.map((event) => [event.stage, event.outcome]), [["invocation", null], ["outcome", outcome]], query);
    const page = await openBrowser(shop).open(`${SITE}${CONFIRM}?${query}`);
    assert.deepEqual([page.status, page.form], [pageStatus, null], query);
    assert.deepEqual([asked, shop.counts().conversion], [[], 0], query);
  }
});

test("a confirmation that did not come from this page and this item is refused", async () => {
  const { asked, placeHold } = bookings();
  const shop = openShop({ placeHold });
  const { body } = await readyToConfirm(shop);
  const change = (name, value) => { const form = new URLSearchParams(body); form.set(name, value); return form.toString(); };
  const post = (sent, headers, path = CONFIRM) => shop.request(SITE + path, {
    method: "POST", body: sent, headers: { origin: SITE, "content-type": "application/x-www-form-urlencoded", ...headers },
  });
  for (const [label, response, status] of [
    ["another site", post(body, { origin: "https://evil.example" }), 403],
    ["a page without an origin", post(body, { origin: "null" }), 403],
    ["another content type", post(body, { "content-type": "text/plain" }), 415],
    ["another product", post(change("sku", "chair")), 400],
    ["no key", post("sku=desk&store=north&consent=yes"), 400],
    ["the lookup's address", post(body, {}, LOOKUP), 405],
  ]) assert.equal((await response).status, status, label);
  assert.deepEqual([asked, shop.counts()], [[], NOTHING]);
  assert.equal((await post(body)).status, 200, "control: unchanged, it works");
});

test("a key that is not exactly as the shop wrote it is refused, and never shown or used", async () => {
  const { asked, placeHold } = bookings();
  const shop = openShop({ placeHold });
  const { browser, page, body } = await readyToConfirm(shop);
  const key = new URLSearchParams(body).get("key");
  assert.equal((await browser.send(page, body)).status, 200, "control: the exact key works");
  for (const bad of ["", "made.up", `${key}.x`, `${key}.`, `${key}0`, key.slice(0, -1), key.toUpperCase(), ` ${key}`, `${key}\n`, `${key}"><b>`]) {
    for (const consent of ["yes", ""]) { // without consent, the shop shows a good key again
      const { status, html } = await browser.send(page, new URLSearchParams({ ...DESK, key: bad, consent }).toString());
      assert.deepEqual([status, html.includes("name=\"key\""), html.includes(key)], [400, false, false], JSON.stringify(bad));
    }
  }
  assert.deepEqual([asked.length, shop.counts().conversion], [1, 1], "no variant of a used key is a second hold");
});

test("a lost booking reply offers the same confirmation and recovers a single hold", async () => {
  const booked = new Set();
  const shop = openShop({ async placeHold({ key }) {
    if (booked.has(key)) return "held";
    booked.add(key);
    throw new Error("reply lost after booking");
  } });
  const { browser, page, body } = await readyToConfirm(shop);
  assert.match(page.html, /desk costs \$240.*hold costs \$0 including fees/);
  assert.match(page.html, /safe to resend this same form/);
  const retry = await browser.send(page, body);
  assert.equal(retry.status, 502);
  assert.equal(retry.headers.get("cache-control"), "no-store");
  assert.match(retry.html, /could not confirm whether your hold went through/);
  assert.equal(shop.counts().conversion, 0);
  assert.equal(browser.fillIn(retry), null, "the person must confirm again");
  const repeated = browser.fillIn(retry, { tick: ["consent"] });
  assert.equal(repeated, body);
  assert.equal((await browser.send(retry, repeated)).status, 200);
  assert.equal((await browser.send(page, body)).status, 200);
  assert.deepEqual([booked.size, shop.counts().conversion], [1, 1]);
});

test("only the booking system's own yes counts, and then a retry works once", async () => {
  const { asked, placeHold } = bookings("unavailable", new Error("booking system is down"), "held");
  const shop = openShop({ placeHold });
  const { browser, page, body } = await readyToConfirm(shop);
  for (const [status, conversion] of [[409, 0], [502, 0], [200, 1], [200, 1]]) {
    assert.equal((await browser.send(page, body)).status, status);
    assert.equal(shop.counts().conversion, conversion);
  }
  assert.equal(asked.length, 3, "after the yes, it is not asked again");
  assert.equal(new Set(asked.map(({ key }) => key)).size, 1, "each try has the same key, so the booking system can recognize it");
});

test("a double click, a reload and a replay are one hold and one conversion", async () => {
  let answer;
  const asked = [];
  const shop = openShop({ placeHold: (hold) => { asked.push(hold); return new Promise((resolve) => { answer = () => resolve("held"); }); } });
  const { browser, page, body } = await readyToConfirm(shop);
  const clicks = [browser.send(page, body), browser.send(page, body)];
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([asked.length, shop.counts().conversion], [1, 0], "nothing is counted while the answer is open");
  answer();
  const pages = [...await Promise.all(clicks), await browser.send(page, body), await browser.send(page, body)];
  assert.deepEqual(pages.map(({ status, html }) => [status, html.includes("Held for you")]), Array(4).fill([200, true]));
  assert.deepEqual([asked.length, shop.counts().conversion], [1, 1]);
});

test("control: a browser gets the shop's own page, without the action and uncounted", async () => {
  const shop = openShop();
  const page = await openBrowser(shop).open(SITE + PAGE);
  assert.deepEqual([page.status, page.html, page.headers.get("cache-control")], [200, PRODUCTS_HTML, "public, max-age=300"]);
  assert.deepEqual([shop.marqueFetches, shop.marqueEvents, shop.siteEvents], [[], [], []]);
});

describe("analytics", () => {
  test("each stage is counted on its own", async () => {
    const readOnly = openShop();
    await discover(readOnly, "html");
    assert.deepEqual(readOnly.counts(), { ...NOTHING, exposure: 1 });

    const direct = openShop(); // someone who has the link, and no reader before them
    const { browser, page, body } = await readyToConfirm(direct);
    await browser.send(page, body);
    assert.deepEqual(direct.counts(), { ...NOTHING, conversion: 1 }, "a conversion does not mean that a reader came first");
  });

  test("Marque records exposures and the shop the rest, with nothing about the person or the item", async () => {
    const shop = openShop();
    const action = await discover(shop, "markdown");
    const { continueUrl } = await (await lookUp(shop, action, DESK)).json();
    const browser = openBrowser(shop);
    const page = await browser.open(continueUrl);
    await browser.send(page, browser.fillIn(page, { tick: ["consent"] }));

    const events = shop.actionEvents();
    for (const event of events) assert.deepEqual(validateActionEvent(event), { ok: true });
    assert.deepEqual(events.map(({ adapter, stage, reader, format, outcome }) => [adapter, stage, reader, format, outcome]), [
      ["aws", "exposure", "Claude-User", "markdown", null],
      ["custom", "invocation", "Claude-User", null, null],
      ["custom", "outcome", "Claude-User", null, "success"],
      ["custom", "conversion", null, null, null], // never the reader: the shop cannot know
    ]);
    const { value: key } = page.form.controls.find(({ name }) => name === "key");
    const text = JSON.stringify([shop.marqueEvents, shop.siteEvents]);
    for (const secret of ["desk", "north", key, LOOKUP, CONFIRM, "://", "Mozilla", "consent"]) assert.ok(!text.includes(secret), secret);
  });

  test("a hold does not depend on analytics", async () => {
    const { asked, placeHold } = bookings();
    const shop = openShop({ placeHold, onEvent: () => { throw new Error("analytics is down"); } });
    const { browser, page, body } = await readyToConfirm(shop);
    assert.equal((await browser.send(page, body)).status, 200);
    assert.equal(asked.length, 1);
  });
});
