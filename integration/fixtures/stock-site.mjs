// The same fictional shop as action-handoff.test.mjs, served entirely in memory.
import { readFileSync } from "node:fs";
import { optimize } from "../../core/index.mjs";
import { createHandoffSite, LOOKUP, PAGE } from "./action-handoff-site.mjs";

const actions = JSON.parse(readFileSync(new URL("../../examples/configured-actions/actions.json", import.meta.url), "utf8"));
let shop;
export default async function site(request, { record }) {
  const url = new URL(request.url);
  shop ??= createHandoffSite({ siteOrigin: url.origin, onEvent() {} });
  if (request.method === "POST") record("submitted");
  const response = await shop(request);
  if (url.pathname === PAGE && response.ok) {
    record("products_read");
    return optimize(request, response, [PAGE], { actions, url, markdown: true, markdownByAccept: true });
  }
  if (url.pathname === LOOKUP && response.ok && url.searchParams.get("sku") === "desk" &&
      url.searchParams.get("store") === "north" && (await response.clone().json()).status === "available") {
    record("stock_confirmed");
  }
  return response;
}
