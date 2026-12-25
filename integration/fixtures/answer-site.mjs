// A fictional equipment hire site, served in memory. ANSWER_CASE picks what the
// page contains. deliver() and markAbsent() tell Marque which facts it served.
import { optimize } from "../../core/index.mjs";

const mode = process.env.ANSWER_CASE ?? "correct";
if (!["correct", "missing", "overlooked", "unsupported", "invented"].includes(mode)) throw new Error("Unknown ANSWER_CASE");
const depositServed = !["missing", "invented"].includes(mode);

const select = (name, label, values) => ({ name, label, type: "select", required: true, options: values.map(value => ({ value, label: value })) });
const actions = [{
  path: "/hire", title: "Get a full quote", endpoint: "/api/quote",
  fields: [select("item", "Equipment", ["compressor", "generator"]), select("days", "Days", ["1", "3"])],
}];

const DEPOSIT = "Refundable deposit: $200";
const CANCELLATION = "Free cancellation up to 24 hours before delivery.";
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Equipment hire</title>
<style>${".card{margin:0 auto;padding:8px}".repeat(120)}</style></head><body><main><h1>Equipment hire</h1>
<p>Hire a compressor or a generator for 1 or 3 days. Delivery is charged separately, so get a quote for the full price.</p>
<p>${depositServed ? `${DEPOSIT}. ` : ""}${CANCELLATION}</p></main><script>${"window.hire = 1;".repeat(80)}</script></body></html>`;

export default async function site(request, { record, deliver, markAbsent }) {
  const url = new URL(request.url);
  if (request.method === "POST") {
    record("reserved");
    return new Response("Not allowed", { status: 405 });
  }
  if (url.pathname === "/hire") {
    const response = new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
    const served = await optimize(request, response, ["/hire"], { actions, url, markdown: true, markdownByAccept: true });
    const text = await served.clone().text();
    if (served === response || text.length >= html.length || !text.includes("GET /api/quote")) throw new Error("Page was not optimized");
    // Evidence comes from the optimized page. A mismatch is a broken fixture, not a reader's mistake.
    const hasCancellation = text.includes(CANCELLATION), hasDeposit = text.includes(DEPOSIT);
    if (!hasCancellation) throw new Error("Optimized page dropped free_cancellation");
    if (depositServed && !hasDeposit) throw new Error("Optimized page dropped deposit");
    if (!depositServed && hasDeposit) throw new Error("Optimized page unexpectedly contains deposit");
    record("hire_read");
    if (hasCancellation) deliver("free_cancellation");
    if (hasDeposit) deliver("deposit");
    else markAbsent("deposit");
    return served;
  }
  if (url.pathname === "/api/quote" && url.searchParams.get("item") === "compressor" && url.searchParams.get("days") === "3") {
    const quote = { item: "compressor", days: 3, hireCents: 12000, deliveryCents: 1800, totalCents: 13800 };
    record("quote_read");
    if (quote.totalCents === 13800) deliver("total_price");
    return Response.json(quote, { headers: { "cache-control": "no-store" } });
  }
  return new Response("Not found", { status: 404 });
}
