import { utilityCss } from "./weight.mjs";

const webflowHead = (title, url, css = "") =>
  `<!DOCTYPE html><!-- Last Published: Mon Jan 05 2026 --><html data-wf-domain="www.tarnbrook.example" data-wf-page="65a1" data-wf-site="65a0" lang="en"><head><meta charset="utf-8"/><title>${title}</title><link rel="canonical" href="${url}"/><meta content="width=device-width, initial-scale=1" name="viewport"/><meta content="Webflow" name="generator"/><link href="https://cdn.example/css/tarnbrook.webflow.css" rel="stylesheet" type="text/css"/><script type="text/javascript">!function(o,c){var n=c.documentElement,t=" w-mod-";n.className+=t+"js"}(window,document);</script><style>${css}</style></head>`;
const webflowScripts = '<script src="https://cdn.example/js/jquery-3.5.1.min.js" type="text/javascript"></script><script src="https://cdn.example/js/webflow.js" type="text/javascript"></script>';

const planCard = (name, now, was, unit) =>
  `<div class="plan-card"><div class="plan-name">${name}</div><div class="plan-price"><span class="price-now">${now}</span><s class="price-was">${was}</s><span class="price-unit">${unit}</span></div><a href="/signup" class="button w-button">Get ${name}</a></div>`;
const webflowPricing = {
  id: "webflow-pricing-toggle",
  stack: "Webflow",
  url: "https://www.tarnbrook.example/pricing",
  html: `${webflowHead("Pricing | Tarnbrook", "https://www.tarnbrook.example/pricing", ".w-tab-pane{display:none}.w--tab-active{display:block}.plan-price{display:flex;gap:8px}")}<body><div class="navbar w-nav" role="banner"><a href="/" class="brand w-nav-brand">Tarnbrook</a><nav role="navigation" class="w-nav-menu"><a href="/pricing" aria-current="page" class="nav-link w--current">Pricing</a><a href="/contact" class="nav-link">Contact</a></nav></div><section class="section"><h1>Plans and pricing</h1><div data-current="Annual" class="w-tabs"><div class="w-tab-menu" role="tablist"><a data-w-tab="Monthly" class="w-inline-block w-tab-link"><div>Monthly</div></a><a data-w-tab="Annual" class="w-inline-block w-tab-link w--current"><div>Annual</div></a></div><div class="w-tab-content"><div data-w-tab="Monthly" class="w-tab-pane"><h2>Billed monthly</h2>${planCard("Basic", "$24", "$30", "per user / month")}${planCard("Growth", "$60", "$75", "per user / month")}</div><div data-w-tab="Annual" class="w-tab-pane w--tab-active"><h2>Billed annually</h2>${planCard("Basic", "$19", "$24", "per user / month")}${planCard("Growth", "$49", "$60", "per user / month")}</div></div></div></section><section><h2>Request a demo</h2><div class="w-form"><form id="email-form" name="email-form" data-name="Email Form" method="get" class="form"><label for="email">Work email</label><input type="email" class="w-input" maxlength="256" name="email" data-name="Email" id="email" required=""/><input type="submit" data-wait="Please wait..." class="button w-button" value="Request demo"/></form><div class="w-form-done" style="display:none"><div>Thank you! Your submission has been received!</div></div></div></section>${webflowScripts}</body></html>`,
  facts: ["Billed monthly", "Billed annually", "Work email"],
  lines: ["$24 ~~$30~~ per user / month", "$19 ~~$24~~ per user / month", "$49 ~~$60~~ per user / month"],
  forbid: ["Your submission has been received"],
  links: ["/signup"],
  findings: ["css_hidden_content_revealed"],
  rejected: ["missing_action"],
};

const faq = (q, a) => `<details class="faq-item"><summary class="faq-question"><span>${q}</span><svg width="12" height="12" aria-hidden="true"><path d="M0 0h12"/></svg></summary><div class="faq-answer w-richtext"><p>${a}</p></div></details>`;
const webflowFaq = {
  id: "webflow-landing-faq",
  stack: "Webflow",
  url: "https://www.tarnbrook.example/field-service",
  html: `${webflowHead("Field service software | Tarnbrook", "https://www.tarnbrook.example/field-service", ".faq-question::-webkit-details-marker{display:none}summary::marker{content:\"\"}.hero-video::before{content:\"\";display:none}")}<body><h1>Schedule crews without the phone calls</h1><p>Used by <strong>1,800 crews</strong> across Canada and the U.S.</p><form action="/search" class="search w-form"><label for="search">Search articles</label><input class="w-input" maxlength="256" name="query" placeholder="Search…" type="search" id="search" required=""/><input type="submit" class="w-button" value="Search"/></form><h2>Questions</h2>${faq("Is there a contract?", "No. Cancel any month before the 25th.")}${faq("Do you charge for office staff?", "No. Only field users are billed, at <strong>$32 per user</strong>.")}<blockquote>We cut missed visits by 40%.<br/>— Oda Brandt, Brandt Roofing</blockquote>${webflowScripts}</body></html>`,
  facts: ["Used by 1,800 crews across Canada and the U.S.", "Is there a contract?", "No. Cancel any month before the 25th.", "at $32 per user.", "We cut missed visits by 40%."],
  lines: ["**Is there a contract?**"],
  actions: ["https://www.tarnbrook.example/search"],
};

const shopifyHead = (title, url, extra = "") =>
  `<!doctype html><html class="no-js" lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="canonical" href="${url}"><link rel="preconnect" href="https://cdn.shop.example" crossorigin><script src="//shop.example/cdn/shop/t/1/assets/global.js" defer="defer"></script><script>window.performance && window.performance.mark && window.performance.mark('shopify.content_for_header.start');</script><style data-shopify>:root{--font-body-family:Assistant,sans-serif;--color-foreground:18,18,18}${utilityCss(40)}</style>${extra}<script>document.documentElement.className = document.documentElement.className.replace('no-js', 'js');</script></head>`;
const productLd = { "@context": "http://schema.org/", "@type": "Product", name: "Alder desk lamp", offers: [{ "@type": "Offer", availability: "http://schema.org/InStock", price: 68.0, priceCurrency: "CAD" }] };
const shopifyProduct = {
  id: "shopify-product-sale",
  stack: "Shopify",
  url: "https://alderandoak.example/products/alder-desk-lamp",
  html: `${shopifyHead("Alder desk lamp – Alder &amp; Oak", "https://alderandoak.example/products/alder-desk-lamp", `<script type="application/ld+json">${JSON.stringify(productLd)}</script>`)}<body><a class="skip-to-content-link button visually-hidden" href="#MainContent">Skip to content</a><header><a href="/">Alder &amp; Oak</a><details-modal><details><summary aria-label="Search" aria-haspopup="dialog"><svg aria-hidden="true"><use href="#icon-search"/></svg></summary><form action="/search" method="get" role="search"><label for="Search">Search</label><input id="Search" type="search" name="q" value=""><input type="hidden" name="options[prefix]" value="last"><button type="submit" aria-label="Search"><svg aria-hidden="true"></svg></button></form></details></details-modal></header><main id="MainContent"><h1>Alder desk lamp</h1><div class="price price--on-sale"><div class="price__container"><div class="price__sale"><span class="visually-hidden visually-hidden--inline">Sale price</span><span class="price-item price-item--sale price-item--last">$68.00 CAD</span><span class="visually-hidden visually-hidden--inline">Regular price</span><s class="price-item price-item--regular">$85.00 CAD</s></div></div><span class="badge">Sale</span></div><div class="product__tax caption rte">Taxes included. <a href="/policies/shipping-policy">Shipping</a> calculated at checkout.</div><form method="post" action="/cart/add" id="product-form" accept-charset="UTF-8" class="form"><input type="hidden" name="form_type" value="product"><label for="Variant">Finish</label><select name="id" id="Variant"><option value="1">Oak</option><option value="2">Walnut</option></select><button type="submit" name="add">Add to cart</button></form><div class="product__description rte"><p>Solid alder, 41&nbsp;cm tall. Takes one E26 bulb (max. 9&nbsp;W&nbsp;LED).</p><ul><li>2-year warranty</li><li>Ships from Montr&eacute;al in 3&ndash;5 business days</li></ul></div><details><summary><h2 class="accordion__title">Care instructions</h2></summary><p>Wipe with a dry cloth. Do not use solvents.</p></details></main><footer><small>&copy; 2026, <a href="/">Alder &amp; Oak</a></small></footer></body></html>`,
  facts: ["Alder desk lamp", "Taxes included. Shipping calculated at checkout.", "Solid alder, 41 cm tall. Takes one E26 bulb (max. 9 W LED).", "Ships from Montréal in 3–5 business days", "2-year warranty", "Do not use solvents."],
  lines: ["Sale price $68.00 CAD Regular price ~~$85.00 CAD~~", "## Care instructions"],
  links: ["/policies/shipping-policy"],
  actions: ["https://alderandoak.example/search"],
  rejected: ["unsupported_method"],
  gaps: [{ text: "Walnut", why: "Options of a form that cannot be submitted with GET are widgets, so Markdown leaves them out. The compact HTML keeps them." }],
};

const card = (name, price, was) =>
  `<li class="grid__item"><div class="card-wrapper"><div class="card__media"><img src="//cdn.shop.example/${name.length}.jpg?v=1&width=533" alt="${name}" loading="lazy" width="533" height="533"></div><h3 class="card__heading"><a href="/products/${name.toLowerCase().replaceAll(" ", "-")}" class="full-unstyled-link">${name}</a></h3><div class="price"><span class="money">${price}</span>${was ? `<del class="money">${was}</del>` : ""}</div></div></li>`;
const shopifyCollection = {
  id: "shopify-collection-filters",
  stack: "Shopify",
  url: "https://alderandoak.example/collections/lighting",
  html: `${shopifyHead("Lighting – Alder &amp; Oak", "https://alderandoak.example/collections/lighting")}<body><main><h1>Lighting</h1><p>42 products</p><form id="FacetFiltersForm" class="facets__form" action="/collections/lighting" method="get"><fieldset><legend>Availability</legend><label><input type="checkbox" name="filter.v.availability" value="1">In stock</label><label><input type="checkbox" name="filter.v.availability" value="0">Out of stock</label></fieldset><label for="SortBy">Sort by</label><select name="sort_by" id="SortBy"><option value="manual" selected="selected">Featured</option><option value="price-ascending">Price, low to high</option></select><noscript><button type="submit">Filter</button></noscript><button type="submit">Apply</button></form><ul role="list" class="grid">${card("Alder desk lamp", "$68.00", "$85.00")}${card("Birch pendant", "$140.00")}${card("Brass wall sconce", "$96.00", "$120.00")}</ul></main></body></html>`,
  facts: ["42 products", "Birch pendant", "$140.00"],
  lines: ["$68.00 ~~$85.00~~", "$96.00 ~~$120.00~~"],
  links: ["/products/alder-desk-lamp"],
  actions: ["https://alderandoak.example/collections/lighting"],
};

export default [webflowPricing, webflowFaq, shopifyProduct, shopifyCollection];
