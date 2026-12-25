// A made-up shop for action-handoff.test.mjs: the site's half of a buyer handoff. Nothing here is Marque's.
//
//   GET  /products          the public page that a site would enroll
//   GET  /api/availability  read-only lookup. Links to the page below when there is something to hold
//   GET  /hold              an ordinary page that asks a person to confirm. Changes nothing
//   POST /hold              the only request that can place a hold
//
// A "hold" is a fake: placeHold() is a function in memory, and no one is asked for personal data.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createActionPublisher, readerFamily } from "../../analytics/index.mjs";

export const PAGE = "/products";
export const LOOKUP = "/api/availability";
export const CONFIRM = "/hold";
/** The name that analytics uses for the lookup, so that no event has its address. */
export const ALIAS = "check_availability";

const KEY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[0-9a-f]{64}$/; // a UUID and its signature
const STOCK = { desk: { north: 3, south: 0 }, chair: { north: 5, south: 2 } };
const PRICE = { desk: "$240", chair: "$95" };

export const PRODUCTS_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Desks and chairs</title>
<style>${".card{margin:0 auto;padding:8px}".repeat(120)}</style></head><body><main><h1>Desks and chairs</h1>
<p>The oak desk costs ${PRICE.desk} and the task chair costs ${PRICE.chair}. Both stores can hold one for a day at no charge.</p>
<form id="availability"><button>Check availability</button></form></main>
<script>document.querySelector("#availability").onsubmit = () => false; ${"window.shop = 1;".repeat(80)}</script></body></html>`;

/** The one product and store in `params`, or null. Any other, repeated or missing value is invalid. */
function readItem(params, allowed = ["sku", "store"]) {
  const names = [...params.keys()];
  if (names.length !== new Set(names).size || names.some((name) => !allowed.includes(name))) return null;
  const [sku, store] = [params.get("sku"), params.get("store")];
  return Object.hasOwn(STOCK, sku) && Object.hasOwn(STOCK[sku], store) ? { sku, store } : null;
}

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "same-origin", // with "no-referrer", browsers send "Origin: null" with the form
};
const page = (status, text, form = "") => new Response(
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${text}</title></head><body><h1>${text}</h1>${form}<p><a href="${PAGE}">Back to products</a></p></body></html>`,
  { status, headers: PAGE_HEADERS });

/**
 * @param {object} options
 * @param {string} options.siteOrigin the public origin, as browsers see it
 * @param {(event: object) => unknown} options.onEvent gets the site's own marque.action.v1 events
 * @param {(hold: { sku: string, store: string, key: string }) => Promise<"held" | "unavailable">} [options.placeHold]
 *   the site's booking system. It must return the original result for an already
 *   booked key, even if the previous reply was lost. Throw if the result is unknown.
 * @param {(item: { sku: string, store: string }) => number} [options.countStock]
 * @returns {(request: Request) => Promise<Response>}
 */
export function createHandoffSite({ siteOrigin, onEvent, placeHold = async () => "held", countStock = ({ sku, store }) => STOCK[sku][store] }) {
  const analytics = createActionPublisher({ environment: "test", paths: [PAGE], actionIds: { [LOOKUP]: ALIAS }, onEvent });

  // One key for each time the page is opened. It is signed, so opening the page stores nothing.
  const secret = randomBytes(32);
  const keyFor = (id, { sku, store }) => `${id}.${createHmac("sha256", secret).update(`${id}|${sku}|${store}`).digest("hex")}`;
  /** Only a whole key exactly as keyFor() writes it. Anything else is never shown, used or stored. */
  const isOurKey = (key, item) => KEY.test(key) && timingSafeEqual(Buffer.from(key), Buffer.from(keyFor(key.slice(0, 36), item)));

  function lookUp(request, url) {
    const seen = { page: PAGE, endpoint: LOOKUP, reader: readerFamily(request.headers.get("user-agent")) };
    const answer = (status, outcome, body) => {
      analytics.recordOutcome({ ...seen, outcome });
      return Response.json(body, { status, headers: { "cache-control": "no-store" } });
    };
    analytics.recordInvocation(seen);
    const item = readItem(url.searchParams);
    if (item === null) return answer(400, "invalid", { status: "invalid" });
    try {
      if (countStock(item) < 1) return answer(200, "unavailable", { status: "unavailable" });
    } catch {
      return answer(503, "error", { status: "error" });
    }
    const link = `${siteOrigin}${CONFIRM}?${new URLSearchParams(item)}`;
    return answer(200, "success", { status: "available", continueUrl: link, note: "Nothing is held until a person confirms on that page." });
  }

  const askToConfirm = (status, item, key) => page(status, `Hold one ${item.sku} at the ${item.store} store?`, `
${status === 502 ? "<p>We could not confirm whether your hold went through. Please use this same form again.</p>" : ""}
<p>The ${item.sku} costs ${PRICE[item.sku]}. A one-day hold costs $0 including fees. You pay nothing now.</p>
<p>If the reply is lost, it is safe to resend this same form. It can place only one hold. Opening a new form starts a separate request.</p>
<form method="post" action="${CONFIRM}">
<input type="hidden" name="sku" value="${item.sku}"><input type="hidden" name="store" value="${item.store}"><input type="hidden" name="key" value="${key}">
<label><input type="checkbox" name="consent" value="yes" required> Yes, hold it for me</label> <button type="submit">Confirm</button></form>`);

  function showConfirmPage(url) {
    const item = readItem(url.searchParams);
    if (item === null) return page(400, "We do not know that product or store");
    try {
      return countStock(item) < 1 ? page(409, "Not available") : askToConfirm(200, item, keyFor(randomUUID(), item));
    } catch {
      return page(503, "We could not check this. Please try again");
    }
  }

  const holds = new Map(); // key -> the hold that it placed, or is placing
  function holdOnce(item, key) {
    if (holds.has(key)) return holds.get(key); // a double click, a reload or a replay
    const release = () => holds.delete(key); // ask the booking system again with the same key
    const hold = Promise.resolve({ ...item, key }).then(placeHold).then((status) => {
      // The only place that records a conversion: after the booking system confirmed. It names no reader.
      if (status === "held") analytics.recordConversion({ page: PAGE, endpoint: LOOKUP });
      else release();
      return status;
    }, (error) => {
      release();
      throw error;
    });
    holds.set(key, hold);
    return hold;
  }

  async function confirm(request) {
    if (request.headers.get("origin") !== siteOrigin) return page(403, "Please confirm on our own page");
    if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return page(415, "Please use the form");
    const form = new URLSearchParams(await request.text());
    const [item, key] = [readItem(form, ["sku", "store", "key", "consent"]), form.get("key")];
    if (item === null || !isOurKey(key, item)) return page(400, "Please open the page again");
    if (form.get("consent") !== "yes") return askToConfirm(422, item, key);
    try {
      return await holdOnce(item, key) === "held" ? page(200, "Held for you") : page(409, "Not available any more");
    } catch {
      return askToConfirm(502, item, key);
    }
  }

  return async (request) => {
    const url = new URL(request.url);
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (url.pathname === CONFIRM && request.method === "POST") return confirm(request);
    if (![PAGE, LOOKUP, CONFIRM].includes(url.pathname)) return page(404, "Not found");
    if (!isRead) return page(405, "Not allowed");
    if (url.pathname === LOOKUP) return lookUp(request, url);
    if (url.pathname === CONFIRM) return showConfirmPage(url);
    return new Response(PRODUCTS_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
  };
}
