// Sample pages for the playground. Kestrel is the fictional product the rest of this
// repository uses, and every page here is made up. The weight is modelled on what the
// named tools emit, not copied from a real site.

const STEPS = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32];
const HUES = { slate: [15, 23, 42], blue: [30, 58, 170], emerald: [6, 78, 59] };
const SHADES = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900];

/** The utility rules a Tailwind build inlines, for the classes a page this size would use. */
const utilityCss = () => {
  const rules = ["*,:after,:before{box-sizing:border-box;border:0 solid #e5e7eb}", "html{line-height:1.5;-webkit-text-size-adjust:100%}", "body{margin:0;line-height:inherit;font-family:ui-sans-serif,system-ui,sans-serif}", "a{color:inherit;text-decoration:inherit}", "h1,h2{font-size:inherit;font-weight:inherit}", "h1,h2,p,ul{margin:0;padding:0}", "ul{list-style:none}", ".flex{display:flex}", ".flex-col{flex-direction:column}", ".text-xl{font-size:1.25rem}", ".text-4xl{font-size:2.25rem;line-height:1.1}", ".font-bold{font-weight:700}"];
  for (const [name, property] of [["p", "padding"], ["m", "margin"], ["gap", "gap"], ["mt", "margin-top"], ["mb", "margin-bottom"], ["px", "padding-inline"], ["py", "padding-block"], ["w", "width"], ["h", "height"]]) {
    for (const step of STEPS) rules.push(`.${name}-${step}{${property}:${step / 4}rem}`);
  }
  for (const [hue, dark] of Object.entries(HUES)) SHADES.forEach((shade, i) => {
    const color = `rgb(${dark.map(value => Math.round(248 + ((value - 248) * i) / 9)).join(" ")}/var(--tw-text-opacity))`;
    rules.push(`.text-${hue}-${shade}{--tw-text-opacity:1;color:${color}}`, `.bg-${hue}-${shade}{--tw-bg-opacity:1;background-color:${color.replace("text", "bg")}}`);
  });
  return rules.join("");
};

const flight = rows => rows.map((row, i) => `<script>self.__next_f.push([1,${JSON.stringify(`${(i + 2).toString(16)}:${JSON.stringify(row)}\n`)}])</script>`).join("");

const plans = [
  { id: "free", name: "Free", price: 0, seats: "Up to 3 seats", records: "1,000 records", extra: "Community support" },
  { id: "starter", name: "Starter", price: 19, seats: "Up to 25 seats", records: "50,000 records", extra: "Email support" },
  { id: "team", name: "Team", price: 49, seats: "Unlimited seats", records: "Unlimited records", extra: "SSO and audit logs" },
];

const nextPricing = () => {
  const cards = plans.map(plan => `<section class="flex flex-col p-6 gap-4 bg-slate-100" style="opacity:1;transform:none"><h2 class="text-xl font-bold text-slate-900">${plan.name}</h2><p class="text-slate-700 mb-4">$<!-- -->${plan.price}<!-- -->/seat/mo</p><ul class="gap-2"><li class="py-1">${plan.seats}</li><li class="py-1">${plan.records}</li><li class="py-1">${plan.extra}</li></ul><a class="bg-blue-800 text-slate-50 px-4 py-2" href="/signup?plan=${plan.id}">Choose <!-- -->${plan.name}</a></section>`).join("");
  const data = { props: { pageProps: { plans, experiments: { "pricing-v3": "b", "cta-copy": "control" }, locale: "en-US", messages: Object.fromEntries(plans.flatMap(plan => [[`${plan.id}.title`, plan.name], [`${plan.id}.cta`, `Choose ${plan.name}`], [`${plan.id}.limits`, `${plan.seats}, ${plan.records}`]])) } }, page: "/pricing", query: {}, buildId: "kx2f9Qe1", isFallback: false, gsp: true };
  const chunks = ["webpack-5e2b1c", "framework-91d0aa", "main-app-7ac3f0", "app/layout-20bd1e", "app/pricing/page-f3a911", "vendors-c47e02"];
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Kestrel pricing</title><meta name="description" content="Plans for Kestrel: Free, Starter and Team."/><link rel="canonical" href="https://kestrel.example/pricing"/>
<link rel="preload" href="/_next/static/media/inter-latin.woff2" as="font" type="font/woff2" crossorigin=""/><link rel="stylesheet" href="/_next/static/css/8f1c0d2e.css" data-precedence="next"/>
${chunks.map(name => `<script src="/_next/static/chunks/${name}.js" async=""></script>`).join("")}
<style data-href="utilities">${utilityCss()}</style>
<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "Product", name: "Kestrel", offers: plans.map(plan => ({ "@type": "Offer", name: plan.name, price: String(plan.price), priceCurrency: "USD" })) })}</script></head>
<body class="bg-slate-50"><!--$--><header class="flex gap-8 px-8 py-4"><a class="font-bold" href="/">Kestrel</a><nav><a class="px-2" href="/product">Product</a><a class="px-2" href="/pricing">Pricing</a><a class="px-2" href="/docs">Docs</a></nav></header>
<main class="px-8 py-16"><h1 class="text-4xl font-bold text-slate-900 mb-4">Pricing that follows your seats</h1><p class="text-slate-600 mb-8">Every plan is billed per seat, per month. Annual billing charges ten months for twelve.</p>
<div class="flex gap-6">${cards}</div>
<p class="mt-8">SSO and audit logs are available on Team only. Moving from another tool? Read the <a href="/guides/migration">migration guide</a>.</p></main>
<footer class="px-8 py-8"><p>Prices in US dollars, before tax.</p></footer><!--/$-->
<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>
${flight([["$", "$L5", null, { parallelRouterKey: "children", segmentPath: ["children", "pricing"], template: ["$", "$L6", null, {}] }], ["$", "main", null, { className: "px-8 py-16", children: plans.map(plan => ["$", "$L8", plan.id, plan]) }], { metadata: [["$", "title", "0", { children: "Kestrel pricing" }], ["$", "meta", "1", { name: "description", content: "Plans for Kestrel: Free, Starter and Team." }]] }])}
<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag("js",new Date);gtag("config","G-0000000000")</script></body></html>
`;
};

const framerLanding = () => {
  const variants = [["hidden-1a2b3c", "framer-desktop"], ["hidden-4d5e6f", "framer-phone"]];
  const block = (className, variant) => `<div class="ssr-variant ${className}"><div class="framer-${variant}" data-framer-name="${variant === "framer-desktop" ? "Desktop" : "Phone"}" style="opacity:1;transform:none"><h2 class="framer-text" style="--font-selector:SW50ZXItQm9sZA==;--framer-font-size:${variant === "framer-desktop" ? 48 : 28}px;letter-spacing:-0.04em">Every record in one place</h2><p class="framer-text" style="font-size:18px;line-height:1.5">Kestrel keeps customer records, notes and files together, with history for every change.</p></div></div>`;
  const css = [
    "html,body,#main{margin:0;padding:0;box-sizing:border-box}",
    "@media (min-width:1200px){.hidden-1a2b3c{display:none!important}}",
    "@media (max-width:1199px){.hidden-4d5e6f{display:none!important}}",
    ...Array.from({ length: 90 }, (_, i) => `.framer-${(i * 7919 + 46656).toString(36)}{flex:none;height:auto;position:relative;width:${40 + i * 7}px;will-change:var(--framer-will-change-override,transform);--border-bottom-width:0px;--border-color:rgba(0,0,0,.${10 + (i % 80)})}`),
  ].join("");
  return `<!doctype html>
<!-- Made in Framer · framer.com ✨ -->
<html lang="en"><head><meta charset="utf-8"><title>Kestrel: customer records your whole team can use</title>
<meta name="generator" content="Framer 0000000"><link rel="canonical" href="https://kestrel.example/">
<link rel="modulepreload" href="https://framer.example/sites/kestrel/react.mjs"><link rel="modulepreload" href="https://framer.example/sites/kestrel/motion.mjs">
<style data-framer-css-ssr-minified>${css}</style></head>
<body><script>try{if(localStorage.get("__framer_force_showing_editorbar_since")){const n=document.createElement("link");n.rel="modulepreload";document.head.appendChild(n)}}catch(e){}</script>
<div id="main" data-framer-hydrate-v2='{"routeId":"home","localeId":"default"}'>
<main><h1 class="framer-text" style="font-size:72px;line-height:1">Customer records your whole team can use</h1>
<p class="framer-text">Kestrel starts free for 3 seats. Paid plans start at $19 per seat, per month.</p>
${variants.map(([className, variant]) => block(className, variant)).join("\n")}
<section data-framer-name="Counters"><h2 class="framer-text">Kestrel in numbers</h2><div data-framer-name="Counter" data-count-to="12000"><p class="framer-text">0K</p></div><p class="framer-text">records imported every hour</p></section>
<a class="framer-link" href="./pricing" style="background-color:rgb(11,95,255);border-radius:8px">See pricing</a></main></div>
<script type="framer/appear" id="__framer__appearAnimationsContent">${JSON.stringify(Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`a${(i * 104729).toString(36)}`, { default: { initial: { opacity: 0.001, y: 24 + i, scale: 1 }, animate: { opacity: 1, y: 0, scale: 1, transition: { delay: i / 20, duration: 0.4, ease: [0.44, 0, 0.56, 1], type: "tween" } } } }])))}</script>
<script type="module" async data-framer-bundle="main" src="https://framer.example/sites/kestrel/script_main.mjs"></script></body></html>
`;
};

const docsPage = () => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Import records | Kestrel docs</title>
  <link rel="canonical" href="https://kestrel.example/docs/import">
  <link rel="stylesheet" href="/assets/docs.css">
  <link rel="modulepreload" href="/assets/docs.js">
  <!-- generated by docs build 412 -->
  <style>.callout{padding:1rem;background:#f4f4f4}pre{overflow:auto}</style>
  <script type="module" src="/assets/docs.js"></script>
</head>
<body>
  <header><a href="/">Kestrel</a> <a href="/docs">Docs</a> <a href="/pricing">Pricing</a></header>
  <main>
    <h1>Import records</h1>
    <p>Import a CSV file of up to 50 MB. Each row becomes one record.</p>
    <h2>Before you start</h2>
    <ul>
      <li>The first row must hold column names.</li>
      <li>Dates must be written as <code>YYYY-MM-DD</code>.</li>
      <li>Starter imports are capped at 10,000 records per job.</li>
    </ul>
    <h2>Run the import</h2>
    <pre><code>kestrel import records.csv --dry-run
kestrel import records.csv</code></pre>
    <h2>Limits by plan</h2>
    <table>
      <thead><tr><th>Plan</th><th>Records per job</th><th>Jobs at once</th></tr></thead>
      <tbody><tr><td>Free</td><td>1,000</td><td>1</td></tr><tr><td>Starter</td><td>10,000</td><td>2</td></tr><tr><td>Team</td><td>Unlimited</td><td>10</td></tr></tbody>
    </table>
    <h2>Find another guide</h2>
    <form method="get" action="/docs/search">
      <label for="q">Search the docs</label>
      <input id="q" name="q" type="search" required>
      <label for="version">Version</label>
      <select id="version" name="version"><option value="v4" selected>Version 4</option><option value="v3">Version 3</option></select>
      <button type="submit">Search</button>
    </form>
  </main>
  <footer><p>Kestrel docs, version 4.</p></footer>
</body>
</html>
`;

const spaShell = () => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Kestrel</title>
  <link rel="modulepreload" href="/assets/vendor-4be1.js">
  <link rel="stylesheet" href="/assets/index-91ac.css">
  <script type="module" crossorigin src="/assets/index-7d20.js"></script>
</head>
<body>
  <noscript>You need to enable JavaScript to run this app.</noscript>
  <div id="root"></div>
</body>
</html>
`;

const hiddenTier = () => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Kestrel pricing</title>
  <link rel="canonical" href="https://kestrel.example/pricing">
  <link rel="stylesheet" href="/assets/site.css">
  <style>
    .legacy { display: none; }
    .tiers { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; }
    .tier { padding: 32px; background: #f4f4f4; }
  </style>
  <script src="/assets/pricing.js" defer></script>
</head>
<body>
  <main>
    <h1>Kestrel pricing</h1>
    <p>Prices are per seat, per month, in US dollars.</p>
    <div class="tiers">
      <section class="tier"><h2>Free</h2><p>$0 for up to 3 seats</p></section>
      <section class="tier"><h2>Starter</h2><p>$19 for up to 25 seats</p></section>
      <section class="tier legacy"><h2>Starter 2023</h2><p>$15 for up to 25 seats</p></section>
      <section class="tier"><h2>Team</h2><p>$49 with unlimited seats, SSO and audit logs</p></section>
    </div>
  </main>
  <script>document.documentElement.dataset.ready = "true";</script>
</body>
</html>
`;

const estimateAction = path => [{
  path,
  title: "Estimate a Kestrel plan",
  description: "Prices a plan of Kestrel, the fictional sample product. Read-only.",
  endpoint: "/api/plan-estimate",
  fields: [
    { name: "plan", label: "Plan", type: "select", required: true, options: [{ value: "starter", label: "Starter" }, { value: "team", label: "Team" }] },
    { name: "seats", label: "Seats", type: "number", required: true, min: 1, max: 500, step: 1 },
  ],
  submit: "Estimate",
}];

/** `expect` is what core does with the page as it stands, checked by site.test.mjs. */
export const PRESETS = Object.freeze([
  {
    id: "next-pricing", name: "Next.js pricing page", path: "/pricing", html: nextPricing, actions: estimateAction("/pricing"),
    note: "Framework payloads, inlined utility CSS and React's comment markers. In the source each price is split, as in $<!-- -->49<!-- -->/seat/mo.",
    expect: { reason: "optimized", outcome: "optimized" },
  },
  {
    id: "framer-landing", name: "Framer landing page", path: "/", html: framerLanding, actions: estimateAction("/"),
    note: "The same section is on the page twice, once per screen size, and a counter that starts at 0K. Marque never deletes page text, so both survive. Check the findings.",
    expect: { reason: "optimized", outcome: "optimized", finding: "responsive_duplicate_content" },
  },
  {
    id: "docs-form", name: "Docs page with a search form", path: "/docs/import", html: docsPage, actions: [],
    note: "A light page with a native GET form. The form already works without script, so extractActions() finds it and Markdown describes it.",
    expect: { reason: "optimized", outcome: "optimized", nativeActions: 1 },
  },
  {
    id: "spa-shell", name: "Empty single-page app", path: "/app", html: spaShell, actions: [],
    note: "Nothing to read until JavaScript runs. Marque doesn't run it, so it leaves this page alone.",
    expect: { reason: "html_shell", outcome: "fallback" },
  },
  {
    id: "hidden-tier", name: "Old price hidden with CSS", path: "/pricing", html: hiddenTier, actions: estimateAction("/pricing"),
    note: "A retired $15 plan is in the HTML, hidden by a style rule. Removing the CSS brings it back into view. Fix this on the page before you enroll it.",
    expect: { reason: "optimized", outcome: "optimized", finding: "css_hidden_content_revealed" },
  },
].map(preset => Object.freeze({ ...preset, url: `https://kestrel.example${preset.path}`, html: preset.html() })));

export const presetById = id => PRESETS.find(preset => preset.id === id) ?? null;
