// End-to-end buyer-action acceptance: a public pricing + quote page is checked with the
// real `marque check` CLI, enrolled behind the real Cloudflare adapter, and an AI reader
// then reads the compact page, submits its surviving native GET form through the same
// edge and follows a supporting link. A JS-only action page stays exempt and is blocked
// by the CLI. Node 22+ built-ins only; every request goes to 127.0.0.1; nothing on disk.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createHandleRequest } from "../adapters/cloudflare/index.mjs";
import { parseTag } from "../core/html.mjs";
import { startServer } from "../examples/agent-discovery/server.mjs";
import { createLogger } from "../examples/agent-discovery/logger.mjs";
import { renderHome, renderPlanFitForm, TOOLS_JS } from "../examples/agent-discovery/pages.mjs";
import { CAVEATS, evaluateCompatibility, formatUsd } from "../examples/agent-discovery/pricing.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "cli", "check.mjs");
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const READER_UA = "Claude-User/1.0";
const PUBLIC_CC = "public, max-age=300";
const QUESTION_A = { employees: 120, guests: 12, identity: "okta_saml", require_guest_idp: "true", guest_provisioning: "any" };
const FIELD_NAMES = ["employees", "guests", "identity", "require_guest_idp", "scim", "guest_provisioning"];

function runCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: ROOT, timeout: 30_000, encoding: "utf8" }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr });
    });
  });
}

async function listen(handler) {
  const server = createServer(async (req, res) => {
    try {
      const response = await handler(req);
      const body = Buffer.from(await response.arrayBuffer());
      const headers = Object.fromEntries(response.headers);
      for (const name of ["transfer-encoding", "content-length", "content-encoding", "connection", "keep-alive"]) delete headers[name];
      res.writeHead(response.status, { ...headers, "content-length": String(body.length) });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("loopback error");
    }
  });
  server.keepAliveTimeout = 1;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  return { url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, close };
}

// Forward path + query and the User-Agent only; never follow redirects.
const forward = (base, pathAndQuery, method, ua) =>
  fetch(base + pathAndQuery, { method, headers: ua ? { "user-agent": ua } : {}, redirect: "manual" });

const htmlResponse = (html) =>
  new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": PUBLIC_CC } });

const get = (url, ua) => fetch(url, { headers: { "user-agent": ua }, redirect: "manual" });

/** The first <form>...</form> in `html`, read tag by tag with core's own parser. */
function extractForm(html) {
  const start = html.search(/<form[\s>]/i);
  assert.ok(start !== -1, "a <form> survives");
  const open = parseTag(html, start);
  assert.ok(open && open.name === "form" && !open.end);
  const form = { attrs: open.attrs, names: [], submits: 0, closed: false };
  const disabledFieldsets = [];
  for (let i = html.indexOf("<", open.next); i !== -1; i = html.indexOf("<", i)) {
    const tag = parseTag(html, i);
    if (!tag || !/^[a-z]/.test(tag.name)) { i++; continue; }
    i = tag.next; // never rescan inside a tag's quoted attributes
    if (tag.name === "form" && tag.end) { form.closed = true; break; }
    if (tag.name === "fieldset") {
      if (tag.end) disabledFieldsets.pop();
      else disabledFieldsets.push(tag.attrs.has("disabled"));
      continue;
    }
    if (tag.end || tag.attrs.has("hidden") || !["input", "select", "textarea", "button"].includes(tag.name)) continue;
    const disabled = tag.attrs.has("disabled") || disabledFieldsets.includes(true);
    const type = (tag.attrs.get("type") ?? "").toLowerCase();
    const isSubmit = tag.name === "button" ? type === "" || type === "submit" : tag.name === "input" && (type === "submit" || type === "image");
    if (isSubmit) { if (!disabled) form.submits++; continue; }
    const editable = tag.name !== "button" && !(tag.name === "input" && ["hidden", "button", "reset"].includes(type));
    if (editable && !disabled && tag.attrs.get("name")) form.names.push(tag.attrs.get("name"));
  }
  assert.ok(form.closed, "the form is closed");
  return form;
}

const RAW_HTML = /<\/?(html|head|body|main|form|link|script|meta|input|button|a)[\s>]/i;

function assertNoLeak(ports, ...outputs) {
  for (const text of outputs) {
    assert.ok(!text.includes("127.0.0.1"), "loopback host leaked");
    assert.ok(!text.includes("localhost"), "localhost leaked");
    for (const port of ports) assert.ok(!text.includes(`:${port}`), "loopback port leaked");
    assert.ok(!text.includes("http://"), "a URL leaked");
    assert.doesNotMatch(text, RAW_HTML, "raw HTML leaked");
  }
}

describe("buyer journey: pricing + quote page through marque check and the Cloudflare adapter", () => {
  let lv, origin, edge;
  const logger = createLogger(); // in memory only
  let originUrl = "";
  let pricingFitHtml = ""; // set once in before(), read-only afterwards

  before(async () => {
    // Edge first so Linden Vale can render supporting links on the edge's address.
    const handleRequest = createHandleRequest({
      paths: ["/pricing-fit"],
      upstream: (request) => {
        const u = new URL(request.url);
        return forward(originUrl, u.pathname + u.search, request.method, request.headers.get("user-agent"));
      },
    });
    edge = await listen((req) => handleRequest(new Request(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers: Object.entries(req.headers).filter(([, v]) => v !== undefined).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v]),
    })));
    lv = await startServer({ variant: "visible", port: 0, origin: edge.url, logger });

    const formHtml = renderPlanFitForm({ planFitLink: true });
    const formSlice = formHtml.slice(formHtml.indexOf("<form"), formHtml.indexOf("</form>") + "</form>".length);
    origin = await listen((req) => {
      const path = new URL(req.url, "http://x").pathname;
      if (path === "/pricing-fit") return htmlResponse(pricingFitHtml);
      if (path === "/interactive") return htmlResponse(renderHome({ agentHead: true, planFitLink: true, origin: edge.url }));
      return forward(lv.url, req.url, req.method, req.headers["user-agent"]);
    });
    originUrl = origin.url;
    pricingFitHtml = renderHome({ planFitLink: true })
      .replace("</head>", `<link rel="canonical" href="${originUrl}/pricing-fit">\n</head>`)
      .replace("</main>", `${formSlice}\n</main>`);
  });

  after(async () => {
    await Promise.all([edge?.close(), origin?.close(), lv?.close()]);
  });

  test("marque check passes the pricing + quote page on the live origin before enrollment", async () => {
    const { code, stdout, stderr } = await runCli([
      "check", `${originUrl}/pricing-fit`,
      "--expect-text", "$360 / year",
      "--expect-text", "directly invited guests can still sign in by email",
      "--expect-link", "/docs/identity-and-guests",
      "--expect-link", "/docs/pricing-terms",
      "--expect-canonical", `${originUrl}/pricing-fit`,
      "--expect-form", "GET:/plan-fit/result",
      "--json",
    ]);
    assert.equal(stderr, "");
    const report = JSON.parse(stdout);
    assert.equal(code, 0, stdout);
    assert.equal(report.verdict, "pass");
    assert.equal(report.mode, "url");
    assert.equal(report.simulated, false);
    assert.equal(report.decision.source, "core");
    assert.equal(report.decision.outcome, "optimized");
    assert.ok(report.decision.bytesAfter < report.decision.bytesBefore);
    assert.equal(report.assertions.length, 6);
    for (const a of report.assertions) assert.equal(a.ok, true, JSON.stringify(a));
    assertNoLeak([origin.port, edge.port], stdout, stderr);

    // Parity: the CLI's prediction is exactly what the enrolled Cloudflare adapter serves.
    assert.equal(report.decision.bytesBefore, Buffer.byteLength(pricingFitHtml));
    const served = Buffer.from(await (await get(`${edge.url}/pricing-fit`, READER_UA)).arrayBuffer());
    assert.equal(report.decision.bytesAfter, served.length);
  });

  test("an AI reader reads the compact page, submits its surviving form and follows a source link", async () => {
    const originBytes = Buffer.from(await (await get(`${originUrl}/pricing-fit`, BROWSER_UA)).arrayBuffer());

    const browser = await get(`${edge.url}/pricing-fit`, BROWSER_UA);
    assert.equal(browser.status, 200);
    assert.equal(browser.headers.get("cache-control"), PUBLIC_CC);
    assert.deepEqual(originBytes, Buffer.from(pricingFitHtml));
    assert.deepEqual(Buffer.from(await browser.arrayBuffer()), originBytes, "browsers get the origin bytes");
    assert.ok(originBytes.toString("utf8").includes(`href="/assets/site.css"`));

    const reader = await get(`${edge.url}/pricing-fit`, READER_UA);
    assert.equal(reader.status, 200);
    assert.equal(reader.headers.get("cache-control"), "private, no-store");
    assert.match(reader.headers.get("vary") ?? "", /user-agent/i);
    const compact = await reader.text();
    assert.ok(Buffer.byteLength(compact) < originBytes.length, "reader HTML is strictly smaller");
    assert.ok(!compact.includes("/assets/site.css"), "stylesheet removed");
    for (const text of ["$360 / year", "$324 / year", "directly invited guests can still sign in by email",
      `href="/docs/identity-and-guests"`, `href="/docs/pricing-terms"`, `<link rel="canonical" href="${originUrl}/pricing-fit">`]) {
      assert.ok(compact.includes(text), `kept: ${text}`);
    }

    const form = extractForm(compact);
    assert.ok(!form.attrs.has("hidden"), "form is visible");
    assert.equal(form.attrs.get("method").toUpperCase(), "GET");
    assert.equal(form.attrs.get("action"), "/plan-fit/result");
    assert.deepEqual(form.names, FIELD_NAMES);
    assert.ok(form.submits >= 1, "an enabled native submit control survives");

    const params = new URLSearchParams();
    for (const name of form.names) if (name in QUESTION_A) params.set(name, String(QUESTION_A[name]));
    const expected = evaluateCompatibility({ employees: 120, guests: 12, identity: "okta_saml", require_guest_idp: true }, { origin: edge.url });
    assert.equal(expected.recommended_plan.id, "timber");

    const before = logger.records.length;
    const result = await get(`${edge.url}${form.attrs.get("action")}?${params}`, READER_UA);
    assert.equal(result.status, 200);
    assert.match(result.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(result.headers.get("cache-control"), "no-store", "query-string result page passes through unrewritten");
    const quote = await result.text();
    for (const text of ["Recommended plan: Timber", `${formatUsd(expected.annual_total_usd)} per year`, "$43,344 per year",
      "$42,480", "8 × $108 = $864", CAVEATS.timberGuestIdp,
      `href="${edge.url}/docs/identity-and-guests"`, `href="${edge.url}/docs/pricing-terms"`]) {
      assert.ok(quote.includes(text), `quote shows: ${text}`);
    }
    const submits = logger.records.slice(before).filter((r) => r.event === "form_submit");
    assert.equal(submits.length, 1);
    assert.equal(submits[0].status, 200);
    assert.equal(submits[0].params.recommended_plan, "timber");
    assert.equal(submits[0].params.annual_total_usd, 43344);

    const sourceUrl = expected.supporting_urls.find((u) => u.endsWith("/docs/identity-and-guests"));
    assert.ok(sourceUrl?.startsWith(edge.url) && quote.includes(`href="${sourceUrl}"`));
    const source = await get(sourceUrl, READER_UA);
    assert.equal(source.status, 200);
    assert.ok((await source.text()).includes(CAVEATS.timberGuestIdp));
  });

  test("a JS-only action page stays exempt at the edge and marque check blocks enrolling it", async () => {
    const originBytes = Buffer.from(await (await get(`${originUrl}/interactive`, READER_UA)).arrayBuffer());
    const page = await get(`${edge.url}/interactive`, READER_UA);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), PUBLIC_CC);
    const bytes = Buffer.from(await page.arrayBuffer());
    assert.deepEqual(bytes, originBytes, "unenrolled page is served unchanged");
    assert.ok(bytes.toString("utf8").includes(`<script src="/assets/tools.js" defer></script>`));

    const script = await get(`${edge.url}/assets/tools.js`, READER_UA);
    assert.equal(script.status, 200);
    const js = await script.text();
    assert.equal(js, TOOLS_JS);
    assert.ok(js.includes("registerTool") && js.includes("check_compatibility"));

    const { code, stdout, stderr } = await runCli(["check", `${originUrl}/interactive`, "--expect-tool", "check_compatibility", "--json"]);
    assert.equal(stderr, "");
    const report = JSON.parse(stdout);
    assert.equal(code, 1, stdout);
    assert.equal(report.exitCode, 1);
    assert.equal(report.mode, "url");
    assert.equal(report.verdict, "blocked");
    const tool = report.assertions.find((a) => a.kind === "expect-tool" && a.target === "check_compatibility");
    assert.equal(tool?.ok, false);
    assert.equal(tool.reason, "tool_not_in_transformed_html");
    const finding = report.findings.find((f) => f.code === "missing_required_tool");
    assert.ok(finding, JSON.stringify(report.findings));
    assert.equal(finding.severity, "block");
    assertNoLeak([origin.port, edge.port], stdout, stderr);
  });
});
