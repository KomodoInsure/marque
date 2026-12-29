// Response-header diagnostics, --verbose and review guidance for `marque check`.
//
// Offline only: in-memory Responses from an injected fetch(), temp files and one
// loopback 127.0.0.1:0 server. Temp files and the server are removed afterwards.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CDN_CACHE_HEADERS } from "../core/policy.mjs";
import { EXIT_CODES, HELP, runCheck } from "../cli/check.mjs";
import { extractSafeHeaders } from "../cli/headers.mjs";

const TARGET = "https://kestrel.example/pricing";
const TEXT = `<h1>Pricing</h1><p>The team plan costs $15 per seat per month, billed annually. Every plan includes audit
logs, single sign-on and priority support, and you can cancel at any time.</p>`;
const page = ({ css = "", body = "", text = TEXT } = {}) => `<!doctype html><html lang="en"><head><title>Kestrel pricing</title>
<style>body{font:16px sans-serif}${css}</style><script src="/app.js"></script></head><body><main>${text}${body}</main></body></html>`;
const PAGE = page();
const PUBLIC = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };

// Top-level await, not before(): Node 22.0.0 starts tests before an async root hook settles.
const dir = await mkdtemp(join(tmpdir(), "marque-check-headers-"));
let fileN = 0;
after(() => rm(dir, { recursive: true, force: true }));

async function run(args, fetch) {
  let out = "";
  let err = "";
  const io = { fetch, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } };
  const code = await runCheck(["check", ...args], io);
  return { code, out, err, report: args.includes("--json") ? JSON.parse(out) : null };
}

/** Run against one in-memory response, or an Error the fetch rejects with. */
const runUrl = (response, args = ["--json"], url = TARGET) =>
  run([url, ...args], async () => {
    if (response instanceof Error) throw response;
    return response;
  });

async function runFile(html, args) {
  const path = join(dir, `page-${++fileN}.html`);
  await writeFile(path, html);
  return run(["--file", path, ...args]);
}

/** A body that counts reads: with highWaterMark 0, pull() only runs on a real read. */
function countingBody(onPull = () => assert.fail("body must not be read")) {
  const body = { pulls: 0 };
  const pull = controller => onPull(controller, ++body.pulls);
  body.stream = new ReadableStream({ pull }, { highWaterMark: 0 });
  return body;
}

describe("extractSafeHeaders", () => {
  const safe = (name, value) => extractSafeHeaders(new Headers([[name, value]]))[name];

  const CASES = {
    "content-type": [
      ['Text/HTML; Charset="UTF8"', "text/html; charset=utf-8"],
      ["text/html; charset=ascii", "text/html; charset=us-ascii"],
      ["text/html; x=secret", "text/html"],
      ["text/html; charset=secret", "text/html; charset=unsupported"],
      ["application/json; profile=secret", "application/json"],
      ["text/x-component", "text/x-component"],
      ["multipart/form-data; boundary=secret", "other"],
      ["", "other"],
    ],
    "content-encoding": [
      ["X-GZIP , br", "gzip, br"],
      ["gzip, secret1, secret2", "gzip, other"],
      ["gzip, br, zstd, identity", "gzip, br, zstd, identity"],
      ["gzip, br, zstd, identity, compress", "gzip, br, zstd, identity, other"],
      ["", "other"],
    ],
    "content-length": [
      ["000123", "123"],
      ...["-1", "1.5", "1e3", "12, 12", "secret", "9".repeat(16), ""].map(v => [v, "malformed"]),
    ],
    vary: [
      ["*", "*"],
      ["Accept-Encoding, *", "*"],
      ["RSC, Next-Router-State-Tree, Next-Url, rsc", "rsc, next-router-state-tree, next-url"],
      ["X-Secret-A, Accept, X-Secret-B", "accept, other"],
      ["", "empty"],
    ],
    age: [["0042", "42"], ["3153600001", "malformed"], ["-5", "malformed"], ["12s", "malformed"]],
    "cf-cache-status": [["dynamic", "DYNAMIC"], ["PRERENDER", "other"]],
    "x-vercel-cache": [["prerender", "PRERENDER"], ["SKIP", "other"]],
    "x-nextjs-cache": [["skip", "SKIP"], ["DYNAMIC", "other"]],
    "x-cache": [
      ["REFRESHHIT from CloudFront", "RefreshHit from cloudfront"],
      ["hit, MISS", "HIT, MISS"],
      ["HIT, HIT, HIT, HIT, HIT", "other"],
      ["MISS from ip-10-0-0-1.internal", "other"],
    ],
    "x-cache-hits": [["0, 012", "0, 12"], ["1,2,3,4,5", "other"], ["1, secret", "other"]],
  };
  const CACHE_CASES = [
    ["Public,S-MaxAge=0060 , stale-while-revalidate=86400", "public, s-maxage=60, stale-while-revalidate=86400"],
    ['max-age="300", max-stale', "max-age=300, max-stale"],
    ['private="x-secret", no-cache="Set-Cookie, X-Secret", private', "private, no-cache"],
    ['private="a\\", max-age=1, \\\\", no-store', "private, no-store"],
    ['community="secret, private", public, x-tenant=42', "public, other"],
    ["public, max-age=secret", "public, other"],
    ["max-age=3153600001", "other"],
    ['public, private="secret', "malformed"],
    ["", "empty"],
  ];
  for (const name of ["cache-control", ...CDN_CACHE_HEADERS]) CASES[name] = CACHE_CASES;

  for (const [name, rows] of Object.entries(CASES)) {
    test(name, () => {
      for (const [raw, expected] of rows) assert.equal(safe(name, raw), expected, JSON.stringify(raw));
    });
  }

  test("an ordinary compressed page stays readable, in a fixed order", () => {
    const headers = new Headers({
      Vary: "Accept-Encoding, Accept",
      "Cache-Control": "public, max-age=0, must-revalidate",
      "Content-Length": "45799",
      "Content-Encoding": "br",
      "Content-Type": "text/html",
      "X-Unknown": "secret",
    });
    assert.deepEqual(Object.entries(extractSafeHeaders(headers)), [
      ["content-type", "text/html"],
      ["content-encoding", "br"],
      ["content-length", "45799"],
      ["cache-control", "public, max-age=0, must-revalidate"],
      ["vary", "accept-encoding, accept"],
    ]);
    assert.equal(extractSafeHeaders(undefined), null);
  });

  test("cookies and signatures are marked present without reading the value", () => {
    const names = ["set-cookie", "signature", "signature-input"];
    const get = name => (names.includes(name) ? assert.fail(`${name} was read`) : null);
    const expected = Object.fromEntries(names.map(name => [name, "present"]));
    assert.deepEqual(extractSafeHeaders({ has: name => names.includes(name), get }), expected);
  });

  test("long lists lose whole entries, never part of one, and say so", () => {
    const ages = Array.from({ length: 30 }, (_, i) => `stale-while-revalidate=${3_000_000_000 + i}`);
    const value = safe("cache-control", ages.join(", "));
    const kept = value.split(", ");
    assert.ok(value.length <= 200);
    assert.equal(kept.pop(), "other");
    assert.deepEqual(kept, ages.slice(0, kept.length));
    assert.equal(safe("cache-control", ages.map((_, i) => `max-age=${i}`).join()).split(", ").length, 13);
  });
});

describe("no upstream value leaks into any report", () => {
  const EXCLUDED =
    "location link etag last-modified server x-powered-by x-request-id cf-ray x-amz-cf-id x-amz-request-id x-vercel-id via x-forwarded-for x-canary-header";
  const UNRECOGNIZED = "content-encoding age cf-cache-status x-vercel-cache x-nextjs-cache x-cache-hits";
  const ELIGIBLE = {
    ...Object.fromEntries(`${EXCLUDED} ${UNRECOGNIZED}`.split(" ").map(name => [name, `https://canary.example/${name}?canary`])),
    "content-type": "text/html; boundary=canary",
    "cache-control": 'public, community="canary", max-age=canary',
    vary: "X-Canary, Accept",
    "x-cache": "MISS from canary.internal",
  };
  const BLOCKED = {
    ...ELIGIBLE,
    "content-type": "text/html; charset=canary",
    "content-length": "canary",
    "cache-control": 'private="x-canary"',
    "cdn-cache-control": 'public, private="canary',
    "set-cookie": "sid=canary",
    signature: "sig1=:canary:",
    "signature-input": 'sig1=("canary")',
  };
  for (const [label, status, headers, verdict] of [
    ["optimized", 200, ELIGIBLE, "pass"],
    ["bypass", 200, BLOCKED, "bypass"],
    ["redirect", 302, BLOCKED, "bypass"],
    ["declared too large", 200, { ...ELIGIBLE, "content-length": "99999999" }, "error"],
    ["simulated file", 200, BLOCKED, "bypass"],
  ]) {
    test(label, async () => {
      const simulated = ["--public", ...Object.entries(headers).flatMap(([name, value]) => ["--header", `${name}: ${value}`])];
      for (const format of ["--json", "--verbose", null]) {
        const args = format ? [format] : [];
        const { code, out, err, report } =
          label === "simulated file"
            ? await runFile(PAGE, [...simulated, ...args])
            : await runUrl(new Response(PAGE, { status, statusText: "canary", headers }), args);
        assert.equal(code, EXIT_CODES[verdict]);
        // simulatedHeaders lists the operator's own --header names, never values.
        const text = report ? JSON.stringify({ ...report, simulatedHeaders: [] }) : out.replace(/simulated: [^)]*\)/, "");
        assert.doesNotMatch(text + err, /canary/i, format ?? "human");
        if (report) for (const name of EXCLUDED.split(" ")) assert.ok(!(name in report.responseHeaders), name);
      }
    });
  }
});

describe("publisher questions are independent of transformation safety", () => {
  const fixture = body => page({ text: "<h1>Shop</h1><p>Find supplies for commercial projects in any state.</p>", body });
  const inspect = (body, args = ["--json"]) => runUrl(new Response(fixture(body), { headers: PUBLIC }), args);
  const ask = async (body, expected) => {
    const { report, code } = await inspect(body);
    assert.equal(code, EXIT_CODES.pass);
    assert.deepEqual(report.questions?.map(q => q.code) ?? [], expected);
    assert.ok(!JSON.stringify(report.questions ?? []).includes("CANARY"));
  };
  const form = text => `<form method="post" action="/submit"><p>${text}</p><button>Submit</button></form>`;

  test("totals, mandatory charges and recovery are three different questions", async () => {
    const order = form("Place order. Freight is added when the order is placed. CANARY");
    await ask(order, ["order_total", "mandatory_charges", "safe_retry"]);
    await ask(order + "<p>Sending the same request ID again returns the original order.</p>", ["order_total", "mandatory_charges"]);
    await ask(form("Order now. Review your total before submitting. It is safe to retry with the same ID."), []);
    const { out } = await inspect(order, []);
    assert.match(out, /Questions for the publisher/);
    assert.match(out.replace(/\s+/g, " "), /limit the server enforces/);
    assert.doesNotMatch(out, /CANARY/);
    const blocked = await inspect(order, ["--json", "--expect-text", "missing price cap"]);
    assert.equal(blocked.code, EXIT_CODES.blocked);
    assert.equal(blocked.report.questions.length, 3);
  });

  test("a draft path, a price range and concrete features change the questions", async () => {
    await ask(form("I certify the answers are correct. Yes No"), ["unconfirmed_answers"]);
    await ask(form("I certify the answers are correct. Yes No Not confirmed"), []);
    await ask("<h2>Pricing</h2>Contact sales for a quote.", ["price_range"]);
    await ask("<h2>Pricing</h2>Typically $40–$48 per technician. Contact sales for a quote.", []);
    await ask("<h2>Features</h2>Seamless integrations with your tools.", ["feature_evidence"]);
    await ask("<h2>Features</h2>Sync jobs to QuickBooks even after working offline.", []);
  });

  test("only a visible link in the copy addresses the exception question", async () => {
    const rule = "<h2>Returns</h2>We charge a 15% restocking fee.";
    const link = '<a href="/special">See exceptions</a>';
    await ask(rule + `<nav>${link}</nav><div hidden>${link}</div>`, ["linked_exceptions"]);
    await ask(rule + link, []);
    await ask(rule + `<aside>Altered items cost more. ${link}</aside>`, ["linked_exceptions", "aside_caveat"]);
    await ask(rule + `<aside hidden>Some fees apply.</aside>${link}`, []);
    await ask("<header>Contact sales</header><p hidden>Order now</p><script>checkout()</script>", []);
  });

  test("prices and recommendations can hide outside the copy that a reader gets", async () => {
    await ask('<meta name="description" content="Rooms cost $165 to $235. CANARY">', ["metadata_facts"]);
    await ask('<meta property="og:description" content="CANARY is the best vacuum.">', ["metadata_facts"]);
    await ask('<script type="application/ld+json">{"@type":"Offer","price":"9","name":"CANARY"}</script>', ["metadata_facts"]);
    await ask('<template><p>Legacy offer $15 CANARY</p></template>', ["template_price"]);
    await ask('<template><p>Enter the quantity</p></template><script>const price = "$99";</script>', []);
    const prices = header => `<table><thead>${header}<tr><th>Name</th><th>Monthly</th></tr></thead><tbody><tr><td>Basic</td><td>$18</td></tr></tbody></table>`;
    await ask(prices('<tr><th colspan="2">Rates</th></tr>'), ["price_headers"]);
    await ask(prices(""), []);
  });
});

describe("diagnostics in the report", () => {
  test("one check shows a cookie, absent public, a CDN veto and size without reading the page", async () => {
    const headers = {
      "content-type": "text/html", "set-cookie": "session=CANARY", "cdn-cache-control": "no-transform",
      "content-length": "25000000",
    };
    for (const args of [["--json"], [], ["--verbose"]]) {
      const body = countingBody();
      const { code, report, out } = await runUrl(new Response(body.stream, { headers }), args);
      assert.equal(code, EXIT_CODES.bypass);
      assert.doesNotMatch(out, /session|CANARY/);
      assert.equal(body.pulls, 0);
      if (report) {
        assert.equal(report.decision.reason, "response_set_cookie");
        assert.deepEqual(report.decision.blockers, [
          "response_set_cookie", "cache_control_not_public", "cdn_cache_control_forbidden", "too_large",
        ]);
      } else {
        for (const label of [
          "Set-Cookie",
          "Cache-Control lacks public",
          "CDN cache header",
          "Content-Length (25,000,000 bytes) exceeds --max-bytes (2,097,152 bytes); retry with --max-bytes 25165824.",
        ]) {
          assert.ok(out.replace(/\s+/g, " ").includes(label), out);
        }
      }
    }
    const fixed = await runUrl(new Response(PAGE, { headers: PUBLIC }));
    assert.equal(fixed.code, EXIT_CODES.pass);
    assert.equal(fixed.report.decision.blockers, undefined);

    const sMaxAge = await runUrl(new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "s-maxage=1800, stale-while-revalidate" } }));
    assert.equal(sMaxAge.code, EXIT_CODES.pass);
    assert.equal(sMaxAge.report.decision.reason, "optimized");

    const zero = await runUrl(new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "s-maxage=0" } }));
    assert.equal(zero.code, EXIT_CODES.bypass);
    assert.equal(zero.report.decision.reason, "cache_control_not_public");
    assert.match(zero.report.nextAction, /s-maxage/);
  });

  const assertReport = ({ code, report }, verdict, reason, status, responseHeaders, optimizedHeaders = null) => {
    assert.equal(code, EXIT_CODES[verdict]);
    assert.equal(report.error?.code ?? report.decision.reason, reason);
    assert.equal(report.status, status);
    assert.deepEqual(report.responseHeaders, responseHeaders);
    assert.deepEqual(report.optimizedHeaders, optimizedHeaders);
  };

  test("live rewrite reports both header views", async t => {
    const length = String(Buffer.byteLength(PAGE));
    const sent = { ...PUBLIC, "cdn-cache-control": "public, s-maxage=600", "cf-cache-status": "HIT", age: "12", vary: "Accept-Encoding" };
    const server = createServer((req, res) => res.writeHead(200, { ...sent, "content-length": length }).end(PAGE));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    });
    const result = await run([`http://127.0.0.1:${server.address().port}/pricing`, "--json"]);
    const received = { ...sent, "content-length": length, vary: "accept-encoding" };
    const rewritten = { "content-type": PUBLIC["content-type"], "cache-control": "private, no-store", vary: "accept-encoding, user-agent" };
    assertReport(result, "pass", "optimized", 200, received, rewritten);
  });

  for (const [label, reason, status, extra = {}, shown = extra, args = [], url = TARGET] of [
    ["redirect", "status_not_200", 301, { location: "https://kestrel.example/x?token=SECRET" }, {}],
    ["404", "status_not_200", 404],
    ["500", "status_not_200", 500],
    ["non-HTML", "not_html", 200, { "content-type": "application/json" }],
    ["private page", "cache_control_forbidden", 200, { "cache-control": "private, no-store" }],
    ["Set-Cookie", "response_set_cookie", 200, { "set-cookie": "sid=SECRET" }, { "set-cookie": "present" }],
    ["non-reader User-Agent", "not_reader", 200, {}, {}, ["--user-agent", "Mozilla/5.0"]],
    ["query string", "query_string", 200, {}, {}, [], `${TARGET}?x=1`],
  ]) {
    test(`bypass, body unread: ${label}`, async () => {
      const body = countingBody();
      const response = new Response(body.stream, { status, headers: { ...PUBLIC, ...extra } });
      const result = await runUrl(response, ["--json", ...args], url);
      assertReport(result, "bypass", reason, status, { ...PUBLIC, ...shown });
      assert.equal(body.pulls, 0);
      assert.doesNotMatch(result.out, /SECRET/);
    });
  }

  test("a page kept as is has no optimized headers", async () => {
    const shell = `<!doctype html><title>App</title><script src="/app.js"></script><div id="root"></div>`;
    const plain = `<!doctype html><html lang="en"><head><title>Kestrel</title></head><body><main>${TEXT}</main></body></html>`;
    for (const [html, reason] of [[shell, "html_shell"], [plain, "no_change"]]) {
      assertReport(await runUrl(new Response(html, { headers: PUBLIC })), "bypass", reason, 200, PUBLIC);
    }
  });

  const failWith = error => (controller, n) => (n === 1 ? controller.enqueue(new Uint8Array([0x3c])) : controller.error(error));
  for (const [label, code, onPull, pulls, extra = {}] of [
    ["declared body too large", "body_too_large", undefined, 0, { "content-length": "5000" }],
    ["streamed body too large", "body_too_large", c => c.enqueue(new Uint8Array(600).fill(0x61)), 2],
    ["body stream error", "network_error", failWith(new Error("SECRET")), 2],
    ["body timeout", "timeout", failWith(new DOMException("SECRET", "TimeoutError")), 2],
  ]) {
    test(`error after the headers arrived: ${label}`, async () => {
      const body = countingBody(onPull);
      const result = await runUrl(new Response(body.stream, { headers: { ...PUBLIC, ...extra } }), ["--json", "--max-bytes", "1000"]);
      assertReport(result, "error", code, 200, { ...PUBLIC, ...extra });
      assert.equal(body.pulls, pulls);
      assert.doesNotMatch(result.out, /SECRET/);
    });
  }

  test("an error before any response leaves every field null", async () => {
    assertReport(await runUrl(new TypeError("fetch failed")), "error", "network_error", null, null);
    assertReport(await run(["--file", join(dir, "missing.html"), "--public", "--json"]), "error", "file_not_found", null, null);
  });

  test("local files", async () => {
    const type = { "content-type": PUBLIC["content-type"] };
    const bare = await runFile(PAGE, ["--json"]);
    assertReport(bare, "bypass", "cache_control_not_public", 200, type);
    assert.equal(bare.report.simulated, false);
    const eligible = await runFile(PAGE, ["--public", "--json"]);
    assertReport(eligible, "pass", "optimized", 200, PUBLIC, { ...type, "cache-control": "private, no-store", vary: "user-agent" });
    assert.equal(eligible.report.simulated, true);
  });
});

test("--verbose shows both header views and changes nothing else", async () => {
  assert.match(HELP, /^ {2}--verbose {2,}\S/m);
  const usage = await run([TARGET, "--verbose=1"], () => assert.fail("no request on a usage error"));
  assert.equal(usage.code, EXIT_CODES.usage);
  assert.match(usage.err, /--verbose takes no value/);

  const args = ["--public", "--header", "Age: 12"];
  const normal = await runFile(PAGE, args);
  const verbose = await runFile(PAGE, [...args, "--verbose"]);
  assert.equal(verbose.code, normal.code);
  assert.doesNotMatch(normal.out, /^ +Age +12$|private, no-store/m);
  assert.match(verbose.out, /^ +Age +12$/m);
  assert.match(verbose.out, /private, no-store/);

  assert.equal((await runFile(PAGE, [...args, "--json", "--verbose"])).out, (await runFile(PAGE, [...args, "--json"])).out);
  const preview = await runFile(PAGE, [...args, "--preview", "--verbose"]);
  assert.match(preview.out, /^<!doctype html>/);
  assert.equal(preview.err, verbose.out);
});

describe("review guidance", () => {
  const CSS = "check CSS-hidden text revealed without style blocks and add --forbid-text for retired copy";
  const RESPONSIVE = "render each section once and adjust its layout with CSS";
  const COUNTER = "put final counts in the initial HTML or omit counters before hydration";
  const media = {
    css: "@media (max-width:799px){.wide{display:none}}@media (min-width:800px){.narrow{display:none}}",
    body: `<div class="wide"><h2>Plans for growing teams</h2></div><div class="narrow"><h2>Plans for growing teams</h2></div>`,
  };
  const counter = { css: "", body: `<div><span data-target="120">0K</span> <span>invoices processed</span></div>` };
  const hidden = { css: ".retired{display:none}", body: `<p class="retired">Retired launch offer for early customers.</p>` };

  // An empty app mount next to header text, plus a script that registers a tool.
  const app = {
    css: "",
    text: `<header>${TEXT}</header>`,
    body: `<div id="__next"></div><script id="__NEXT_DATA__" type="application/json">{"page":"/pricing"}</script>
<script>navigator.modelContext.registerTool({ name: "quote" })</script>`,
  };
  const MOUNT = "the app mount is empty without JS: confirm server HTML with --expect-text";
  const TOOL = "verify a plain HTML equivalent with --expect-tool <name> --verified-equivalent <name>";
  const ALL = [CSS, RESPONSIVE, COUNTER, MOUNT, TOOL];

  for (const [label, parts, codes, guidance] of [
    ["responsive copies", [media], ["responsive_duplicate_content", "unparsed_inline_hiding_css"], [CSS, RESPONSIVE]],
    ["counter placeholder", [counter], ["possible_counter_placeholder"], [COUNTER]],
    ["hidden text only", [hidden], ["css_hidden_content_revealed"], [CSS]],
    [
      "hidden text, responsive copies and counter",
      [hidden, media, counter],
      ["css_hidden_content_revealed", "possible_counter_placeholder", "responsive_duplicate_content", "unparsed_inline_hiding_css"],
      [CSS, RESPONSIVE, COUNTER],
    ],
    [
      "five findings",
      [app, media, counter],
      ["js_action_registration_hint", "partial_hydration_empty_mount", "possible_counter_placeholder", "responsive_duplicate_content", "unparsed_inline_hiding_css"],
      ALL,
    ],
  ]) {
    test(label, async () => {
      const html = page({ css: parts.map(p => p.css).join(""), body: parts.map(p => p.body).join(""), text: parts[0].text });
      const { code, report } = await runFile(html, ["--public", "--json"]);
      assert.equal(code, EXIT_CODES.review);
      assert.deepEqual(report.findings.map(f => f.code).sort(), codes);
      for (const line of ALL) {
        assert.equal(report.nextAction.split(line).length - 1, guidance.includes(line) ? 1 : 0, line);
      }
      assert.equal(report.nextAction.includes("--forbid-text"), guidance.includes(CSS), "only for hidden copy");
      assert.ok(report.nextAction.length <= 600 && !report.nextAction.includes("…"), "not truncated");
      assert.match(report.nextAction, /re-run after any change\.$/);
    });
  }
});
