import { nextChunks, utilityCss } from "./weight.mjs";

const baseHref = {
  id: "edge-base-href",
  stack: "Angular Universal",
  url: "https://app.northmere.example/en/rates/list",
  html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><base href="/en/"><title>Freight rates</title><link rel="canonical" href="https://app.northmere.example/en/rates/list"><link rel="stylesheet" href="styles.7c1.css"><style ng-app-id="ng">.rate[_ngcontent-ng-c1]{color:#111}</style></head><body ngcm=""><app-root ng-version="19.0.0" ng-server-context="ssr"><h1 _ngcontent-ng-c1="">Freight rates</h1><p _ngcontent-ng-c1="">Rotterdam to Oslo: <b _ngcontent-ng-c1="">€1.240,00</b> per container.</p><a _ngcontent-ng-c1="" href="rates/surcharges">Surcharges</a> <a _ngcontent-ng-c1="" href="#terms">Terms</a><form _ngcontent-ng-c1="" action="rates/search" method="get"><label for="port">Port</label><select id="port" name="port" required><option value="NLRTM">Rotterdam</option><option value="NOOSL">Oslo</option></select><button type="submit">Find rates</button></form><h2 id="terms">Terms</h2><p>Rates hold for 14 days.</p></app-root><script src="main.9f.js" type="module"></script></body></html>`,
  facts: ["Rotterdam to Oslo: €1.240,00 per container.", "Rates hold for 14 days."],
  links: ["https://app.northmere.example/en/rates/surcharges"],
  actions: ["https://app.northmere.example/en/rates/search"],
};

const entities = {
  id: "edge-entity-heavy-copy",
  stack: "WordPress",
  url: "https://cafeolmo.example/menu",
  html: `<!DOCTYPE html><html lang="en-GB"><head><meta charset="UTF-8"><title>Menu &#8211; Caf&eacute; Olmo</title><link rel="stylesheet" id="wp-block-library-css" href="/wp-includes/css/dist/block-library/style.min.css"><style id="global-styles-inline-css">:root{--wp--preset--color--black:#000}${utilityCss(30)}</style><script src="/wp-includes/js/jquery/jquery.min.js"></script></head><body class="wp-singular page"><!-- wp:heading --><h1 class="wp-block-heading">Caf&eacute; Olmo &mdash; &ldquo;daily&rdquo; menu</h1><!-- /wp:heading --><!-- wp:paragraph --><p>Cr&egrave;me br&ucirc;l&eacute;e&nbsp;&pound;6&middot;50 &amp; espresso &pound;2&#46;40. Oven at 220&deg;C&nbsp;&plusmn;&nbsp;5.</p><!-- /wp:paragraph --><p>Vegan &check; &nbsp; Contains nuts &cross; &nbsp; Serves &ge;&nbsp;2</p><p>AT&T vouchers accepted; use code R&D&lt;10&gt;.</p><table class="wp-block-table"><tbody><tr><td>Jalape&ntilde;o toast</td><td>&pound;8 &rarr; &pound;7 after 3&#8239;pm</td></tr><tr><td>Sm&oslash;rrebr&oslash;d</td><td>&euro;9 | &pound;8</td></tr></tbody></table></body></html>`,
  facts: ["Café Olmo — “daily” menu", "Crème brûlée £6·50 & espresso £2.40. Oven at 220°C ± 5.", "Vegan ✓ Contains nuts ✗ Serves ≥ 2", "AT&T vouchers accepted; use code R&D<10>.", "Jalapeño toast", "£8 → £7 after 3 pm", "Smørrebrød"],
  lines: ["| Smørrebrød | €9 \\| £8 |"],
};

const currencyFootnotes = {
  id: "edge-currency-footnotes",
  stack: "Custom SSR",
  url: "https://veldspar.example/pricing",
  html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Veldspar pricing</title><link rel="stylesheet" href="/a.css"><style>${utilityCss(40)}</style></head><body><h1>Pricing</h1><table><thead><tr><th>Plan</th><th>US</th><th>EU</th><th>UK</th></tr></thead><tbody><tr><td>Core</td><td>$49<sup>1</sup></td><td>€45<sup>2</sup></td><td>£39<sup>2</sup></td></tr><tr><td>Scale</td><td>$199/mo<sup>1</sup></td><td>€185/mo<sup>2</sup></td><td>£159/mo<sup>2</sup></td></tr></tbody></table><p>Warehouse space is $12/m<sup>2</sup> extra.</p><div class="fineprint"><p><sup>1</sup> Plus state sales tax where it applies.</p><p><sup>2</sup> Includes VAT at 20%.</p></div></body></html>`,
  facts: ["Plus state sales tax where it applies.", "Includes VAT at 20%."],
  lines: ["| Core | $49[1] | €45[2] | £39[2] |", "| Scale | $199/mo[1] | €185/mo[2] | £159/mo[2] |", "Warehouse space is $12/m^2 extra."],
};

const cents = {
  id: "edge-superscript-cents",
  stack: "Custom SSR",
  url: "https://brightwick.example/bulbs",
  html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Bulbs</title><style>${utilityCss(20)}</style></head><body><h1>LED bulbs</h1><p class="price">$23<sup>99</sup></p><p>Four-pack, 60&nbsp;W equivalent, warm white. Returns within 90 days.</p></body></html>`,
  facts: ["Returns within 90 days."],
  markdown: "ambiguous_price_superscript",
};

const shell = {
  id: "edge-client-only-shell",
  stack: "Vite SPA",
  url: "https://app.odelay.example/pricing",
  html: `<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>Odelay</title><script type="module" crossorigin src="/assets/index-4f.js"></script><link rel="stylesheet" crossorigin href="/assets/index-9c.css"></head><body><header><nav><a href="/">Odelay</a><a href="/pricing">Pricing</a><a href="/docs">Documentation</a><a href="/customers">Customer stories</a></nav></header><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript><footer>© 2026 Odelay GmbH, Berlin</footer></body></html>`,
  decision: "html_shell",
};

const mixed = {
  id: "edge-mixed-ssr-csr",
  stack: "Next.js Pages Router",
  url: "https://hexmoor.example/plans",
  html: `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><title>Plans | Hexmoor</title><link rel="canonical" href="https://hexmoor.example/plans"/></head><body><div id="__next"><main><h1>Plans</h1><p>Every plan includes backups and email support.</p><div class="card"><h2>Pro</h2><p>From $35 per server.</p></div><div class="card"><h2>Add-ons</h2><div class="skeleton" aria-busy="true"></div></div></main></div><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"/plans"}</script>${nextChunks(5)}</body></html>`,
  facts: ["Every plan includes backups and email support.", "From $35 per server."],
  gaps: [{ text: "Managed migrations $400", why: "An add-on price that only script fetches is in no server HTML, so no static check can see that it is missing." }],
};

export default [baseHref, entities, currencyFootnotes, cents, shell, mixed];
