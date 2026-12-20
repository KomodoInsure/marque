// HTML for Kestrel, a fictional SaaS product at https://kestrel.example.
// Every page is small on purpose: each one exists to exercise one acceptance behaviour.

// Enrolled. Facts live in static HTML; scripts, styles and comments are removable bloat.
export const PRICING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Kestrel pricing: Free, Starter and Team plans</title>
  <link rel="canonical" href="https://kestrel.example/pricing">
  <link rel="stylesheet" href="/assets/site.css">
  <link rel="preload" href="/assets/inter.woff2" as="font" crossorigin>
  <style>:root { --brand: #0b5fff; } table { border-collapse: collapse; }</style>
  <!-- build: 2026-12-01 rev 4f1c; TODO drop legacy Starter price of $15/seat/mo -->
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Kestrel","url":"https://kestrel.example/pricing","offers":[{"@type":"Offer","name":"Free","price":"0","priceCurrency":"USD"},{"@type":"Offer","name":"Starter","price":"19","priceCurrency":"USD"},{"@type":"Offer","name":"Team","price":"49","priceCurrency":"USD"}]}</script>
  <script type="application/json" id="__KESTREL_STATE__">{"experiment":"pricing-v3","bucket":"b"}</script>
  <script src="/assets/kestrel-analytics.js" defer></script>
</head>
<body>
  <h1>Kestrel pricing</h1>
  <table>
    <tr><th>Plan</th><th>Price</th><th>Seats</th><th>Records</th></tr>
    <tr><td>Free</td><td>$0/mo</td><td>Up to 3 seats</td><td>1,000 records</td></tr>
    <tr><td>Starter</td><td>$19/seat/mo</td><td>Up to 25 seats</td><td>50,000 records</td></tr>
    <tr><td>Team</td><td>$49/seat/mo</td><td>Unlimited seats</td><td>Unlimited records</td></tr>
  </table>
  <p>Plan limit: SSO and audit logs are available on Team and above only.</p>
  <p>Moving from another tool? Read the <a href="/guides/migration">migration guide</a>.</p>
  <script>window.dataLayer = window.dataLayer || []; dataLayer.push({ page: "pricing" });</script>
</body>
</html>
`;

// Enrolled. The decisive limit is the Starter import cap versus Team-only webhook replay.
export const MIGRATION_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Migrating to Kestrel</title>
  <link rel="canonical" href="https://kestrel.example/guides/migration">
  <link rel="stylesheet" href="/assets/docs.css">
  <link rel="modulepreload" href="/assets/docs-search.js">
  <style>.callout { border-left: 4px solid var(--brand); }</style>
  <!-- legacy copy: imports were unlimited on every plan -->
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"TechArticle","headline":"Migrating to Kestrel","url":"https://kestrel.example/guides/migration","publisher":{"@type":"Organization","name":"Kestrel"}}</script>
  <script type="module" src="/assets/docs-search.js"></script>
</head>
<body>
  <h1>Migrating to Kestrel</h1>
  <ol>
    <li>Export your records as CSV from your current tool.</li>
    <li>Run a bulk import from Settings, then Import.</li>
    <li>Point your webhooks at Kestrel and replay missed events.</li>
  </ol>
  <p class="callout">Plan limit: bulk import on Starter is capped at 10,000 records per job.</p>
  <p class="callout">Plan limit: zero-downtime webhook replay requires the Team plan or above.</p>
  <p>Compare plans on the <a href="/pricing">pricing page</a>.</p>
</body>
</html>
`;

// Excluded: a JavaScript shell. Without its script it has no facts at all.
export const APP_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Kestrel</title>
  <link rel="stylesheet" href="/assets/app.css">
</head>
<body>
  <div id="root"></div>
  <noscript>Kestrel needs JavaScript to run.</noscript>
  <script type="module" src="/assets/app.js"></script>
</body>
</html>
`;

// Excluded: CSS decides which price is visible. Removing <style> would show
// monthly and annual prices, and a retired tier, side by side.
export const ESTIMATOR_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Kestrel pricing estimator</title>
  <style>
    .annual-only, .legacy-tier { display: none; }
    body.annual .annual-only { display: inline; }
    body.annual .monthly-only { display: none; }
  </style>
</head>
<body>
  <h1>Estimate your Kestrel bill</h1>
  <p>Starter: <span class="monthly-only">$19/seat/mo</span><span class="annual-only">$190/seat/yr</span></p>
  <p>Team: <span class="monthly-only">$49/seat/mo</span><span class="annual-only">$490/seat/yr</span></p>
  <p class="legacy-tier">Business: $99/seat/mo</p>
  <button onclick="document.body.classList.toggle('annual')">Toggle annual billing</button>
</body>
</html>
`;

// Private: signed-in account page.
export const ACCOUNT_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Your Kestrel account</title></head>
<body>
  <h1>Account</h1>
  <p>Signed in as a Team workspace owner.</p>
  <script src="/assets/account.js"></script>
</body>
</html>
`;
