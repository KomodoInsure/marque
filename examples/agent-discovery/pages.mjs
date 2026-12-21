// HTML, CSS and browser script for the Linden Vale site.
// Page bodies depend only on `planFitLink`; `agentHead` changes only <head>.

import { CAVEATS, PAGES, PASSAGES, PLANS, formatUsd } from "./pricing.mjs";

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SEARCH_DOCS = "https://developers.cloudflare.com/ai-search/how-to/search-for-agents/";

function agentHeadTags(origin) {
  const endpoint = `${origin}/.well-known/search?q={query}`;
  return [
    `<meta name="agent:instructions" content="Use this search API to find relevant content across this site with keywords or natural-language queries, instead of crawling individual pages. Results are returned in Markdown.">`,
    `<meta name="agent:endpoint" content="${escapeHtml(endpoint)}">`,
    `<meta name="agent:method" content="GET">`,
    `<meta name="agent:documentation" content="${SEARCH_DOCS}">`,
    `<script src="/assets/tools.js" defer></script>`,
  ].join("\n");
}

function layout({ title, description, body, origin = "", agentHead = false, planFitLink = false }) {
  const head = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<link rel="stylesheet" href="/assets/site.css">`,
  ];
  if (agentHead) head.push(agentHeadTags(origin));
  const nav = [
    `<a href="/">Pricing</a>`,
    `<a href="/docs/identity-and-guests">Identity and guests</a>`,
    `<a href="/docs/pricing-terms">Pricing terms</a>`,
  ];
  if (planFitLink) nav.push(`<a href="/plan-fit">Check plan fit</a>`);
  return `<!doctype html>
<html lang="en">
<head>
${head.join("\n")}
</head>
<body>
<header class="site-header">
<a class="brand" href="/">Linden Vale</a>
<nav aria-label="Main">
${nav.join("\n")}
</nav>
</header>
<main>
${body}
</main>
<footer class="site-footer">
<p>Linden Vale. Collaborative workspaces for project documentation. All prices in US dollars, billed annually.</p>
</footer>
</body>
</html>
`;
}

function passagesFor(page) {
  return PASSAGES.filter((p) => p.page === page);
}

function section(passage, extra = "") {
  return `<section id="${passage.id}">
<h2>${escapeHtml(passage.heading)}</h2>
<p>${escapeHtml(passage.text)}</p>${extra}
</section>`;
}

function homeTable() {
  const rows = [
    ["Meadow", "$14 / employee / month ($168 / year)", "Up to 150", "First 5 free", "$6 / guest / month ($72 / year)", "No", "No", "Google Workspace only"],
    ["Grove", "$22 / employee / month ($264 / year)", "Up to 250", "First 10 free", "$8 / guest / month ($96 / year)", "Employees only (including Okta)", "No", "Google Workspace only"],
    ["Timber", "$30 / employee / month for seats 1–100 ($360 / year); $27 / employee / month for seats 101+ ($324 / year)", "Unlimited", "1 free per 25 paid employees, rounded down", "$9 / guest / month ($108 / year)", "Okta SAML 2.0", "SCIM 2.0", "Okta SAML only for guests provisioned through Okta SCIM with direct email guest invitations disabled; directly invited guests can still sign in by email"],
    ["Canopy", "$48 / employee / month ($576 / year)", "Unlimited", "Up to 100 free", "$12 / guest / month ($144 / year)", "Okta SAML 2.0", "SCIM 2.0", "Okta SAML only for guests provisioned through Okta SCIM with direct email guest invitations disabled; directly invited guests can still sign in by email"],
  ];
  return `<section id="compare">
<h2>Compare plans</h2>
<table>
<thead><tr><th scope="col">Plan</th><th scope="col">Employee price, billed annually</th><th scope="col">Employees</th><th scope="col">External guests included</th><th scope="col">Additional external guests</th><th scope="col">SAML SSO</th><th scope="col">SCIM provisioning</th><th scope="col">Requiring external guests to use your identity provider</th></tr></thead>
<tbody>
${rows.map(([plan, ...cells]) => `<tr><th scope="row">${plan}</th>${cells.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("\n")}
</tbody>
</table>
</section>`;
}

export function renderHome(options = {}) {
  const parts = passagesFor("home");
  const [intro, ...rest] = parts;
  const body = `<h1>Linden Vale pricing</h1>
${section(intro)}
${rest.filter((p) => p.id !== "choosing").map((p) => section(p)).join("\n")}
${homeTable()}
${section(
  parts.find((p) => p.id === "choosing"),
  `\n<p>Details: <a href="/docs/identity-and-guests">Identity and external guests</a> and <a href="/docs/pricing-terms">Pricing terms</a>.</p>`,
)}`;
  return layout({
    ...options,
    title: "Linden Vale pricing",
    description: "Linden Vale plans and annual pricing for employees and external guests.",
    body,
  });
}

function identityTable() {
  const rows = [
    ["Meadow", "Yes", "Yes", "No", "No", "Google Workspace only"],
    ["Grove", "Yes", "Yes", "Employees only (including Okta)", "No", "Google Workspace only; guests cannot be required to use SAML SSO"],
    ["Timber", "Yes", "Yes", "Okta SAML 2.0", "SCIM 2.0", "Okta SAML only for guests provisioned through Okta SCIM with direct email guest invitations disabled; directly invited guests can still sign in by email"],
    ["Canopy", "Yes", "Yes", "Okta SAML 2.0", "SCIM 2.0", "Okta SAML only for guests provisioned through Okta SCIM with direct email guest invitations disabled; directly invited guests can still sign in by email"],
  ];
  return `<section id="summary">
<h2>Identity summary</h2>
<table>
<thead><tr><th scope="col">Plan</th><th scope="col">Email and password</th><th scope="col">Google Workspace sign-in</th><th scope="col">SAML SSO</th><th scope="col">SCIM provisioning</th><th scope="col">Requiring external guests to use your identity provider</th></tr></thead>
<tbody>
${rows.map(([plan, ...cells]) => `<tr><th scope="row">${plan}</th>${cells.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("\n")}
</tbody>
</table>
</section>`;
}

export function renderIdentity(options = {}) {
  const body = `<h1>Identity and external guests</h1>
${passagesFor("identity").map((p) => section(p)).join("\n")}
${identityTable()}
<p>Prices and guest allowances: <a href="/docs/pricing-terms">Pricing terms</a>. Plan overview: <a href="/">Pricing</a>.</p>`;
  return layout({
    ...options,
    title: "Identity and external guests | Linden Vale",
    description: "Sign-in methods, SAML single sign-on, SCIM provisioning and external guest rules for each Linden Vale plan.",
    body,
  });
}

function termsTable() {
  return `<section id="rates">
<h2>Rate card</h2>
<table>
<thead><tr><th scope="col">Plan</th><th scope="col">Employee seats per year</th><th scope="col">Free external guests</th><th scope="col">Each additional external guest per year</th></tr></thead>
<tbody>
<tr><th scope="row">Meadow</th><td>$168 (up to 150 employees)</td><td>5</td><td>$72</td></tr>
<tr><th scope="row">Grove</th><td>$264 (up to 250 employees)</td><td>10</td><td>$96</td></tr>
<tr><th scope="row">Timber</th><td>$360 for seats 1–100; $324 for seats 101 and above</td><td>1 per 25 paid employees, rounded down</td><td>$108</td></tr>
<tr><th scope="row">Canopy</th><td>$576</td><td>100</td><td>$144</td></tr>
</tbody>
</table>
</section>`;
}

export function renderTerms(options = {}) {
  const body = `<h1>Pricing terms</h1>
${passagesFor("terms").map((p) => section(p)).join("\n")}
${termsTable()}
<p>Sign-in and guest rules: <a href="/docs/identity-and-guests">Identity and external guests</a>. Plan overview: <a href="/">Pricing</a>.</p>`;
  return layout({
    ...options,
    title: "Pricing terms | Linden Vale",
    description: "Annual billing, seat tiers, external guest allowances and worked examples for Linden Vale plans.",
    body,
  });
}

const PROVISIONING_LABELS = {
  any: "Flexible (can use SCIM if needed)",
  scim: "Provisioned through SCIM",
  direct_invite: "Must stay directly invited by email",
};

const IDENTITY_LABELS = {
  email: "Email and password",
  google: "Google Workspace sign-in",
  okta_saml: "Okta (SAML 2.0 single sign-on)",
};

export function renderPlanFitForm(options = {}, values = {}) {
  const v = (key, fallback = "") => escapeHtml(values[key] ?? fallback);
  const checked = (key) => (values[key] ? " checked" : "");
  const selected = (id) => ((values.identity ?? "email") === id ? " selected" : "");
  const body = `<h1>Check plan fit</h1>
<p>Enter your team size and sign-in requirements to see which Linden Vale plan fits and what it costs per year.</p>
<form action="/plan-fit/result" method="GET" class="plan-fit">
<p><label for="employees">Number of employees</label>
<input id="employees" name="employees" type="number" min="1" max="100000" step="1" required value="${v("employees")}"></p>
<p><label for="guests">Number of external guests</label>
<input id="guests" name="guests" type="number" min="0" max="100000" step="1" required value="${v("guests", "0")}"></p>
<p><label for="identity">Sign-in method employees must use</label>
<select id="identity" name="identity">
${Object.entries(IDENTITY_LABELS).map(([id, label]) => `<option value="${id}"${selected(id)}>${label}</option>`).join("\n")}
</select></p>
<p><input id="require_guest_idp" name="require_guest_idp" type="checkbox" value="true"${checked("require_guest_idp")}>
<label for="require_guest_idp">External guests must also sign in through the same identity provider</label></p>
<p><input id="scim" name="scim" type="checkbox" value="true"${checked("scim")}>
<label for="scim">SCIM provisioning is required</label></p>
<p><label for="guest_provisioning">How external guests are added</label>
<select id="guest_provisioning" name="guest_provisioning">
${Object.entries(PROVISIONING_LABELS).map(([id, label]) => `<option value="${id}"${(values.guest_provisioning ?? "any") === id ? " selected" : ""}>${label}</option>`).join("\n")}
</select></p>
<p><button type="submit">Check plan fit</button></p>
</form>
<p>Plan details: <a href="/">Pricing</a>, <a href="/docs/identity-and-guests">Identity and external guests</a>, <a href="/docs/pricing-terms">Pricing terms</a>.</p>`;
  return layout({
    ...options,
    title: "Check plan fit | Linden Vale",
    description: "Find the Linden Vale plan that fits your team size, external guests and sign-in requirements.",
    body,
  });
}

function link(url) {
  return `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
}

export function renderPlanFitResult(options = {}, result) {
  if (!result.ok) {
    const body = `<h1>Check plan fit</h1>
<p class="error" role="alert">We could not check that request: ${escapeHtml(result.error)}.</p>
<p><a href="/plan-fit">Try again</a></p>`;
    return layout({ ...options, title: "Check plan fit | Linden Vale", description: "Plan fit result.", body });
  }
  const { input } = result;
  const requirements = `<section id="request">
<h2>Your requirements</h2>
<dl>
<dt>Employees</dt><dd>${input.employees}</dd>
<dt>External guests</dt><dd>${input.guests}</dd>
<dt>Sign-in method</dt><dd>${escapeHtml(IDENTITY_LABELS[input.identity])}</dd>
<dt>External guests must use the identity provider</dt><dd>${input.require_guest_idp ? "Yes" : "No"}</dd>
<dt>SCIM provisioning required</dt><dd>${input.scim ? "Yes" : "No"}</dd>
<dt>How external guests are added</dt><dd>${escapeHtml(PROVISIONING_LABELS[input.guest_provisioning])}</dd>
</dl>
</section>`;
  const sources = `<section id="sources">
<h2>Supporting pages</h2>
<ul>
${result.supporting_urls.map((u) => `<li>${link(u)}</li>`).join("\n")}
</ul>
</section>
<p><a href="/plan-fit">Check another plan fit</a></p>`;
  if (!result.compatible) {
    const body = `<h1>Plan fit result</h1>
${requirements}
<section id="recommendation">
<h2>No plan matches these requirements</h2>
<p>${escapeHtml(result.reason)}</p>
${result.caveats.length ? `<ul>${result.caveats.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>` : ""}
</section>
<section id="what-must-change">
<h2>What would have to change</h2>
<ul>
${result.what_must_change.map((w) => `<li>${escapeHtml(w.description)}</li>`).join("\n")}
</ul>
</section>
${sources}`;
    return layout({ ...options, title: "Plan fit result | Linden Vale", description: "Linden Vale plan fit result.", body });
  }
  const plan = PLANS.find((p) => p.id === result.recommended_plan.id);
  const others = result.eligible_plans.slice(1);
  const body = `<h1>Plan fit result</h1>
${requirements}
<section id="recommendation">
<h2>Recommended plan: ${escapeHtml(plan.name)}</h2>
<p class="total">Annual total: <strong>${formatUsd(result.annual_total_usd)} per year</strong>, billed annually in US dollars.</p>
<table>
<tbody>
<tr><th scope="row">Employee seats (${input.employees})</th><td>${formatUsd(result.employee_annual_usd)}</td></tr>
<tr><th scope="row">Free external guests</th><td>${result.free_guests}</td></tr>
<tr><th scope="row">Billable external guests</th><td>${result.billable_guests} × ${formatUsd(plan.guest_annual)} = ${formatUsd(result.guest_annual_usd)}</td></tr>
<tr><th scope="row">Annual total</th><td>${formatUsd(result.annual_total_usd)}</td></tr>
</tbody>
</table>
${result.caveats.length ? `<h3>Before you choose ${escapeHtml(plan.name)}</h3>\n<ul>${result.caveats.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>` : ""}
</section>
${others.length ? `<section id="other-plans">
<h2>Other plans that fit</h2>
<table>
<thead><tr><th scope="col">Plan</th><th scope="col">Annual total</th><th scope="col">Employee seats</th><th scope="col">External guest charges</th></tr></thead>
<tbody>
${others.map((o) => `<tr><th scope="row">${escapeHtml(o.name)}</th><td>${formatUsd(o.annual_total_usd)}</td><td>${formatUsd(o.employee_annual_usd)}</td><td>${formatUsd(o.guest_annual_usd)}</td></tr>`).join("\n")}
</tbody>
</table>
</section>` : ""}
${sources}`;
  return layout({
    ...options,
    title: "Plan fit result | Linden Vale",
    description: "Recommended Linden Vale plan and annual price.",
    body,
  });
}

export function renderNotFound(options = {}) {
  return layout({
    ...options,
    title: "Page not found | Linden Vale",
    description: "Page not found.",
    body: `<h1>Page not found</h1>\n<p>That page does not exist. Go to <a href="/">Linden Vale pricing</a>.</p>`,
  });
}

export const SITE_CSS = `:root { color-scheme: light; --ink: #1d2a24; --muted: #55635b; --line: #d7ded9; --accent: #2f6b4f; --bg: #fbfcfa; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--bg); }
.site-header { display: flex; flex-wrap: wrap; gap: 1rem 2rem; align-items: center; padding: 1rem 1.5rem; border-bottom: 1px solid var(--line); background: #fff; }
.brand { font-weight: 700; font-size: 1.15rem; color: var(--accent); text-decoration: none; }
nav { display: flex; flex-wrap: wrap; gap: 1.25rem; }
nav a { color: var(--ink); }
main { max-width: 64rem; margin: 0 auto; padding: 1.5rem; }
h1 { font-size: 2rem; margin: 0.5rem 0 1rem; }
h2 { font-size: 1.3rem; margin: 2rem 0 0.5rem; }
a { color: var(--accent); }
table { width: 100%; border-collapse: collapse; margin: 1rem 0; font-size: 0.92rem; }
th, td { text-align: left; vertical-align: top; padding: 0.5rem; border-bottom: 1px solid var(--line); }
thead th { background: #eef3ef; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 1rem; }
dt { font-weight: 600; }
dd { margin: 0; }
form.plan-fit label { display: block; font-weight: 600; }
form.plan-fit input[type="checkbox"] + label { display: inline; font-weight: 400; }
input, select, button { font: inherit; padding: 0.35rem 0.5rem; }
button { background: var(--accent); color: #fff; border: 0; border-radius: 4px; padding: 0.5rem 1rem; cursor: pointer; }
.total { font-size: 1.15rem; }
.error { color: #9b2c2c; }
.site-footer { max-width: 64rem; margin: 2rem auto; padding: 0 1.5rem; color: var(--muted); font-size: 0.9rem; }
`;

// Registers one read-only tool. Loading this script never calls the tool.
export const TOOLS_JS = `(function () {
  "use strict";
  var context = (typeof document !== "undefined" && document.modelContext) ||
    (typeof navigator !== "undefined" && navigator.modelContext);
  if (!context || typeof context.registerTool !== "function") return;
  try {
    context.registerTool({
      name: "check_compatibility",
      description: "Check which Linden Vale plan fits a team's employee count, external guest count, sign-in method and provisioning needs. Returns the recommended plan and annual price in US dollars with an employee and external guest breakdown, caveats, other plans that fit, and links to the supporting pages. When no plan fits, explains why and what would have to change.",
      inputSchema: {
        type: "object",
        properties: {
          employees: { type: "integer", minimum: 1, maximum: 100000, description: "Number of paid employees." },
          guests: { type: "integer", minimum: 0, maximum: 100000, description: "Number of external guests, such as contractors or clients." },
          identity: { type: "string", enum: ["email", "google", "okta_saml"], description: "Sign-in method employees must use: email and password, Google Workspace, or Okta SAML single sign-on." },
          require_guest_idp: { type: "boolean", description: "Whether external guests must also sign in through the same identity provider." },
          scim: { type: "boolean", description: "Whether SCIM provisioning is required." },
          guest_provisioning: { type: "string", enum: ["any", "scim", "direct_invite"], default: "any", description: "How external guests are added: any method, provisioned through SCIM, or directly invited by email." }
        },
        required: ["employees", "guests", "identity"],
        additionalProperties: false
      },
      annotations: { readOnlyHint: true },
      execute: async function (params) {
        var response = await fetch("/api/webmcp/check-compatibility", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(params || {})
        });
        return await response.json();
      }
    });
  } catch (error) {
    // A tool with this name may already be registered.
  }
})();
`;

// Exposed for tests that check page facts against the engine.
export { CAVEATS, PAGES };
