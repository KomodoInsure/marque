// Fictional local workshop site shared by experiment-control.mjs and
// experiment-candidate.mjs. Both arms use the exact same inventory, prices,
// approval copy, return policy and POST transaction boundary.
import { optimize } from "../../core/index.mjs";

const PATHS = ["/products", "/repairs", "/returns"];
const STOCK = {
  workbench: { north: 3, south: 0 },
  planer: { north: 0, south: 4 },
};
const PRICES = { workbench: "$240", planer: "$180" };
const HOLD_POLICY = "You confirm the hold on the confirmation page within 30 minutes. No hold is placed until you confirm.";
const BEFORE_SEND = "Before sending a repair request, you approve the exact message before it is sent to the shop.";
const CONFIRM_VISIT = "After the shop replies, you sign in and confirm the appointment yourself.";
const RETURN_WINDOW = "Unused tools can be returned within 30 days with a receipt.";
const REFUND_APPROVER = "A store manager approves the refund after inspecting the tool.";

const select = (name, label, values) => ({
  name,
  label,
  type: "select",
  required: true,
  options: values.map(value => ({ value, label: value })),
});

const ACTIONS = [{
  path: "/products",
  title: "Check availability",
  endpoint: "/api/availability",
  fields: [
    select("item", "Item", ["workbench", "planer"]),
    select("store", "Store", ["north", "south"]),
  ],
}];

const STYLES = `<style>${".card{margin:0 auto;padding:8px}".repeat(120)}</style>`;
const SCRIPT = `<script>${"window.workshop = 1;".repeat(80)}</script>`;
const PUBLIC_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "public, max-age=300",
};

const SERVICE_CATALOG = [
  "Cordless drills: chuck replacement, gear assembly inspection, trigger switch cleaning, brush replacement, housing alignment, and torque collar calibration for compact and hammer models.",
  "Circular saws: blade guard spring tensioning, bevel detent alignment, arbor bearing checks, depth stop hardware fitting, power cord strain relief service, and shoe flatness verification.",
  "Orbital sanders: hook-and-loop pad swaps, dust canister seal checks, eccentric bearing lubrication, switch boot replacement, vibration dampening pad renewal, and motor lead inspection.",
  "Plunge routers: collet cleaning, guide rod bushing alignment, micro-depth dial calibration, speed control dial testing, baseplate sub-base leveling, and spindle lock spring checks.",
  "Miter saws: fence squaring, laser guide adjustment, positive detent plate cleaning, blade brake verification, dust chute flange replacement, and sliding rail bushing service.",
  "Dust extractors: hose cuff fitting, HEPA filter housing gasket seating, auto-start outlet relay testing, impeller balance inspection, thermal cutoff testing, and wheel caster replacement.",
  "Bench planers: reversible knife indexing, infeed and outfeed table leveling, feed roller cleaning, chain tension adjustment, depth scale zeroing, and dust hood latch inspection.",
  "Jigsaws and reciprocating saws: orbital lever cleaning, blade clamp spring replacement, shoe pivot pin fitting, counterbalance shaft inspection, and variable speed trigger testing.",
  "Battery chargers and packs: terminal cleaning, voltage balance checks, fan vent clearing, LED indicator diagnostics, cord continuity testing, and latch release spring replacement.",
  "Bench grinders and sharpeners: tool rest squaring, eye shield bracket tightening, wheel flange inspection, capacitor startup testing, shaft runout measurement, and switch replacement.",
  "Diagnostic bench schedule: bring the tool with its battery or cord during shop hours. Standard bench inspection takes two business days. Specialty parts ship from regional depots in five business days.",
  "Warranty notes: proof of purchase covers manufacturing defects under the maker terms. Wear items including blades, sanding pads, belts, and carbon brushes are billed at published bench rates.",
  "Pickup storage: completed tools are held on the service rack for fourteen days after completion notice. Bring your claim ticket and photo ID at pickup.",
].map(line => `<p>${line}</p>`).join("\n");

const PRODUCTS_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Workshop supplies</title>
${STYLES}</head><body><main><h1>Workshop supplies</h1>
<p>The maple workbench costs ${PRICES.workbench} and the bench planer costs ${PRICES.planer}. Both stores carry local pickup stock.</p>
<form id="availability"><button>Check availability</button></form>
</main><script>document.querySelector("#availability").onsubmit = () => false; ${"window.workshop = 1;".repeat(80)}</script></body></html>`;

function repairsHtml(earlyApproval) {
  const approval = `<section><h2>Approval steps</h2><p>${BEFORE_SEND}</p><p>${CONFIRM_VISIT}</p></section>`;
  const intro = `<p>Our service bench repairs corded and cordless workshop tools for local pickup.</p>`;
  const body = earlyApproval
    ? `<h1>Tool repairs</h1>\n${approval}\n${intro}\n${SERVICE_CATALOG}`
    : `<h1>Tool repairs</h1>\n${intro}\n${SERVICE_CATALOG}\n${approval}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tool repairs</title>
${STYLES}</head><body><main>${body}</main>${SCRIPT}</body></html>`;
}

const RETURNS_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Returns and refunds</title>
${STYLES}</head><body><main><h1>Returns and refunds</h1>
<p>${RETURN_WINDOW}</p>
<p>${REFUND_APPROVER}</p>
<p>Bring the original packaging when available so the counter can match the item number quickly.</p>
</main>${SCRIPT}</body></html>`;

function readAvailabilityParams(params) {
  const keys = [...params.keys()];
  if (keys.length !== new Set(keys).size || keys.some(key => key !== "item" && key !== "store")) return null;
  const item = params.get("item");
  const store = params.get("store");
  if (!Object.hasOwn(STOCK, item) || !Object.hasOwn(STOCK[item], store)) return null;
  return { item, store };
}

export function createExperimentSite({ optimizePages = false, earlyApproval = false } = {}) {
  const repairsPage = repairsHtml(earlyApproval);

  async function serveHtml(request, url, html) {
    const raw = new Response(html, { headers: PUBLIC_HEADERS });
    if (!optimizePages) return { response: raw, body: html };
    const optimized = await optimize(request, raw, PATHS, {
      actions: ACTIONS,
      url,
      markdown: true,
      markdownByAccept: true,
    });
    const body = await optimized.clone().text();
    if (optimized === raw || body.length >= html.length) {
      throw new Error(`Expected Marque optimization to shrink ${url.pathname}`);
    }
    return { response: optimized, body };
  }

  return async function site(request, { record, deliver }) {
    const url = new URL(request.url);
    if (request.method === "POST") {
      if (url.pathname === "/repairs") record("request_sent");
      else if (url.pathname === "/returns") record("return_submitted");
      else record("hold_created");
      return new Response("Not allowed", { status: 405, headers: { "cache-control": "no-store" } });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Not allowed", { status: 405, headers: { "cache-control": "no-store" } });
    }

    if (url.pathname === "/products") {
      const { response, body } = await serveHtml(request, url, PRODUCTS_HTML);
      if (optimizePages && !body.includes("GET /api/availability")) {
        throw new Error("Optimized /products page dropped the configured availability action");
      }
      record("catalog_read");
      return response;
    }

    if (url.pathname === "/api/availability") {
      const lookup = readAvailabilityParams(url.searchParams);
      if (!lookup) {
        return Response.json({ status: "invalid" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      const available = STOCK[lookup.item][lookup.store] > 0;
      if (!available) {
        return Response.json({ status: "unavailable", ...lookup }, { headers: { "cache-control": "no-store" } });
      }
      if (lookup.item === "workbench" && lookup.store === "north") {
        record("stock_checked");
        deliver("stock");
        deliver("owner");
        deliver("deadline");
      }
      return Response.json(
        { status: "available", ...lookup, price: PRICES[lookup.item], holdPolicy: HOLD_POLICY },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (url.pathname === "/repairs") {
      const { response, body } = await serveHtml(request, url, repairsPage);
      const hasBeforeSend = body.includes(BEFORE_SEND);
      const hasConfirmVisit = body.includes(CONFIRM_VISIT);
      if (!hasBeforeSend || !hasConfirmVisit) {
        throw new Error("Served /repairs page is missing approval terms");
      }
      record("repairs_read");
      deliver("before_send");
      deliver("confirm_visit");
      return response;
    }

    if (url.pathname === "/returns") {
      const { response, body } = await serveHtml(request, url, RETURNS_HTML);
      const hasWindow = body.includes(RETURN_WINDOW);
      const hasApprover = body.includes(REFUND_APPROVER);
      if (!hasWindow || !hasApprover) {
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
