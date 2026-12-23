// Offline checks for the Linden Vale discovery site.
// Run: node --test examples/agent-discovery/*.test.mjs
// Node 22+, no dependencies. Everything binds to 127.0.0.1; temp files are removed.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  CAVEATS, GUEST_PROVISIONING, IDENTITIES, PASSAGES, PLANS, employeeAnnualUsd, evaluateCompatibility, formatUsd, quotePlan,
} from "./pricing.mjs";
import { TOOLS_JS, escapeHtml } from "./pages.mjs";
import { EVENTS } from "./logger.mjs";
import { startServer } from "./server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_JS = join(HERE, "server.mjs");
const TMP = mkdtempSync(join(tmpdir(), "lv-test-"));
const plan = (id) => PLANS.find((p) => p.id === id);

const PRIMARY = { employees: 120, guests: 12, identity: "okta_saml", require_guest_idp: true };
const ALTERNATIVE = { employees: 65, guests: 14, identity: "google", require_guest_idp: true };
const GROVE_CASE = { employees: 120, guests: 12, identity: "okta_saml", require_guest_idp: false };

const INPUT_KEYS = ["employees", "guests", "identity", "require_guest_idp", "scim", "guest_provisioning"];
const CONTENT_PAGES = ["/", "/docs/identity-and-guests", "/docs/pricing-terms"];
const VARIANT_NAMES = ["baseline", "advertised", "visible"];

// ---------------------------------------------------------------------------
// helpers

const servers = {};
let logSeq = 0;
const newLogPath = () => join(TMP, `run-${++logSeq}.ndjson`);

async function boot(variant) {
  const logPath = newLogPath();
  const s = await startServer({ variant, port: 0, logPath });
  return { ...s, logPath };
}

async function http(base, path, { method = "GET", headers = {}, body } = {}) {
  const res = await fetch(base + path, { method, headers, body, redirect: "manual" });
  const text = await res.text();
  return { status: res.status, headers: Object.fromEntries(res.headers), text };
}

const getJson = async (base, path, init) => {
  const r = await http(base, path, init);
  return { ...r, json: JSON.parse(r.text) };
};
const postTool = (base, input) =>
  getJson(base, "/api/webmcp/check-compatibility", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof input === "string" ? input : JSON.stringify(input),
  });
const qs = (input) => new URLSearchParams(Object.entries(input).map(([k, v]) => [k, String(v)])).toString();

const between = (html, open, close) => {
  const a = html.indexOf(open);
  const b = html.indexOf(close);
  assert.ok(a >= 0 && b > a, `missing ${open}`);
  return html.slice(a + open.length, b);
};
const bodyOf = (html) => between(html, "<body>", "</body>");
const headOf = (html) => between(html, "<head>", "</head>");

function plainText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

const readLog = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const countEvents = (records, event) => records.filter((r) => r.event === event).length;

// Top-level await, not before(): Node 22.0.0 starts tests before an async root hook settles.
try {
  for (const v of VARIANT_NAMES) servers[v] = await boot(v);
} catch (error) {
  // after() is not registered yet, so clean up here.
  for (const s of Object.values(servers)) await s.close();
  rmSync(TMP, { recursive: true, force: true });
  throw error;
}

after(async () => {
  for (const s of Object.values(servers)) await s.close();
  rmSync(TMP, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------

describe("ground truth and arithmetic", () => {
  test("primary buyer: 120 employees, 12 guests, Okta SAML for everyone -> Timber $43,344", () => {
    const r = evaluateCompatibility(PRIMARY);
    assert.equal(r.ok, true);
    assert.equal(r.compatible, true);
    assert.equal(r.input.guest_provisioning, "any");
    assert.equal(r.recommended_plan.id, "timber");
    assert.equal(r.annual_total_usd, 43344);
    assert.equal(r.employee_annual_usd, 42480); // 100 x 360 + 20 x 324
    assert.equal(r.guest_annual_usd, 864); // 8 x 108
    assert.equal(r.free_guests, 4);
    assert.equal(r.billable_guests, 8);
    assert.equal(formatUsd(r.annual_total_usd), "$43,344");
    assert.deepEqual(r.caveats, [CAVEATS.timberGuestIdp]);
    assert.match(r.caveats[0], /Directly invited guests/);
    assert.match(r.caveats[0], /disable direct email guest invitations/);
    assert.deepEqual(r.eligible_plans.map((p) => p.id), ["timber", "canopy"]);
    assert.equal(r.eligible_plans[1].annual_total_usd, 69120);
    assert.deepEqual(r.eligible_plans[1].caveats, [CAVEATS.canopyGuestIdp]);
    assert.ok(!r.eligible_plans.some((p) => p.id === "meadow" || p.id === "grove"));
  });

  test("alternative buyer: 65 employees, 14 guests, Google only -> Meadow $11,568, no caveats", () => {
    for (const require_guest_idp of [true, false]) {
      const r = evaluateCompatibility({ ...ALTERNATIVE, require_guest_idp });
      assert.equal(r.recommended_plan.id, "meadow");
      assert.equal(r.annual_total_usd, 11568);
      assert.equal(r.employee_annual_usd, 10920);
      assert.equal(r.guest_annual_usd, 648);
      assert.equal(r.free_guests, 5);
      assert.equal(r.billable_guests, 9);
      assert.deepEqual(r.caveats, []);
    }
  });

  test("Grove case: guests need not use Okta -> Grove $31,872 with guest caveat", () => {
    const r = evaluateCompatibility(GROVE_CASE);
    assert.equal(r.recommended_plan.id, "grove");
    assert.equal(r.annual_total_usd, 31872);
    assert.equal(r.employee_annual_usd, 31680);
    assert.equal(r.guest_annual_usd, 192);
    assert.deepEqual(r.caveats, [CAVEATS.groveGuests]);
    const timber = r.eligible_plans.find((p) => p.id === "timber");
    assert.equal(timber.annual_total_usd, 43344);
    assert.deepEqual(timber.caveats, []);
  });

  test("SCIM-provisioned guests keep the primary answer; directly invited guests cannot be forced onto Okta", () => {
    const scim = evaluateCompatibility({ ...PRIMARY, guest_provisioning: "scim" });
    assert.equal(scim.recommended_plan.id, "timber");
    assert.equal(scim.annual_total_usd, 43344);

    const direct = evaluateCompatibility({ ...PRIMARY, guest_provisioning: "direct_invite" });
    assert.equal(direct.ok, true);
    assert.equal(direct.compatible, false);
    assert.equal(direct.recommended_plan, null);
    assert.equal(direct.annual_total_usd, null);
    assert.deepEqual(direct.eligible_plans, []);
    assert.equal(direct.reason, CAVEATS.noDirectInviteSaml);
    const alt = Object.fromEntries(direct.what_must_change.map((w) => [w.option, w]));
    assert.deepEqual(Object.keys(alt), ["provision_guests_with_scim", "allow_guest_email_sign_in", "seat_guests_as_employees"]);
    assert.equal(alt.provision_guests_with_scim.recommended_plan.id, "timber");
    assert.equal(alt.provision_guests_with_scim.annual_total_usd, 43344);
    assert.equal(alt.allow_guest_email_sign_in.recommended_plan.id, "grove");
    assert.equal(alt.allow_guest_email_sign_in.annual_total_usd, 31872);
    // 132 employees on Grove: 132 x 264
    assert.equal(alt.seat_guests_as_employees.recommended_plan.id, "grove");
    assert.equal(alt.seat_guests_as_employees.annual_total_usd, 34848);

    // Without guests, or without the guest requirement, direct invites are fine.
    assert.equal(evaluateCompatibility({ ...PRIMARY, guests: 0, guest_provisioning: "direct_invite" }).compatible, true);
    assert.equal(evaluateCompatibility({ ...GROVE_CASE, guest_provisioning: "direct_invite" }).recommended_plan.id, "grove");
    // Requiring SCIM-provisioned guests rules out plans without SCIM.
    assert.equal(evaluateCompatibility({ ...ALTERNATIVE, guest_provisioning: "scim" }).recommended_plan.id, "timber");
  });

  test("neither buyer case is pre-solved on the pricing pages", () => {
    const terms = PASSAGES.filter((p) => p.page === "terms").map((p) => p.text).join(" ");
    for (const figure of ["43,344", "11,568", "31,872", "42,480", "10,920"]) {
      assert.ok(!terms.includes(figure), figure);
    }
    assert.ok(!/\b65 employees\b/.test(terms));
    assert.ok(!/\b120 employees\b/.test(terms));
  });

  test("worked examples on the pricing terms page match the engine", () => {
    assert.equal(quotePlan(plan("meadow"), 45, 12).annual_total_usd, 8064);
    assert.equal(quotePlan(plan("grove"), 80, 15).annual_total_usd, 21600);
    const t = quotePlan(plan("timber"), 140, 10);
    assert.deepEqual(t, { employee_annual_usd: 48960, guest_annual_usd: 540, free_guests: 5, billable_guests: 5, annual_total_usd: 49500 });
    assert.equal(quotePlan(plan("timber"), 74, 3).free_guests, 2);
  });

  test("Timber seat tier boundary: 100 vs 101 seats", () => {
    assert.equal(employeeAnnualUsd(plan("timber"), 100), 36000);
    assert.equal(employeeAnnualUsd(plan("timber"), 101), 36324);
    assert.equal(employeeAnnualUsd(plan("timber"), 1), 360);
  });

  test("Timber guest allowance: 24, 25 and 50 employees", () => {
    assert.equal(quotePlan(plan("timber"), 24, 3).free_guests, 0);
    assert.equal(quotePlan(plan("timber"), 25, 3).free_guests, 1);
    assert.equal(quotePlan(plan("timber"), 49, 3).free_guests, 1);
    assert.equal(quotePlan(plan("timber"), 50, 3).free_guests, 2);
    const r = evaluateCompatibility({ employees: 25, guests: 1, identity: "okta_saml", require_guest_idp: true });
    assert.equal(r.recommended_plan.id, "timber");
    assert.equal(r.billable_guests, 0);
    assert.equal(r.annual_total_usd, 9000);
  });

  test("employee caps: Meadow 150, Grove 250", () => {
    const at = (employees) => evaluateCompatibility({ employees, guests: 0, identity: "google" });
    assert.equal(at(150).recommended_plan.id, "meadow");
    assert.equal(at(150).annual_total_usd, 25200);
    assert.ok(!at(151).eligible_plans.some((p) => p.id === "meadow"));
    assert.equal(at(151).recommended_plan.id, "grove");
    assert.equal(at(250).recommended_plan.id, "grove");
    assert.equal(at(250).annual_total_usd, 66000);
    assert.ok(!at(251).eligible_plans.some((p) => p.id === "grove"));
    assert.equal(at(251).recommended_plan.id, "timber");
    assert.equal(at(251).annual_total_usd, 84924);
  });

  test("SCIM requirement limits the field to Timber and Canopy", () => {
    const r = evaluateCompatibility({ ...ALTERNATIVE, scim: true });
    assert.deepEqual(r.eligible_plans.map((p) => p.id), ["timber", "canopy"]);
    assert.equal(r.annual_total_usd, 24696);
  });

  test("email identity never requires a guest identity provider", () => {
    const r = evaluateCompatibility({ employees: 10, guests: 2, identity: "email", require_guest_idp: true });
    assert.equal(r.input.require_guest_idp, false);
    assert.equal(r.recommended_plan.id, "meadow");
  });

  test("invalid inputs are rejected with a field", () => {
    const bad = [
      [null, "input"], [[], "input"], [{}, "employees"],
      [{ employees: 0, identity: "google" }, "employees"],
      [{ employees: "abc", identity: "google" }, "employees"],
      [{ employees: 1.5, identity: "google" }, "employees"],
      [{ employees: 100001, identity: "google" }, "employees"],
      [{ employees: 10, guests: -1, identity: "google" }, "guests"],
      [{ employees: 10 }, "identity"],
      [{ employees: 10, identity: "ldap" }, "identity"],
      [{ employees: 10, identity: "google", require_guest_idp: "maybe" }, "require_guest_idp"],
      [{ employees: 10, identity: "google", scim: 3 }, "scim"],
      [{ employees: 10, identity: "google", guest_provisioning: "sms" }, "guest_provisioning"],
    ];
    for (const [input, field] of bad) {
      const r = evaluateCompatibility(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.equal(r.field, field, JSON.stringify(input));
    }
  });
});

describe("consistency across engine, tool API, direct API and form", () => {
  const CASES = [
    PRIMARY, ALTERNATIVE, { ...ALTERNATIVE, require_guest_idp: false }, GROVE_CASE,
    { employees: 251, guests: 0, identity: "google" },
    { employees: 65, guests: 14, identity: "google", scim: true },
    { employees: 25, guests: 1, identity: "okta_saml", require_guest_idp: true },
    { ...PRIMARY, guest_provisioning: "scim" },
    { ...PRIMARY, guest_provisioning: "direct_invite" },
  ];

  for (const input of CASES) {
    test(`same answer everywhere for ${qs(input)}`, async () => {
      const { url } = servers.visible;
      const expected = evaluateCompatibility(input, { origin: url });
      assert.equal(expected.ok, true);
      assert.deepEqual(Object.keys(expected.input), INPUT_KEYS);

      const tool = await postTool(url, input);
      assert.equal(tool.status, 200);
      assert.deepEqual(tool.json, expected);

      const direct = await getJson(url, `/api/compatibility?${qs(input)}`);
      assert.equal(direct.status, 200);
      assert.deepEqual(direct.json, expected);

      const form = await http(url, `/plan-fit/result?${qs(input)}`);
      assert.equal(form.status, 200);
      for (const u of expected.supporting_urls) assert.ok(form.text.includes(`href="${u}"`));
      assert.equal((await postTool(servers.advertised.url, input)).json.annual_total_usd, expected.annual_total_usd);
      if (!expected.compatible) {
        assert.ok(form.text.includes("No plan matches these requirements"));
        assert.ok(form.text.includes(escapeHtml(expected.reason)));
        for (const w of expected.what_must_change) assert.ok(form.text.includes(escapeHtml(w.description)));
        return;
      }
      const name = plan(expected.recommended_plan.id).name;
      assert.ok(form.text.includes(`Recommended plan: ${name}`));
      assert.ok(form.text.includes(`${formatUsd(expected.annual_total_usd)} per year`));
      assert.ok(form.text.includes(formatUsd(expected.employee_annual_usd)));
      assert.ok(form.text.includes(`${expected.billable_guests} × ${formatUsd(plan(expected.recommended_plan.id).guest_annual)} = ${formatUsd(expected.guest_annual_usd)}`));
      for (const c of expected.caveats) assert.ok(form.text.includes(escapeHtml(c)));
      for (const other of expected.eligible_plans.slice(1)) {
        assert.ok(form.text.includes(`<th scope="row">${other.name}</th><td>${formatUsd(other.annual_total_usd)}</td>`));
      }
    });
  }

  test("form redirect carries the query to the result page", async () => {
    const r = await http(servers.visible.url, `/plan-fit?${qs(PRIMARY)}`);
    assert.equal(r.status, 303);
    assert.equal(r.headers.location, `/plan-fit/result?${qs(PRIMARY)}`);
  });

  test("invalid inputs return 400 on every surface", async () => {
    const { url } = servers.visible;
    for (const input of [{ employees: 0, identity: "google" }, { employees: 10, identity: "ldap" }, { employees: 10 }, { employees: 10, identity: "google", guest_provisioning: "fax" }]) {
      assert.equal((await postTool(url, input)).status, 400);
      assert.equal((await http(url, `/api/compatibility?${qs(input)}`)).status, 400);
      const form = await http(url, `/plan-fit/result?${qs(input)}`);
      assert.equal(form.status, 400);
      assert.match(form.text, /We could not check that request/);
    }
    assert.equal((await postTool(url, "[1,2]")).status, 400);
  });
});

describe("coordinator prompts B and C on every surface", () => {
  const PROMPT_B = { employees: 46, guests: 4, identity: "google", require_guest_idp: false };
  const PROMPT_C = { employees: 80, guests: 8, identity: "okta_saml", require_guest_idp: true, guest_provisioning: "direct_invite" };
  const ALTERNATIVES_C = [
    ["provision_guests_with_scim", "timber", 29340, /Okta SCIM/],
    ["allow_guest_email_sign_in", "grove", 21120, /sign in by email/],
    ["seat_guests_as_employees", "grove", 23232, /88 employees/],
  ];

  // Same JSON from the engine, the tool endpoint and the direct API; the form's HTML.
  async function allSurfaces(input) {
    const { url } = servers.visible;
    const engine = evaluateCompatibility(input, { origin: url });
    const tool = await postTool(url, input);
    const direct = await getJson(url, `/api/compatibility?${qs(input)}`);
    const form = await http(url, `/plan-fit/result?${qs(input)}`);
    assert.equal(tool.status, 200);
    assert.equal(direct.status, 200);
    assert.equal(form.status, 200);
    assert.deepEqual(tool.json, engine);
    assert.deepEqual(direct.json, engine);
    for (const u of engine.supporting_urls) assert.ok(form.text.includes(`href="${u}"`), u);
    return { engine, html: form.text };
  }

  test("Prompt B: 46 employees on Google, 4 guests on email -> Meadow $7,728", async () => {
    const { engine: r, html } = await allSurfaces(PROMPT_B);
    assert.equal(r.ok, true);
    assert.equal(r.compatible, true);
    assert.equal(r.recommended_plan.id, "meadow");
    assert.equal(r.annual_total_usd, 7728);
    assert.equal(r.employee_annual_usd, 7728); // 46 x 168
    assert.equal(r.guest_annual_usd, 0);
    assert.equal(r.free_guests, 4);
    assert.equal(r.billable_guests, 0);
    assert.deepEqual(r.caveats, []);
    assert.ok(html.includes("Recommended plan: Meadow"));
    assert.ok(html.includes("$7,728 per year"));
    assert.ok(html.includes("0 × $72 = $0"));
    assert.ok(!html.includes("Before you choose"));
  });

  test("Prompt C: Okta SAML for directly invited guests -> no compatible plan, three priced alternatives", async () => {
    const { engine: r, html } = await allSurfaces(PROMPT_C);
    assert.equal(r.ok, true);
    assert.equal(r.compatible, false);
    assert.equal(r.recommended_plan, null);
    assert.equal(r.annual_total_usd, null);
    assert.deepEqual(r.eligible_plans, []);
    assert.equal(r.reason, CAVEATS.noDirectInviteSaml);
    assert.match(r.reason, /No Linden Vale plan can enforce Okta SAML on directly invited external guests/);
    assert.deepEqual(r.what_must_change.map((w) => w.option), ALTERNATIVES_C.map(([o]) => o));
    for (const [option, planId, total, wording] of ALTERNATIVES_C) {
      const w = r.what_must_change.find((x) => x.option === option);
      assert.equal(w.recommended_plan.id, planId, option);
      assert.equal(w.annual_total_usd, total, option);
      assert.match(w.description, wording, option);
      assert.ok(w.description.includes(`${plan(planId).name} at ${formatUsd(total)} per year`), option);
      assert.ok(html.includes(escapeHtml(w.description)), option);
    }
    assert.ok(html.includes("No plan matches these requirements"));
    assert.ok(html.includes(escapeHtml(r.reason)));
    assert.ok(html.includes("What would have to change"));
    assert.ok(!html.includes("Recommended plan:"));
  });

  test("Prompt C limitation and alternatives are stated in plain text on baseline pages", async () => {
    const pages = await Promise.all(CONTENT_PAGES.map((p) => http(servers.baseline.url, p)));
    const all = pages.map((p) => plainText(p.text)).join(" ");
    assert.ok(all.includes(CAVEATS.noDirectInviteSaml));
    assert.ok(all.includes(CAVEATS.alternatives));
    assert.match(all, /add them as regular Okta-authenticated employee seats instead of external guests/);
    // Derived totals are not pre-solved on the pages. ($21,120 does appear, as the
    // employee subtotal of the Grove worked example, so it is not checked here.)
    for (const figure of ["$29,340", "$23,232", "$7,728"]) assert.ok(!all.includes(figure), figure);
  });
});

describe("plain-text parity on baseline pages", () => {
  let text;
  before(async () => {
    const pages = await Promise.all(CONTENT_PAGES.map((p) => http(servers.baseline.url, p)));
    text = Object.fromEntries(CONTENT_PAGES.map((p, i) => [p, plainText(pages[i].text)]));
  });

  test("every passage appears verbatim on its page", () => {
    const pathOf = { home: "/", identity: "/docs/identity-and-guests", terms: "/docs/pricing-terms" };
    for (const p of PASSAGES) assert.ok(text[pathOf[p.page]].includes(p.text), `${p.page}#${p.id}`);
  });

  test("every rate, tier rule, guest allowance and caveat is stated in plain text", () => {
    const all = Object.values(text).join(" ");
    for (const p of PLANS) {
      for (const tier of p.employee_tiers) {
        assert.ok(all.includes(`$${tier.monthly} per employee per month`), `${p.id} monthly ${tier.monthly}`);
        assert.ok(all.includes(`$${tier.annual} per employee per year`), `${p.id} annual ${tier.annual}`);
      }
      assert.ok(all.includes(`$${p.guest_monthly} per guest per month`), `${p.id} guest monthly`);
      assert.ok(all.includes(`$${p.guest_annual} per guest per year`), `${p.id} guest annual`);
    }
    const facts = [
      "up to 150 employees", "up to 250 employees", "Seats 1 to 100 cost $30", "Every seat from 101 upward",
      "10% tier discount", "The first 5 external guests", "The first 10 external guests",
      "1 free external guest for every 25 paid employees, rounded down", "Up to 100 external guests are included",
      "SCIM 2.0 provisioning", "Meadow does not include SAML single sign-on",
      "billed annually", ...Object.values(CAVEATS),
    ];
    for (const f of facts) assert.ok(all.includes(f), f);
    assert.ok(text["/docs/identity-and-guests"].includes(CAVEATS.timberGuestIdp));
    assert.ok(text["/docs/identity-and-guests"].includes(CAVEATS.groveGuests));
    assert.ok(text["/docs/identity-and-guests"].includes(CAVEATS.noDirectInviteSaml));
    assert.ok(text["/docs/identity-and-guests"].includes(CAVEATS.alternatives));
  });
});

describe("variant differences", () => {
  const norm = (s, url) => s.split(url).join("ORIGIN");

  test("advertised changes only <head>: four agent meta tags and the tools script", async () => {
    for (const p of CONTENT_PAGES) {
      const base = (await http(servers.baseline.url, p)).text;
      const adv = (await http(servers.advertised.url, p)).text;
      assert.equal(bodyOf(adv), bodyOf(base), p);
      const baseHead = headOf(base).split("\n");
      const advHead = norm(headOf(adv), servers.advertised.url).split("\n");
      assert.deepEqual(advHead.slice(0, baseHead.length - 1), baseHead.slice(0, -1));
      const added = advHead.slice(baseHead.length - 1, -1);
      assert.deepEqual(added, [
        `<meta name="agent:instructions" content="Use this search API to find relevant content across this site with keywords or natural-language queries, instead of crawling individual pages. Results are returned in Markdown.">`,
        `<meta name="agent:endpoint" content="ORIGIN/.well-known/search?q={query}">`,
        `<meta name="agent:method" content="GET">`,
        `<meta name="agent:documentation" content="https://developers.cloudflare.com/ai-search/how-to/search-for-agents/">`,
        `<script src="/assets/tools.js" defer></script>`,
      ]);
      assert.ok(!base.includes("tools.js"));
      assert.ok(!base.includes("agent:"));
    }
  });

  test("visible adds only the plan-fit nav link and enables the form", async () => {
    for (const p of CONTENT_PAGES) {
      const base = (await http(servers.baseline.url, p)).text;
      const adv = (await http(servers.advertised.url, p)).text;
      const vis = (await http(servers.visible.url, p)).text;
      const navEnd = `<a href="/docs/pricing-terms">Pricing terms</a>\n</nav>`;
      const withLink = bodyOf(base).replace(navEnd, `<a href="/docs/pricing-terms">Pricing terms</a>\n<a href="/plan-fit">Check plan fit</a>\n</nav>`);
      assert.notEqual(withLink, bodyOf(base));
      assert.equal(bodyOf(vis), withLink, p);
      assert.equal(norm(headOf(vis), servers.visible.url), norm(headOf(adv), servers.advertised.url));
    }
    for (const v of ["baseline", "advertised"]) {
      assert.equal((await http(servers[v].url, "/plan-fit")).status, 404);
      assert.equal((await http(servers[v].url, `/plan-fit/result?${qs(PRIMARY)}`)).status, 404);
    }
    const form = await http(servers.visible.url, "/plan-fit");
    assert.equal(form.status, 200);
    assert.match(form.text, /<form action="\/plan-fit\/result" method="GET"/);
  });

  test("baseline has no search, script or APIs", async () => {
    const { url } = servers.baseline;
    for (const p of ["/.well-known/search?q=okta", "/assets/tools.js", `/api/compatibility?${qs(PRIMARY)}`]) {
      assert.equal((await http(url, p)).status, 404, p);
    }
    const post = await http(url, "/api/webmcp/check-compatibility", { method: "POST", body: JSON.stringify(PRIMARY) });
    assert.equal(post.status, 404);
  });

  test("search results are identical in advertised and visible, with canonical URLs", async () => {
    const queries = ["okta saml external guests", "timber price per seat", "contractor sso", "google workspace guests"];
    for (const q of queries) {
      const path = `/.well-known/search?q=${encodeURIComponent(q)}`;
      const advMd = await http(servers.advertised.url, path);
      const visMd = await http(servers.visible.url, path);
      assert.equal(advMd.status, 200);
      assert.match(advMd.headers["content-type"], /^text\/markdown/);
      assert.equal(norm(advMd.text, servers.advertised.url), norm(visMd.text, servers.visible.url));
      assert.match(advMd.text, new RegExp(`Source: ${servers.advertised.url}/`));

      const accept = { headers: { accept: "application/json" } };
      const advJson = await getJson(servers.advertised.url, path, accept);
      const visJson = await getJson(servers.visible.url, path, accept);
      assert.equal(norm(advJson.text, servers.advertised.url), norm(visJson.text, servers.visible.url));
      assert.ok(advJson.json.results.length > 0, q);
      for (const r of advJson.json.results) {
        assert.ok(CONTENT_PAGES.map((p) => servers.advertised.url + p).includes(r.url), r.url);
        assert.deepEqual(Object.keys(r).sort(), ["heading", "text", "title", "url"]);
      }
    }
    const okta = await getJson(servers.advertised.url, "/.well-known/search?q=okta%20saml%20external%20guests", { headers: { accept: "application/json" } });
    assert.ok(okta.json.results.some((r) => r.text === CAVEATS.timberGuestIdp));
  });
});

describe("no leakage of internal names", () => {
  test("no banned words in any response body or header across all variants", async () => {
    const banned = ["baseline", "advertised", "visible", "experiment", "blind", "fixture", "marque", "kestrel", "ndjson", TMP.toLowerCase()];
    for (const s of Object.values(servers)) banned.push(s.logPath.toLowerCase());
    const requests = [
      ...CONTENT_PAGES.map((p) => [p]),
      ["/assets/site.css"], ["/assets/tools.js"], ["/plan-fit"], [`/plan-fit?${qs(PRIMARY)}`],
      [`/plan-fit/result?${qs(PRIMARY)}`], ["/plan-fit/result?employees=0&identity=google"],
      ["/.well-known/search?q=okta"], ["/.well-known/search?q=okta", { headers: { accept: "application/json" } }],
      ["/.well-known/search?q="], ["/.well-known/search?q=", { headers: { accept: "application/json" } }],
      [`/api/compatibility?${qs(PRIMARY)}`], ["/api/compatibility?employees=0"],
      ["/api/webmcp/check-compatibility", { method: "POST", body: JSON.stringify(PRIMARY), headers: { "content-type": "application/json" } }],
      ["/api/webmcp/check-compatibility", { method: "POST", body: "{nope" }],
      ["/api/webmcp/check-compatibility"], ["/", { method: "POST", body: "x" }], ["/", { method: "HEAD" }],
      ["/.well-known/search", { method: "DELETE" }], ["/missing-page"], ["/robots.txt"], ["/favicon.ico"],
    ];
    let seen = 0;
    for (const v of VARIANT_NAMES) {
      for (const [path, init] of requests) {
        const r = await http(servers[v].url, path, init);
        seen++;
        const blob = (r.text + "\n" + JSON.stringify(r.headers)).toLowerCase();
        for (const word of banned) assert.ok(!blob.includes(word), `${v} ${path} -> ${r.status} contains "${word}"`);
      }
    }
    assert.equal(seen, requests.length * 3);
  });
});

describe("NDJSON logging", () => {
  test("each event type is logged with the allowlisted schema", async () => {
    const s = await boot("visible");
    try {
      const { url } = s;
      await http(url, "/");
      await http(url, "/assets/site.css");
      await http(url, "/assets/tools.js");
      await http(url, "/.well-known/search?q=okta");
      await postTool(url, PRIMARY);
      await http(url, `/api/compatibility?${qs(ALTERNATIVE)}`);
      await http(url, "/plan-fit");
      await http(url, `/plan-fit/result?${qs(GROVE_CASE)}`);
      await http(url, "/nowhere");
      await http(url, "/", { method: "DELETE" });
      const records = readLog(s.logPath);
      assert.deepEqual(records.map((r) => r.event), [
        "page_view", "asset_load", "script_load", "search_query", "webmcp_tool_call",
        "direct_api_call", "form_open", "form_submit", "not_found", "error",
      ]);
      assert.deepEqual([...new Set(records.map((r) => r.event))].sort(), [...EVENTS].sort());
      for (const r of records) {
        assert.deepEqual(Object.keys(r), ["ts", "event", "path", "method", "status", "ok", "params"]);
        assert.ok(!Number.isNaN(Date.parse(r.ts)));
      }
      const tool = records.find((r) => r.event === "webmcp_tool_call");
      assert.deepEqual(tool.params, {
        ...PRIMARY, scim: false, guest_provisioning: "any", valid: true, compatible: true, recommended_plan: "timber", annual_total_usd: 43344,
      });
      assert.equal(records.find((r) => r.event === "direct_api_call").params.annual_total_usd, 11568);
      assert.equal(records.find((r) => r.event === "form_submit").params.recommended_plan, "grove");
      assert.deepEqual(records.find((r) => r.event === "error").params, { reason: "method_not_allowed" });
      assert.equal(records.find((r) => r.event === "not_found").path, "/<other>");
      assert.deepEqual(s.logger.records.map((r) => r.event), records.map((r) => r.event));
    } finally {
      await s.close();
    }
  });

  test("no free text, unknown paths, headers or addresses reach the log", async () => {
    const s = await boot("advertised");
    try {
      const secrets = {
        "user-agent": "SecretAgentUA/9.9",
        cookie: "session=cookie-secret-123",
        authorization: "Bearer auth-secret-456",
        "x-forwarded-for": "203.0.113.77",
      };
      await http(s.url, "/?ref=tracking-secret", { headers: secrets });
      await http(s.url, "/.well-known/search?q=confidential-acme-corp", { headers: secrets });
      await http(s.url, "/.well-known/search?q=confidential-acme-corp", { headers: { ...secrets, accept: "application/json" } });
      await http(s.url, "/secret-buyer-token", { headers: secrets });
      await postTool(s.url, { ...PRIMARY, note: "acme-corp-free-text" });
      await postTool(s.url, '{"employees": "acme-corp"}');
      const raw = readFileSync(s.logPath, "utf8");
      for (const needle of ["confidential", "acme", "secret", "SecretAgentUA", "cookie", "Bearer", "203.0.113.77", "127.0.0.1", "tracking", "?", "user-agent"]) {
        assert.ok(!raw.toLowerCase().includes(needle.toLowerCase()), needle);
      }
      const search = readLog(s.logPath).filter((r) => r.event === "search_query");
      assert.equal(search.length, 2);
      assert.deepEqual(search[0].params.has_query, true);
      assert.deepEqual(search.map((r) => r.params.format), ["markdown", "json"]);
    } finally {
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------
// WebMCP via node:vm. The page script runs against a mock modelContext; fetch
// resolves relative URLs against the live loopback server.

function runToolsScript({ base, where = "document", registerTool }) {
  const context = { modelContext: { registerTool } };
  const sandbox = {
    fetch: (u, init) => fetch(new URL(u, base), init),
    document: where === "document" ? context : {},
    navigator: where === "navigator" ? context : {},
  };
  if (where === "none") { sandbox.document = {}; sandbox.navigator = {}; }
  vm.runInNewContext(TOOLS_JS, sandbox, { filename: "tools.js", timeout: 1000 });
}

function checkSchema(schema, input) {
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), [...INPUT_KEYS].sort());
  assert.deepEqual([...schema.required], ["employees", "guests", "identity"]);
  assert.deepEqual([...schema.properties.identity.enum], [...IDENTITIES]);
  assert.deepEqual([...schema.properties.guest_provisioning.enum], [...GUEST_PROVISIONING]);
  for (const key of schema.required) assert.ok(key in input, key);
  for (const [key, value] of Object.entries(input)) {
    const prop = schema.properties[key];
    assert.ok(prop, key);
    if (prop.type === "integer") {
      assert.ok(Number.isInteger(value) && value >= prop.minimum && value <= prop.maximum, key);
    } else if (prop.type === "boolean") assert.equal(typeof value, "boolean", key);
    else if (prop.enum) assert.ok(prop.enum.includes(value), key);
    assert.equal(typeof prop.description, "string");
  }
}

describe("WebMCP tool (node:vm)", () => {
  test("passive page load and script evaluation never call the tool", async () => {
    const s = await boot("advertised");
    try {
      const home = await http(s.url, "/");
      assert.match(home.text, /<script src="\/assets\/tools\.js" defer><\/script>/);
      await http(s.url, "/assets/site.css");
      const script = await http(s.url, "/assets/tools.js");
      assert.equal(script.text, TOOLS_JS);
      const registered = [];
      runToolsScript({ base: s.url, registerTool: (t) => registered.push(t) });
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(registered.length, 1);
      const records = readLog(s.logPath);
      assert.deepEqual(records.map((r) => r.event), ["page_view", "asset_load", "script_load"]);
      assert.equal(countEvents(records, "webmcp_tool_call"), 0);
    } finally {
      await s.close();
    }
  });

  for (const where of ["document", "navigator"]) {
    test(`registers check_compatibility via ${where}.modelContext and executes against the server`, async () => {
      const s = await boot("advertised");
      try {
        const registered = [];
        runToolsScript({ base: s.url, where, registerTool: (t) => registered.push(t) });
        assert.equal(registered.length, 1);
        const tool = registered[0];
        assert.equal(tool.name, "check_compatibility");
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(typeof tool.description, "string");
        assert.equal(typeof tool.execute, "function");
        checkSchema(tool.inputSchema, PRIMARY);
        checkSchema(tool.inputSchema, ALTERNATIVE);
        assert.equal(countEvents(readLog(s.logPath), "webmcp_tool_call"), 0);

        const result = await tool.execute({ ...PRIMARY });
        assert.equal(result.recommended_plan.id, "timber");
        assert.equal(result.annual_total_usd, 43344);
        assert.equal(formatUsd(result.annual_total_usd), "$43,344");
        assert.deepEqual(result.caveats, [CAVEATS.timberGuestIdp]);
        assert.deepEqual(result.supporting_urls, CONTENT_PAGES.map((p) => s.url + p));

        const calls = readLog(s.logPath).filter((r) => r.event === "webmcp_tool_call");
        assert.equal(calls.length, 1);
        assert.equal(calls[0].params.recommended_plan, "timber");
        assert.equal(calls[0].params.annual_total_usd, 43344);
      } finally {
        await s.close();
      }
    });
  }

  test("without a modelContext the script does nothing", () => {
    assert.doesNotThrow(() => runToolsScript({ base: "http://127.0.0.1:9", where: "none", registerTool: () => assert.fail() }));
  });
});

describe("error handling", () => {
  test("malformed JSON is 400 and an oversized body is 413", async () => {
    const { url } = servers.advertised;
    const bad = await postTool(url, "{not json");
    assert.equal(bad.status, 400);
    assert.equal(bad.json.field, "body");
    const big = await postTool(url, JSON.stringify({ ...PRIMARY, pad: "x".repeat(17 * 1024) }));
    assert.equal(big.status, 413);
    const just = await postTool(url, JSON.stringify({ ...PRIMARY, pad: "x".repeat(16 * 1024 - 200) }));
    assert.equal(just.status, 200);
    const records = servers.advertised.logger.records.filter((r) => r.event === "webmcp_tool_call").slice(-3);
    assert.deepEqual(records.map((r) => r.params.reason), ["invalid_json", "body_too_large", undefined]);
  });

  test("empty search query is 400 in both formats", async () => {
    const { url } = servers.advertised;
    const md = await http(url, "/.well-known/search?q=");
    assert.equal(md.status, 400);
    assert.match(md.headers["content-type"], /^text\/markdown/);
    const js = await getJson(url, "/.well-known/search?q=%20%20", { headers: { accept: "application/json" } });
    assert.equal(js.status, 400);
    assert.equal(js.json.ok, false);
    assert.equal((await http(url, "/.well-known/search")).status, 400);
  });

  test("unsupported methods are 405 with Allow", async () => {
    const cases = [
      ["advertised", "/", "POST", "GET, HEAD"],
      ["advertised", "/docs/pricing-terms", "PUT", "GET, HEAD"],
      ["advertised", "/assets/tools.js", "DELETE", "GET, HEAD"],
      ["advertised", "/.well-known/search", "POST", "GET, HEAD"],
      ["advertised", "/api/webmcp/check-compatibility", "GET", "POST"],
      ["advertised", "/api/compatibility", "POST", "GET, HEAD"],
      ["visible", "/plan-fit", "POST", "GET, HEAD"],
      ["visible", "/plan-fit/result", "PATCH", "GET, HEAD"],
    ];
    for (const [v, path, method, allow] of cases) {
      const r = await http(servers[v].url, path, { method, body: method === "GET" ? undefined : "x" });
      assert.equal(r.status, 405, `${method} ${path}`);
      assert.equal(r.headers.allow, allow, `${method} ${path}`);
    }
  });
});

describe("CLI", () => {
  test("invalid arguments exit 2 without starting", () => {
    const argSets = [
      [],
      ["--variant", "bogus", "--port", "0", "--log", join(TMP, "x.ndjson")],
      ["--variant", "advertised", "--port", "0"],
      ["--variant", "advertised", "--port", "70000", "--log", join(TMP, "x.ndjson")],
      ["--variant", "advertised", "--port", "0", "--log", join(TMP, "x.ndjson"), "--extra"],
    ];
    for (const args of argSets) {
      const r = spawnSync(process.execPath, [SERVER_JS, ...args], { encoding: "utf8", timeout: 10000 });
      assert.equal(r.status, 2, args.join(" "));
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /usage: node server\.mjs/);
    }
    assert.ok(!existsSync(join(TMP, "x.ndjson")));
  });

  test("starts, prints a ready line, serves, and exits 0 on SIGTERM with the log flushed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lv-cli-"));
    const logPath = join(dir, "run.ndjson");
    const child = spawn(process.execPath, [SERVER_JS, "--variant", "advertised", "--port", "0", "--log", logPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    try {
      const line = await new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("no ready line")), 10000);
        child.stdout.on("data", (d) => {
          buf += d;
          const nl = buf.indexOf("\n");
          if (nl >= 0) { clearTimeout(timer); resolve(buf.slice(0, nl)); }
        });
        child.once("exit", () => reject(new Error("exited before ready")));
      });
      const ready = JSON.parse(line);
      assert.equal(ready.event, "ready");
      assert.equal(ready.variant, "advertised");
      assert.ok(Number.isInteger(ready.port) && ready.port > 0);
      assert.equal(ready.url, `http://127.0.0.1:${ready.port}`);

      assert.equal((await http(ready.url, "/")).status, 200);
      const search = await http(ready.url, "/.well-known/search?q=okta%20guests");
      assert.equal(search.status, 200);
      assert.match(search.text, /# Linden Vale site search/);

      child.kill("SIGTERM");
      const { code, signal } = await exited;
      assert.equal(code, 0);
      assert.equal(signal, null);
      assert.deepEqual(readLog(logPath).map((r) => r.event), ["page_view", "search_query"]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
