// Deterministic HTML fixtures for `marque check` (integration/check.test.mjs).
//
// Each fixture is small and exists to exercise one verdict path of the CLI:
// positive pricing/docs pages, OPT-01 (JS-registered actions vs. usable plain
// HTML equivalents), OPT-02 (empty app mounts / partial hydration), OPT-03
// (unfinished streamed Suspense), OPT-04 (CSS-hidden conflicting prices), and
// decoy markup that must never satisfy an assertion.
//
// Kestrel and Linden Vale pages are imported from their source modules so the
// checks run against the same HTML the rest of the repo uses.
import { ESTIMATOR_HTML, MIGRATION_HTML, PRICING_HTML } from "../site/pages.mjs";
import { renderHome, renderPlanFitForm } from "../../examples/agent-discovery/pages.mjs";

export { ESTIMATOR_HTML, MIGRATION_HTML, PRICING_HTML };

// ---------------------------------------------------------------------------
// Linden Vale (examples/agent-discovery). The "advertised" variant adds agent
// <head> tags, including <script src="/assets/tools.js">, which registers the
// JS-only `check_compatibility` tool. The "visible" variant also shows the
// plain /plan-fit form. LV_PLAIN_FORM is the form page without any script.

export const LV_ORIGIN = "http://127.0.0.1:8080";
const LV_AGENT = { agentHead: true, origin: LV_ORIGIN };

export const LV_ADVERTISED_HTML = renderHome(LV_AGENT);
export const LV_VISIBLE_HTML = renderPlanFitForm({ planFitLink: true, ...LV_AGENT });
export const LV_PLAIN_FORM_HTML = renderPlanFitForm({ planFitLink: true });

// ---------------------------------------------------------------------------
// Shared scaffolding. Every page carries removable weight (a stylesheet link,
// an inline style and an analytics script) so core produces a strictly
// smaller rewrite, and enough visible prose that it is not a shell.

const BLOAT_HEAD = `<link rel="stylesheet" href="/assets/site.css">
<style>body { font-family: system-ui, sans-serif; } .muted { color: #667; }</style>
<script src="/assets/analytics.js" defer></script>`;

const PROSE = `<p>Northwind Ledger keeps project budgets, approvals and invoices in one shared workspace for finance and operations teams.
Every plan includes unlimited projects, audit history and exports to CSV, and every invoice can be approved from email.</p>`;

function page({ title, head = "", body }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
${BLOAT_HEAD}
${head}
</head>
<body>
${body}
<script>window.dataLayer = window.dataLayer || []; dataLayer.push({ event: "view" });</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Positive: a complete server-rendered React (Next.js) pricing page. The mount
// is filled, __NEXT_DATA__ only repeats what is already visible, and the quote
// form is a real, enabled GET form.

export const SSR_PRICE = "$29/seat/mo";
export const SSR_GUEST_RESTRICTION = "Guests cannot approve invoices";
export const SSR_SOURCE_LINK = "/docs/billing-terms";
export const SSR_QUOTE_FORM = "GET:/quote";

export const SSR_REACT_HTML = page({
  title: "Northwind Ledger pricing",
  head: `<link rel="canonical" href="https://ledger.example/pricing">`,
  body: `<div id="__next">
<header><nav><a href="/">Home</a> <a href="/pricing">Pricing</a></nav></header>
<main>
<h1>Northwind Ledger pricing</h1>
${PROSE}
<table>
<tr><th>Plan</th><th>Price</th></tr>
<tr><td>Team</td><td>${SSR_PRICE}</td></tr>
</table>
<p>${SSR_GUEST_RESTRICTION}; they can view and comment only.</p>
<p>Source: <a href="${SSR_SOURCE_LINK}">Billing terms</a>.</p>
<form action="/quote" method="get">
<label for="seats">Seats</label> <input id="seats" name="seats" type="number" min="1" required>
<button type="submit">Get a quote</button>
</form>
</main>
</div>
<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"plan":"Team","price":"${SSR_PRICE}"}},"page":"/pricing","buildId":"b1"}</script>
<script src="/_next/static/chunks/main.js" defer></script>`,
});

// ---------------------------------------------------------------------------
// OPT-01: declarative tool and action-control usability.

export const TOOL_NAME = "check_compatibility";

function actionPage(title, actionMarkup) {
  return page({
    title,
    body: `<main>
<h1>${title}</h1>
${PROSE}
<p>Check which plan fits before you buy.</p>
${actionMarkup}
</main>`,
  });
}

const FIELDS = `<label for="employees">Employees</label> <input id="employees" name="employees" type="number" min="1">`;

/** A declarative <form toolname> that survives script removal. */
export const DECLARATIVE_TOOL_HTML = actionPage(
  "Declarative plan fit",
  `<form toolname="${TOOL_NAME}" tooldescription="Check plan fit" action="/plan-fit/result" method="GET">
${FIELDS}
<button type="submit">Check plan fit</button>
</form>`,
);

/** Plain HTML equivalent: an enabled /plan-fit form, no registration script. */
export const PLAIN_EQUIVALENT_HTML = actionPage(
  "Plan fit",
  `<form action="/plan-fit/result" method="GET">
${FIELDS}
<button type="submit">Check plan fit</button>
</form>
<p><a href="/plan-fit">Check plan fit</a></p>`,
);

/** Negative usability fixtures. Each one must never satisfy an action assertion. */
export const UNUSABLE_ACTIONS = Object.freeze({
  disabledButton: actionPage(
    "Disabled submit",
    `<form toolname="${TOOL_NAME}" action="/plan-fit/result" method="GET">
<button type="submit" disabled>Check plan fit</button>
</form>`,
  ),
  disabledFieldset: actionPage(
    "Disabled fieldset",
    `<form toolname="${TOOL_NAME}" action="/plan-fit/result" method="GET">
<fieldset disabled>
${FIELDS}
<button type="submit">Check plan fit</button>
</fieldset>
</form>`,
  ),
  hiddenForm: actionPage(
    "Hidden form",
    `<form hidden toolname="${TOOL_NAME}" action="/plan-fit/result" method="GET">
${FIELDS}
<button type="submit">Check plan fit</button>
</form>`,
  ),
  displayNoneForm: actionPage(
    "Display none form",
    `<form style="display:none" toolname="${TOOL_NAME}" action="/plan-fit/result" method="GET">
${FIELDS}
<button type="submit">Check plan fit</button>
</form>`,
  ),
  inertLinks: actionPage(
    "Inert links",
    `<p><a href="javascript:void(0)" data-href="/plan-fit">Check plan fit</a> or <a href="#">open plan fit</a>.</p>`,
  ),
  inertText: actionPage(
    "Inert text",
    `<p>Agents can call ${TOOL_NAME} or visit /plan-fit and /plan-fit/result to check plan fit.</p>`,
  ),
});

// ---------------------------------------------------------------------------
// OPT-02: long chrome, empty mount, price only in __NEXT_DATA__ (or a closed
// dialog). The visible header/nav/footer must not make the page look complete.

export const HIDDEN_PRICE = "$49/seat/mo";

const LONG_CHROME_HEADER = `<header>
<a href="/">Northwind Ledger</a>
<nav>
<a href="/product">Product overview and feature tour</a>
<a href="/solutions/finance">Solutions for finance teams</a>
<a href="/solutions/operations">Solutions for operations teams</a>
<a href="/customers">Customer stories and case studies</a>
<a href="/integrations">Integrations with accounting systems</a>
<a href="/security">Security, compliance and data residency</a>
</nav>
</header>`;

const LONG_CHROME_FOOTER = `<footer>
<p>Northwind Ledger helps finance and operations teams manage budgets, approvals and invoices together.</p>
<p><a href="/about">About us</a> <a href="/careers">Careers</a> <a href="/press">Press</a> <a href="/legal/terms">Terms of service</a> <a href="/legal/privacy">Privacy policy</a></p>
<p>Copyright 2026 Northwind Ledger. All rights reserved. Made for teams that close the books on time.</p>
</footer>`;

const NEXT_DATA = `<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"plans":[{"name":"Team","price":"${HIDDEN_PRICE}"}]}},"page":"/pricing","buildId":"b2"}</script>
<script src="/_next/static/chunks/pages/pricing.js" defer></script>`;

export const EMPTY_MOUNT_HTML = page({
  title: "Northwind Ledger pricing",
  body: `${LONG_CHROME_HEADER}
<main><div id="root"></div></main>
${LONG_CHROME_FOOTER}
${NEXT_DATA}`,
});

export const HIDDEN_DIALOG_HTML = page({
  title: "Northwind Ledger pricing",
  body: `${LONG_CHROME_HEADER}
<main><div id="root"></div>
<dialog id="pricing-modal"><h2>Team plan</h2><p>Team: ${HIDDEN_PRICE}</p></dialog>
<div class="modal" hidden><p>Team: ${HIDDEN_PRICE} billed monthly</p></div>
</main>
${LONG_CHROME_FOOTER}
${NEXT_DATA}`,
});

// ---------------------------------------------------------------------------
// OPT-03: unfinished streamed React Suspense. The resolved chunk sits in a
// hidden S:0 div and only $RC (script) swaps it into the B:0 boundary.

export const SUSPENSE_HTML = page({
  title: "Northwind Ledger pricing",
  body: `<main>
<h1>Northwind Ledger pricing</h1>
${PROSE}
<div id="root"><!--$?--><template id="B:0"></template><p>Loading pricing&hellip;</p><!--/$--></div>
</main>
<div hidden id="S:0"><p>Team: ${HIDDEN_PRICE}</p></div>
<script>$RC=function(b,c){/* swap boundary */};$RC("B:0","S:0")</script>`,
});

// ---------------------------------------------------------------------------
// Decoy markup: a price, a link and a form that exist only where a reader
// without script or CSS never sees or uses them.

export const DECOY_PRICE = "$77/seat/mo";
export const DECOY_LINK = "/decoy-terms";
export const DECOY_FORM = "POST:/decoy-quote";

export const DECOY_HTML = page({
  title: "Northwind Ledger plans",
  head: `<meta name="description" content="Team ${DECOY_PRICE} see ${DECOY_LINK}">
<meta property="og:url" content="https://ledger.example${DECOY_LINK}">
<script type="application/ld+json">{"@type":"Offer","price":"${DECOY_PRICE}","url":"${DECOY_LINK}"}</script>
<script>var price = "${DECOY_PRICE}"; document.write('<a href="${DECOY_LINK}">terms</a><form method="post" action="/decoy-quote"><button>Go</button></form>');</script>`,
  body: `<main>
<h1>Northwind Ledger plans</h1>
${PROSE}
<p>Contact sales for current pricing.</p>
<!-- Team ${DECOY_PRICE} <a href="${DECOY_LINK}">terms</a> <form method="post" action="/decoy-quote"></form> -->
<div data-price="${DECOY_PRICE}" data-href="${DECOY_LINK}" data-form="/decoy-quote">Plans overview</div>
<noscript><p>Team ${DECOY_PRICE}</p><a href="${DECOY_LINK}">terms</a><form method="post" action="/decoy-quote"><button>Quote</button></form></noscript>
<template><p>Team ${DECOY_PRICE}</p><a href="${DECOY_LINK}">terms</a><form method="post" action="/decoy-quote"><button>Quote</button></form></template>
<div aria-hidden="true"><p>Team ${DECOY_PRICE}</p><a href="${DECOY_LINK}">terms</a><form method="post" action="/decoy-quote"><input name="q"><button>Quote</button></form></div>
<div style="display:none"><p>Team ${DECOY_PRICE}</p><a href="${DECOY_LINK}">terms</a><form method="post" action="/decoy-quote"><input name="q"><button>Quote</button></form></div>
<dialog><p>Team ${DECOY_PRICE}</p><a href="${DECOY_LINK}">terms</a><form method="post" action="/decoy-quote"><input name="q"><button>Quote</button></form></dialog>
</main>`,
});

// ---------------------------------------------------------------------------
// Native submit controls. A form is usable only when it owns a visible,
// enabled native submit control (<button> with no/"submit" type, or
// <input type=submit|image>), by nesting or by a matching form="id".

const LV_SUBMIT = `<p><button type="submit">Check plan fit</button></p>`;
if (!LV_PLAIN_FORM_HTML.includes(LV_SUBMIT)) throw new Error("Linden Vale /plan-fit submit button markup changed");

/** Linden Vale /plan-fit with its only submit button deleted. */
export const LV_NO_SUBMIT_HTML = LV_PLAIN_FORM_HTML.replace(LV_SUBMIT, "");

const QUOTE_FIELDS = `<label for="seats">Seats</label> <input id="seats" name="seats" type="number" min="1">`;

export const SUBMIT_CONTROLS = Object.freeze({
  // Blocked: form_missing_native_submit
  jsOnlyButton: actionPage(
    "JS-only button",
    `<form action="/quote" method="GET">
${QUOTE_FIELDS}
<button type="button" onclick="go()">Submit</button>
</form>
<p><a href="/plan-fit">Check plan fit</a></p>`,
  ),
  detachedSubmit: actionPage(
    "Detached submit",
    `<form action="/quote" method="GET">
${QUOTE_FIELDS}
</form>
<p><button type="submit">Get quote</button></p>`,
  ),
  detachedOtherForm: actionPage(
    "Submit for another form",
    `<form id="pf" action="/quote" method="GET">
${QUOTE_FIELDS}
</form>
<button type="submit" form="other">Get quote</button>`,
  ),
  // Blocked: form_submit_hidden
  hiddenSubmit: actionPage(
    "Hidden submit",
    `<form action="/quote" method="GET">
${QUOTE_FIELDS}
<button type="submit" hidden>Get quote</button>
</form>`,
  ),
  // Pass
  defaultButton: actionPage(
    "Default button",
    `<form action="/quote" method="GET">
${QUOTE_FIELDS}
<button>Get quote</button>
</form>`,
  ),
  inputSubmit: actionPage(
    "Input submit",
    `<form action="/quote" method="GET">
${QUOTE_FIELDS}
<input type="submit" value="Go">
</form>`,
  ),
  associatedSubmit: actionPage(
    "Associated submit",
    `<form id="pf" action="/quote" method="GET">
${QUOTE_FIELDS}
</form>
<p><button type="submit" form="pf">Get quote</button></p>`,
  ),
});

/** Declarative tool form with fields but no native submit control. */
export const DECLARATIVE_NO_SUBMIT_HTML = actionPage(
  "Declarative plan fit without submit",
  `<form toolname="${TOOL_NAME}" tooldescription="Check plan fit" action="/plan-fit/result" method="GET">
${FIELDS}
<button type="button" onclick="go()">Check plan fit</button>
</form>`,
);

// ---------------------------------------------------------------------------
// Wave 2 regressions. Inline <style> hiding the checker cannot evaluate
// (compound, :not(), attribute and @media selectors) must surface as review,
// as must short non-price copy a simple rule hid. Ordinary layout/print CSS
// and an external stylesheet must not.

function stylePage({ title = "Kestrel plans", style, body = "" }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<link rel="stylesheet" href="/app.css">
<style>${style}</style>
<script src="/assets/analytics.js" defer></script>
</head>
<body>
<main>
<h1>${title}</h1>
${PROSE}
${body}
</main>
</body>
</html>
`;
}

/** [label, inline CSS, hidden markup, selector the finding must name intact]. */
export const UNPARSED_HIDING_CSS = Object.freeze([
  ["body:not(.annual) descendant", "body:not(.annual) .annual { display: none; }",
    `<p class="annual">Annual billing is $190/seat/yr.</p>`, "body:not(.annual) .annual"],
  ["compound descendant", ".pricing .legacy-tier { display: none; }",
    `<div class="pricing"><p class="legacy-tier">Legacy tier: $15/seat/mo.</p></div>`, ".pricing .legacy-tier"],
  ["attribute selector", "[data-retired] { display: none; }",
    `<p data-retired>Retired: SSO included on Starter.</p>`, "[data-retired]"],
  ["@media screen block", "@media screen { .print-old { display: none; } }",
    `<p class="print-old">Old plan copy for print.</p>`, "@media screen"],
  [":not() with a selector list", "body:not(.a, .b) .old { display: none; }",
    `<p class="old">Old plan: unlimited guests.</p>`, "body:not(.a, .b) .old"],
].map(([label, css, markup, selector]) => Object.freeze({ label, selector, html: stylePage({ style: css, body: markup }) })));

/** Short non-currency copy hidden by a simple class rule. */
export const SHORT_REVEALED_HTML = Object.freeze({
  displayNone: stylePage({ style: ".retired{display:none}", body: `<p class="retired">SSO included on Starter.</p>` }),
  displayNoneVisibilityVisible: stylePage({
    style: ".retired{display:none; visibility:visible;}",
    body: `<p class="retired">SSO included on Starter.</p>`,
  }),
});

/** Control: layout, print-only and [hidden] CSS plus an external stylesheet. Must pass. */
export const ORDINARY_CSS_HTML = stylePage({
  style: "body { margin: 0; } @media (max-width: 600px) { .card { padding: 8px; } } @media print { .no-print { display: none; } } [hidden] { display: none; }",
  body: `<div class="card"><p>Team is $19/seat/mo, billed monthly.</p></div>
<p class="no-print">Questions? Use the contact form.</p>`,
});

/** Declarative tool form whose action is a javascript: URL: never a usable tool. */
export const DECLARATIVE_INERT_ACTION_HTML = actionPage(
  "Declarative plan fit with an inert action",
  `<form toolname="${TOOL_NAME}" action="javascript:void(0)" method="POST">
<input name="seats">
<button type="submit">Check</button>
</form>`,
);

/** Adversarial selectors carrying tag syntax and an absolute URL. Must not leak into output. */
export const ADVERSARIAL_SELECTOR_HTML = stylePage({
  style: `[title="<a href"] .q, a[href^="https://evil.example/x"] { display: none; }`,
  body: `<p title="<a href"><span class="q">Retired quote copy.</span></p>
<p><a href="https://evil.example/x">Old partner offer</a></p>`,
});

// ---------------------------------------------------------------------------
// Wave 3 regressions. Framework mounts whose only content is chrome, an empty
// div and a closed <dialog> are partial hydration, not a complete page.

/** Exact blocker repro: #__next, outside cookie banner, __NEXT_DATA__. */
export const NEXT_CHROME_DIALOG_HTML = `<!doctype html><style>b{}</style><div id="__next"><nav>Home Docs Pricing</nav><div></div><dialog>$49</dialog><footer>Corp 2026</footer></div><div>We use cookies on this site.</div><script id="__NEXT_DATA__" type="application/json">{"p":"$49"}</script>`;

/**
 * The same shape under another framework mount id, with no outside div. The
 * page still carries script (hydration data or an app bundle): a zero-script
 * static page is intentionally not flagged.
 */
export const chromeDialogMount = (id, script) =>
  `<!doctype html><style>b{}</style><div id="${id}"><nav>Home Docs Pricing</nav><div></div><dialog>$49</dialog><footer>Corp 2026</footer></div>${script}`;
export const NUXT_DATA_SCRIPT = `<script id="__NUXT_DATA__" type="application/json">{"p":"$49"}</script>`;
export const APP_BUNDLE_SCRIPT = `<script src="/app.js"></script>`;

/** Control: a filled #__next (>= 200 non-chrome chars) plus an unrelated empty #app mount. Must pass. */
export const SSR_WITH_EMPTY_APP_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Kestrel pricing</title>
<style>body { margin: 0; }</style></head><body>
<div id="__next"><nav><a href="/">Home</a> <a href="/docs">Docs</a> <a href="/pricing">Pricing</a></nav>
<main><h1>Kestrel pricing</h1>
<p>Kestrel Team costs $19/seat/mo billed monthly and includes unlimited projects, shared dashboards and exports to CSV for every workspace.</p>
<p>Kestrel Business costs $49/seat/mo and adds SSO, audit logs, approval workflows and priority support with a four hour response target.</p>
</main>
<footer>Corp 2026</footer></div>
<div id="app"></div>
<script id="__NEXT_DATA__" type="application/json">{"page":"/pricing"}</script>
<script src="/assets/app.js" defer></script>
</body></html>
`;

/** A form whose action is a javascript: URL. */
export const INERT_FORM_ACTION_HTML = actionPage(
  "Inert form action",
  `<form action="javascript:void(0)" method="POST"><input name="seats"><button type="submit">Go</button></form>`,
);

/** Streamed Suspense with hex boundary ids (B:a / S:a) and no $RC completion script. */
const suspensePage = markup => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Kestrel plans</title>
<style>body { margin: 0; } .muted { color: #667; }</style></head><body>
<main><h1>Kestrel plans</h1>
${PROSE}
${markup}
</main>
</body></html>
`;
export const HEX_SUSPENSE_HTML = suspensePage(`<template id="B:a"></template><div hidden id="S:a">$49/mo</div>`);
/** Control: non-hex ids are not React Suspense boundaries. Must pass. */
export const NON_HEX_SUSPENSE_HTML = suspensePage(`<template id="B:banner"></template><div hidden id="S:summary">Hidden note</div>`);
