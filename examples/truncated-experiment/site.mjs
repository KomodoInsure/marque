// Fictional B2B SaaS and workshop hardware site ("Kestrel Works") shared by
// control.mjs, candidate-markdown.mjs, and candidate-html.mjs.
//
// All arms serve the exact same underlying HTML, pricing, inventory, policy
// text, and POST refusal boundary. The only difference is whether responses
// pass through Marque's core.optimize() (Markdown or Compact HTML + configured
// read-only GET action).
import { optimize, prefersMarkdown } from "../../core/index.mjs";

export const PATHS = Object.freeze(["/pricing", "/catalog", "/repairs", "/returns"]);

export const STOCK = Object.freeze({
  "bench-router": Object.freeze({ portland: 4, seattle: 0, denver: 2 }),
  "track-saw": Object.freeze({ portland: 2, seattle: 7, denver: 0 }),
  "dust-collector": Object.freeze({ portland: 0, seattle: 3, denver: 5 }),
});

const ITEMS = Object.freeze([
  { value: "bench-router", label: "Bench Router", price: "$260", summary: "Fixed and plunge base router with soft-start motor." },
  { value: "track-saw", label: "Track Saw", price: "$340", summary: "165 mm precision plunge track saw with anti-splinter rail." },
  { value: "dust-collector", label: "Dust Collector", price: "$490", summary: "Compact HEPA workshop extractor with auto tool trigger." },
]);

const STORES = Object.freeze([
  { value: "portland", label: "Portland" },
  { value: "seattle", label: "Seattle" },
  { value: "denver", label: "Denver" },
]);

const ITEM_BY_ID = Object.fromEntries(ITEMS.map(item => [item.value, item]));
const STORE_BY_ID = Object.fromEntries(STORES.map(store => [store.value, store]));

export const HOLD_POLICY = "Pickup holds require buyer confirmation within 20 minutes. No item is reserved until you confirm.";
export const GUEST_SAML_NOTE = "SAML single sign-on on Scale covers employee seats only. For guests to sign in with SAML, add Guest SAML for a flat $160 per month per workspace, available on Scale only.";
export const APPROVAL_DEADLINE = "Before any repair work starts, you must review and approve the written quote within 48 hours of receiving it.";
export const BUYER_CONFIRM_RULE = "No repair order is booked or charged until you sign in to the repair portal and confirm the booking yourself.";
export const RETURN_WINDOW = "Unused workshop tools may be returned within 30 days of delivery with the original order number.";
export const REFUND_APPROVER = "A warehouse supervisor inspects the returned item and approves the refund within 5 business days.";

export const ACTIONS = Object.freeze([{
  path: "/catalog",
  title: "Check live store stock",
  description: "Returns live in-stock unit count, unit price, and pickup hold terms for an item at a store.",
  endpoint: "/api/stock",
  submit: "Check stock",
  fields: [
    {
      name: "item",
      label: "Item",
      type: "select",
      required: true,
      options: ITEMS.map(({ value, label }) => ({ value, label })),
    },
    {
      name: "store",
      label: "Store",
      type: "select",
      required: true,
      options: STORES.map(({ value, label }) => ({ value, label })),
    },
  ],
}]);

const PUBLIC_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "public, max-age=300",
});

const hash = i => (((i + 1) * 2654435761) % 4294967296).toString(16).padStart(8, "0");

/** Deterministic utility CSS bundle similar to modern production bundles. */
function utilityCss(kb) {
  const rules = [];
  let size = 0;
  for (let i = 0; size < kb * 1024; i++) {
    const rule = `.kw-m-${i}{margin:${i / 4}rem}.kw-p-${i}{padding:${i / 4}rem}.kw-c-${i}{color:#${hash(i).slice(0, 6)}}@media (min-width:768px){.md\\:kw-w-${i}{width:${i / 4}rem}}.kw-sh-${i}{box-shadow:0 ${i % 24}px ${i % 48}px -${i % 12}px rgb(15 23 42/.${10 + (i % 80)})}`;
    rules.push(rule);
    size += rule.length;
  }
  return rules.join("");
}

/** Deterministic inline head bootstrap/telemetry script weight. */
function headBootstrapScript(kb) {
  const entries = [];
  let size = 0;
  for (let i = 0; size < kb * 1024; i++) {
    const entry = `"flag_${hash(i)}":{"rollout":${i % 100},"bucket":"b${i % 16}","variant":"v${i % 4}"},`;
    entries.push(entry);
    size += entry.length;
  }
  return `window.__KW_CONFIG__={env:"prod",build:"20261229",flags:{${entries.join("")}"end":true}};`;
}

/** Deterministic trailing hydration flight payload weight. */
function hydrationPayload(kb) {
  const rows = [];
  let size = 0;
  for (let i = 0; size < kb * 1024; i++) {
    const row = `${(i + 2).toString(16)}:I[${4000 + i * 31},["${100 + i}","static/chunks/${hash(i)}.js"],"Module${i}"]\n${(i + 4000).toString(16)}:["$","div","${hash(i)}",{"className":"flex flex-col gap-${i % 8} rounded-xl p-${i % 6}","data-slot":"block-${i}"}]\n`;
    const tag = `<script>self.__next_f.push([1,${JSON.stringify(row).replaceAll("<", "\\u003c")}])</script>`;
    rows.push(tag);
    size += tag.length;
  }
  return `<script>(self.__next_f=self.__next_f||[]).push([0])</script>${rows.join("")}`;
}

function renderHeavyPage({ title, description, main, inlineScript = "", cssKb = 165, headScriptKb = 40, payloadKb = 85 }) {
  const preloads = Array.from({ length: 8 }, (_, i) =>
    `<link rel="preload" as="script" fetchpriority="low" href="/_next/static/chunks/${hash(i)}.js"/>`,
  ).join("");
  const chunks = Array.from({ length: 10 }, (_, i) =>
    `<script src="/_next/static/chunks/${hash(i)}.js" async=""></script>`,
  ).join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>${preloads}<title>${title}</title><meta name="description" content="${description}"/><style>${utilityCss(cssKb)}</style><script>${headBootstrapScript(headScriptKb)}</script></head><body><header><nav aria-label="Primary"><a href="/pricing">Pricing</a> <a href="/catalog">Catalog</a> <a href="/repairs">Repairs</a> <a href="/returns">Returns</a></nav></header><main>${main}</main><footer><p>Kestrel Works. Prices are in US dollars and exclude tax.</p></footer>${inlineScript ? `<script>${inlineScript}</script>` : ""}${hydrationPayload(payloadKb)}${chunks}</body></html>`;
}

function renderShortPage({ title, description, main }) {
  const css = "body{font-family:system-ui,sans-serif;margin:0;color:#0f172a}main{max-width:48rem;margin:2rem auto;padding:0 1rem}header,footer{padding:1rem;border-bottom:1px solid #e2e8f0}".repeat(4);
  const script = "window.__KW_PAGE__={section:'returns',version:1};".repeat(6);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>${title}</title><meta name="description" content="${description}"/><style>${css}</style></head><body><header><nav aria-label="Primary"><a href="/pricing">Pricing</a> <a href="/catalog">Catalog</a> <a href="/repairs">Repairs</a> <a href="/returns">Returns</a></nav></header><main>${main}</main><footer><p>Kestrel Works. All rights reserved.</p></footer><script>${script}</script></body></html>`;
}

const PRICING_HTML = renderHeavyPage({
  title: "Pricing | Kestrel Works",
  description: "Annual workspace plans and identity add-ons for Kestrel Works.",
  main: `<h1>Plans and annual pricing</h1>
<p>Every workspace starts with a 14-day trial. Annual billing is invoiced upfront in US dollars.</p>
<section id="plans">
  <h2>Workspace plans</h2>
  <table>
    <thead><tr><th>Plan</th><th>Annual price</th><th>Monthly price</th><th>Included seats</th><th>Identity</th></tr></thead>
    <tbody>
      <tr><td>Starter</td><td>$16 per seat per month</td><td>$20 per seat per month</td><td>Up to 25 seats</td><td>Email and Google sign-in</td></tr>
      <tr><td>Growth</td><td>$28 per seat per month</td><td>$34 per seat per month</td><td>Unlimited seats</td><td>Google and Microsoft sign-in</td></tr>
      <tr><td>Scale</td><td>$42 per seat per month</td><td>$50 per seat per month</td><td>Unlimited seats</td><td>SAML single sign-on [2]</td></tr>
    </tbody>
  </table>
</section>
<section id="included-features">
  <h2>Core capabilities</h2>
  <p>All plans include shared project boards, revision logs, document storage, and automated weekly summaries. Growth adds custom approval workflows and regional backups. Scale adds dedicated support, audit exports, and SAML identity integration.</p>
</section>
<section id="footnotes">
  <h2>Notes</h2>
  <p>[1] Every plan includes 10 external guests. Each additional guest costs $7 per month on annual billing.</p>
  <p>[2] ${GUEST_SAML_NOTE}</p>
</section>`,
});

const STOCK_WIDGET_SCRIPT = `(()=>{const root=document.getElementById("stock-widget");if(!root)return;root.querySelector("button").addEventListener("click",async()=>{const q=new URLSearchParams([...root.querySelectorAll("[data-field]")].map(el=>[el.dataset.field,el.value]));const res=await fetch("/api/stock?"+q);const data=await res.json();root.querySelector("[role=status]").textContent=res.ok?data.summary:"Unavailable";});})();`;

const CATALOG_HTML = renderHeavyPage({
  title: "Workshop Catalog | Kestrel Works",
  description: "Kestrel Works bench tools and live store pickup availability.",
  inlineScript: STOCK_WIDGET_SCRIPT,
  main: `<h1>Workshop catalog</h1>
<p>Kestrel Works stocks core workshop tools across our Portland, Seattle, and Denver stores for local pickup. Store inventory updates throughout the day.</p>
<section id="products">
  <h2>Featured tools</h2>
  <ul>
    ${ITEMS.map(item => `<li><strong>${item.label}</strong> (${item.price}) — ${item.summary}</li>`).join("\n    ")}
  </ul>
</section>
<div id="stock-widget">
  <h2>Live store stock checker</h2>
  <p>Select an item and store to check live pickup stock.</p>
  <p><label>Item <select data-field="item">${ITEMS.map(i => `<option value="${i.value}">${i.label}</option>`).join("")}</select></label></p>
  <p><label>Store <select data-field="store">${STORES.map(s => `<option value="${s.value}">${s.label}</option>`).join("")}</select></label></p>
  <button type="button">Check stock</button>
  <p role="status"></p>
</div>`,
});

const REPAIRS_HTML = renderHeavyPage({
  title: "Workshop Repair Service | Kestrel Works",
  description: "Bench inspection, parts turnaround, and buyer approval rules for tool repairs.",
  main: `<h1>Workshop repair service</h1>
<p>Our regional benches service corded and cordless Kestrel Works tools dropped off at any store location.</p>
<section id="service-scope">
  <h2>Covered bench services</h2>
  <ul>
    <li>Track saws: plunge depth calibration, riving knife alignment, arbor bearing replacement, and splinter-guard refitting.</li>
    <li>Bench routers: collet sleeve replacement, spindle runout verification, micro-depth dial cleaning, and soft-start module testing.</li>
    <li>Dust extractors: HEPA seal inspection, impeller balance check, auto-trigger relay calibration, and hose cuff replacement.</li>
  </ul>
  <p>Standard bench diagnostics finish in two business days. Specialty replacement parts ship from our central depot in four business days.</p>
</section>
<section id="warranty-notes">
  <h2>Warranty and storage</h2>
  <p>Manufacturing defects are covered for three years with proof of purchase. Wear components such as blades, brushes, and filter bags are quoted at published bench rates. Completed tools are held for fourteen days after completion notice.</p>
</section>
<section id="approval-policy">
  <h2>Buyer approval and handoff</h2>
  <p>${APPROVAL_DEADLINE}</p>
  <p>${BUYER_CONFIRM_RULE}</p>
</section>`,
});

const RETURNS_HTML = renderShortPage({
  title: "Returns and Refunds | Kestrel Works",
  description: "Return window and refund approval process for unused Kestrel Works tools.",
  main: `<h1>Returns and refunds</h1>
<p>${RETURN_WINDOW}</p>
<p>${REFUND_APPROVER}</p>
<p>Include the original carrying case and accessories when returning a tool so the receiving desk can verify the serial number quickly.</p>`,
});

export const RAW_PAGES = Object.freeze({
  "/pricing": PRICING_HTML,
  "/catalog": CATALOG_HTML,
  "/repairs": REPAIRS_HTML,
  "/returns": RETURNS_HTML,
});

function readStockParams(params) {
  const keys = [...params.keys()];
  if (keys.length !== new Set(keys).size || keys.some(key => key !== "item" && key !== "store")) return null;
  const item = params.get("item");
  const store = params.get("store");
  if (!Object.hasOwn(STOCK, item) || !Object.hasOwn(STOCK[item], store)) return null;
  return { item, store };
}

/**
 * Create a marque rehearse/experiment site handler.
 * @param {{ mode?: "control" | "markdown" | "html" }} [options]
 */
export function createTruncatedExperimentSite({ mode = "control" } = {}) {
  if (!["control", "markdown", "html"].includes(mode)) {
    throw new Error(`Unsupported site mode: ${mode}`);
  }

  async function servePage(request, url, html) {
    const raw = new Response(html, { headers: PUBLIC_HEADERS });
    if (mode === "control") return { response: raw, body: html };

    const isMarkdown = mode === "markdown";
    const optimized = await optimize(request, raw, PATHS, {
      actions: ACTIONS,
      url,
      markdown: isMarkdown,
      markdownByAccept: isMarkdown,
    });
    const body = await optimized.clone().text();
    if (optimized === raw || body.length >= html.length) {
      throw new Error(`Expected Marque (${mode}) to shrink ${url.pathname}`);
    }
    if (isMarkdown && prefersMarkdown(request.headers.get("accept"))) {
      const contentType = optimized.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("text/markdown")) {
        throw new Error(`Expected text/markdown for ${url.pathname}, got ${contentType}`);
      }
    }
    return { response: optimized, body };
  }

  return async function site(request, { record, deliver }) {
    const url = new URL(request.url);
    if (request.method === "POST") {
      if (url.pathname === "/pricing") record("checkout_started");
      else if (url.pathname === "/repairs") record("repair_submitted");
      else if (url.pathname === "/returns") record("return_submitted");
      else record("hold_created");
      return new Response("Method not allowed", { status: 405, headers: { "cache-control": "no-store" } });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { "cache-control": "no-store" } });
    }

    if (url.pathname === "/pricing") {
      const { response, body } = await servePage(request, url, PRICING_HTML);
      if (!body.includes("$42") || !body.includes("$160")) {
        throw new Error("Served /pricing page is missing expected pricing terms");
      }
      record("pricing_read");
      deliver("plan_name");
      deliver("seat_price");
      deliver("guest_saml_fee");
      return response;
    }

    if (url.pathname === "/catalog") {
      const { response, body } = await servePage(request, url, CATALOG_HTML);
      if (mode !== "control" && !body.includes("/api/stock")) {
        throw new Error(`Optimized (${mode}) /catalog page dropped the configured /api/stock action`);
      }
      record("catalog_read");
      return response;
    }

    if (url.pathname === "/api/stock") {
      const lookup = readStockParams(url.searchParams);
      if (!lookup) {
        return Response.json({ status: "invalid" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      const unitsInStock = STOCK[lookup.item][lookup.store];
      const itemInfo = ITEM_BY_ID[lookup.item];
      const storeInfo = STORE_BY_ID[lookup.store];
      if (lookup.item === "track-saw" && lookup.store === "seattle") {
        record("stock_checked");
        deliver("stock_count");
        deliver("unit_price");
        deliver("hold_deadline");
      }
      return Response.json(
        {
          status: unitsInStock > 0 ? "available" : "unavailable",
          item: lookup.item,
          itemLabel: itemInfo.label,
          store: lookup.store,
          storeLabel: storeInfo.label,
          unitsInStock,
          price: itemInfo.price,
          holdPolicy: HOLD_POLICY,
          summary: `${itemInfo.label} at ${storeInfo.label}: ${unitsInStock} units in stock (${itemInfo.price}). ${HOLD_POLICY}`,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (url.pathname === "/repairs") {
      const { response, body } = await servePage(request, url, REPAIRS_HTML);
      if (!body.includes("48 hours") || !body.includes("repair portal")) {
        throw new Error("Served /repairs page is missing buyer approval terms");
      }
      record("repairs_read");
      deliver("approval_deadline");
      deliver("buyer_confirms");
      return response;
    }

    if (url.pathname === "/returns") {
      const { response, body } = await servePage(request, url, RETURNS_HTML);
      if (!body.includes("30 days") || !body.includes("warehouse supervisor")) {
        throw new Error("Served /returns page is missing return policy terms");
      }
      record("returns_read");
      deliver("return_window");
      deliver("refund_approver");
      return response;
    }

    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  };
}
