import { nextChunks, nextHead, rscPayload, utilityCss } from "./weight.mjs";

const CHECK = '<path d="M20 6 9 17l-5-5" stroke="currentColor" stroke-width="2"></path>';
const CROSS = '<path d="M18 6 6 18M6 6l12 12" stroke="currentColor" stroke-width="2"></path>';
const icon = (path, attrs) => `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" ${attrs}>${path}</svg>`;

// Four ways component libraries mark up a check or a cross in a comparison table.
const marked = (yes, how) => {
  const [path, name] = yes ? [CHECK, "Included"] : [CROSS, "Not included"];
  if (how === "role") return icon(path, `role="img" aria-label="${name}"`);
  if (how === "label") return icon(path, `class="mx-auto h-5 w-5" aria-label="${name}"`);
  if (how === "title") return `<svg viewBox="0 0 24 24" aria-labelledby="t-${name}"><title id="t-${name}">${name}</title>${path}</svg>`;
  return `${icon(path, 'aria-hidden="true"')}<span class="sr-only">${name}</span>`;
};
const row = (name, how, ...cells) =>
  `<tr class="border-t"><th scope="row" class="py-4 text-left">${name}</th>${cells.map(yes => `<td class="px-6 text-center">${typeof yes === "string" ? yes : marked(yes, how)}</td>`).join("")}</tr>`;

const plan = (name, price, blurb, items) => `<div class="rounded-3xl p-8 ring-1"><h3 class="text-lg">${name}</h3><p class="mt-4 text-sm">${blurb}</p><p class="mt-6 flex items-baseline gap-x-1"><span class="text-4xl font-bold">$<!-- -->${price}</span><span class="text-sm">/seat/mo</span></p><a href="/signup?plan=${name.toLowerCase()}" class="mt-6 block">Choose <!-- -->${name}</a><ul role="list" class="mt-8 space-y-3">${items.map(x => `<li class="flex gap-x-3">${x.startsWith("!") ? icon(CROSS, 'class="h-6 w-5" aria-label="Not included"') : icon(CHECK, 'class="h-6 w-5" aria-hidden="true"')}${x.replace(/^!/, "")}</li>`).join("")}</ul></div>`;

// Radix, Headless UI and shadcn/ui accordions: the question is a <button> in a heading.
const accordion = (question, answer, i) =>
  `<div data-state="open" data-orientation="vertical" class="border-b"><h3 data-orientation="vertical" data-state="open" class="flex"><button type="button" aria-controls="radix-:R${i}:" aria-expanded="true" data-state="open" id="radix-:T${i}:" class="flex flex-1 items-center justify-between py-4">${question}${icon('<path d="m6 9 6 6 6-6"></path>', 'class="chevron" aria-hidden="true"')}</button></h3><div data-state="open" id="radix-:R${i}:" role="region" aria-labelledby="radix-:T${i}:"><div class="pb-4">${answer}</div></div></div>`;

const nav = `<header class="sticky top-0"><nav aria-label="Global"><a href="/" aria-label="Quillon home">${icon("<path d=\"M4 4h16v16H4z\"></path>", 'aria-hidden="true"')}</a><a href="/product">Product</a><a href="/pricing">Pricing</a><a href="/docs">Docs</a><button type="button" aria-label="Open main menu">${icon('<path d="M3 6h18"></path>', 'aria-hidden="true"')}</button></nav></header>`;

const appPricing = {
  id: "next-app-pricing",
  stack: "Next.js App Router",
  url: "https://quillon.example/pricing",
  html: `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>${nextHead()}<title>Pricing | Quillon</title><meta name="description" content="Plans for teams of every size."/><link rel="canonical" href="https://quillon.example/pricing"/><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Quillon Team","offers":{"@type":"Offer","price":"49","priceCurrency":"USD"}}</script></head><body class="font-sans antialiased"><div hidden=""><!--$--><!--/$--></div>${nav}<main class="mx-auto"><h1 class="text-5xl">Pricing that scales with your team</h1><p>Billed annually. Prices exclude tax.</p><section class="grid grid-cols-3">${plan("Starter", 19, "For small teams.", ["Up to <!-- -->5<!-- --> editors", "10 GB storage", "!SCIM provisioning"])}${plan("Team", 49, "For growing teams.", ["Unlimited editors", "SAML SSO", "250 GB storage"])}<div class="rounded-3xl p-8"><h3>Enterprise</h3><p class="mt-6">Custom</p><a href="/contact-sales">Talk to sales</a></div></section><section><h2>Compare plans</h2><table class="w-full"><caption class="sr-only">Pricing plan comparison</caption><thead><tr><th scope="col"><span class="sr-only">Feature</span></th><th scope="col">Starter</th><th scope="col">Team</th><th scope="col">Enterprise</th></tr></thead><tbody><tr><th scope="colgroup" colSpan="4">Security</th></tr>${row("SAML SSO", "role", false, true, true)}${row("Audit log", "label", false, true, true)}${row("Data residency", "title", false, false, true)}${row("Priority support", "sr", false, true, true)}${row("Storage", "", "10 GB", "250 GB", "Unlimited")}</tbody></table></section><section><h2>Frequently asked questions</h2>${accordion("Can I switch plans later?", "Yes. Changes are prorated to the day.", 1)}${accordion("Do you offer refunds?", "Annual plans can be refunded within 30 days.", 2)}</section></main><footer><p>© <!-- -->2026<!-- --> Quillon, Inc.</p><a href="/legal/terms">Terms</a></footer>${nextChunks()}${rscPayload(["Pricing that scales with your team", "Starter", "Team", "Enterprise", "$19", "$49"])}</body></html>`,
  facts: ["$19/seat/mo", "$49/seat/mo", "Billed annually. Prices exclude tax.", "Up to 5 editors", "Can I switch plans later?", "Do you offer refunds?", "Annual plans can be refunded within 30 days."],
  lines: [
    "| **SAML SSO** | Not included | Included | Included |",
    "| **Audit log** | Not included | Included | Included |",
    "| **Data residency** | Not included | Not included | Included |",
    "| **Priority support** | Not included | Included | Included |",
    "| **Storage** | 10 GB | 250 GB | Unlimited |",
    "### Can I switch plans later?",
  ],
  links: ["/signup?plan=team", "/contact-sales", "/legal/terms"],
  gaps: [{ text: "Not included SCIM provisioning", why: "The label of an <svg> without role=\"img\" is read only in table cells that would be empty. In a list, a crossed-out feature reads like an included one." }],
};

const DESKTOP_CSS = "@media (min-width:768px){.md\\:hidden{display:none}.md\\:block{display:block}}.hidden{display:none}";
const pagesProduct = {
  id: "next-pages-product",
  stack: "Next.js Pages Router",
  url: "https://harborlane.example/products/tracker",
  html: `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><title>Shipment tracker | Harborlane</title><meta name="next-head-count" content="4"/><link rel="canonical" href="https://harborlane.example/products/tracker"/><noscript data-n-css=""></noscript><style data-emotion="css 1abc">.css-1abc{display:flex;color:#111}</style><style data-styled="" data-styled-version="6.1.0">${utilityCss(40)}</style><style>${DESKTOP_CSS}</style></head><body><div id="__next"><div class="md:hidden"><h2>Track every container in one place</h2><p>Live positions for 214 ports.</p></div><div class="hidden md:block"><h2>Track every container in one place</h2><p>Live positions for 214 ports.</p></div><main><h1>Shipment tracker</h1><span style="box-sizing:border-box;display:inline-block;overflow:hidden;position:relative"><img alt="Map of tracked vessels" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" decoding="async" data-nimg="intrinsic"/></span><dl><div><dt>Update interval</dt><dd>Every <!-- -->15<!-- --> minutes</dd></div><div><dt>History</dt><dd>24 months</dd></div><div><dt>Price</dt><dd>€<!-- -->120<!-- --> per vessel, per month</dd></div></dl><p>Setup takes <strong>two days</strong>. <a href="/docs/tracker">Read the setup guide</a></p></main></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { price: 120, ports: Array.from({ length: 60 }, (_, i) => ({ id: i, code: `P${i}` })) } }, page: "/products/tracker" })}</script>${nextChunks(6)}</body></html>`,
  facts: ["Live positions for 214 ports.", "Every 15 minutes", "24 months", "€120 per vessel, per month", "Setup takes two days."],
  lines: ["- **Price:** €120 per vessel, per month"],
  links: ["/docs/tracker"],
  findings: ["css_hidden_content_revealed", "responsive_duplicate_content", "unparsed_inline_hiding_css"],
};

const suspense = {
  id: "next-streamed-suspense",
  stack: "Next.js App Router",
  url: "https://quillon.example/status",
  html: `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/>${nextHead()}<title>Usage limits | Quillon</title></head><body>${nav}<main><h1>Usage limits</h1><p>Limits apply per workspace and reset each month.</p><!--$?--><template id="B:0"></template><p class="animate-pulse">Loading limits…</p><!--/$--></main>${nextChunks(4)}<div hidden id="S:0"><table><tr><th>Plan</th><th>Requests</th></tr><tr><td>Team</td><td>50,000</td></tr></table></div><script>$RC=function(b,c){b=document.getElementById(b)};$RC("B:0","S:0")</script>${rscPayload(["Usage limits"], 4)}</body></html>`,
  decision: "streamed_suspense",
};

// Tailwind 4 ships its whole stylesheet in cascade layers, and frameworks inline it.
const TAILWIND_4 =
  "@layer theme,base,components,utilities;@layer theme{:root{--color-ink:#111}}" +
  "@layer base{*,::before,::after{box-sizing:border-box;margin:0}::-webkit-search-decoration{-webkit-appearance:none}::-webkit-details-marker{display:none}[hidden]:where(:not([hidden=until-found])){display:none!important}}" +
  `@layer utilities{${utilityCss(50)}.no-scrollbar::-webkit-scrollbar{display:none}.marker\\:hidden::marker{display:none}}` +
  "@property --tw-ring{syntax:\"*\";inherits:false}";
const tailwind4 = {
  id: "next-tailwind4-changelog",
  stack: "Next.js App Router",
  url: "https://quillon.example/changelog",
  html: `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><style data-precedence="next">${TAILWIND_4}</style><title>Changelog | Quillon</title></head><body>${nav}<main><h1>Changelog</h1><article><h2 id="v4-2"><a href="#v4-2">4.2</a></h2><time dateTime="2026-03-12">March 12, 2026</time><ul class="no-scrollbar"><li>Exports now include <code>created_at</code> in UTC.</li><li>The API rate limit is <strong>600 requests per minute</strong>, up from 300.</li><li>Removed the <code>/v1/export</code> endpoint. Use <code>/v2/exports</code>.</li></ul></article><article><h2 id="v4-1"><a href="#v4-1">4.1</a></h2><time dateTime="2026-02-02">February 2, 2026</time><p>SCIM provisioning is available on Team and Enterprise.</p></article></main>${nextChunks(6)}${rscPayload(["Changelog", "4.2", "4.1"], 8)}</body></html>`,
  facts: ["600 requests per minute, up from 300", "Removed the /v1/export endpoint. Use /v2/exports.", "SCIM provisioning is available on Team and Enterprise.", "March 12, 2026"],
  lines: ["- The API rate limit is **600 requests per minute**, up from 300."],
  links: ["/pricing"],
};

export default [appPricing, pagesProduct, suspense, tailwind4];
