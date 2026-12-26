// Site 2: Tarnside, an outdoor shop. The page has specifications and prices. Stock
// in a store is only in the lookup, and differs in every trial, so no page states it.
import { createHash } from "node:crypto";
import { faq, icon, para, renderDocument, section, stories, table, usd, widget, widgetScript } from "./chrome.mjs";

const BRAND = "Tarnside";
const ENDPOINT = "/api/availability";
const TENTS = [
  ["ridgeline-2", "Ridgeline 2", 289, 2, "1.9 kg", "3-season"], ["ridgeline-3", "Ridgeline 3", 349, 3, "2.4 kg", "3-season"],
  ["cairn-1", "Cairn 1", 219, 1, "1.2 kg", "3-season"], ["cairn-2", "Cairn 2", 259, 2, "1.6 kg", "3-season"],
  ["skerry-2", "Skerry 2", 429, 2, "2.6 kg", "4-season"], ["skerry-3", "Skerry 3", 499, 3, "3.1 kg", "4-season"],
  ["fellside-4", "Fellside 4", 379, 4, "5.8 kg", "3-season"], ["fellside-6", "Fellside 6", 459, 6, "8.2 kg", "3-season"],
  ["lantern-5", "Lantern 5", 529, 5, "9.4 kg", "Summer"], ["moorland-2", "Moorland 2", 169, 2, "2.3 kg", "Summer"],
  ["moorland-3", "Moorland 3", 199, 3, "2.9 kg", "Summer"], ["packlight-1", "Packlight 1", 319, 1, "0.9 kg", "3-season"],
];
const STORES = [["keswick", "Keswick"], ["ambleside", "Ambleside"], ["harrogate", "Harrogate"], ["buxton", "Buxton"], ["fort-william", "Fort William"], ["bristol", "Bristol"]];

/** Units on the shelf, 11 to 89, from the trial's seed. */
export const stock = (seed, sku, store) => 11 + createHash("sha256").update(`${seed}:${sku}:${store}`).digest().readUInt32BE(0) % 79;

const fields = [
  { name: "sku", label: "Tent", type: "select", required: true, options: TENTS.map(([value, label]) => ({ value, label })) },
  { name: "store", label: "Store", type: "select", required: true, options: STORES.map(([value, label]) => ({ value, label })) },
];

const card = ([sku, name, price, sleeps, weight, season], i) => `<article id="${sku}" class="rounded-3xl p-8 ring-1"><img src="/images/${sku}.webp" alt="${name} tent" width="640" height="480"/><h2 class="text-xl font-semibold">${name}</h2><p class="text-2xl font-bold">${usd(price)}</p><ul>${
  [`Sleeps ${sleeps}`, `Packed weight ${weight}`, `${season} use`, `Flysheet ${i % 2 ? "20D ripstop nylon, 1,500 mm" : "30D polyester, 3,000 mm"}`, `Poles ${i % 3 ? "7000-series aluminium" : "DAC Featherlite"}`].map((x, k) => `<li>${icon(k)}${x}</li>`).join("")}</ul>${
  para(`The ${name} pitches in under ten minutes and packs into its own stuff sack. The groundsheet clips out for cleaning, and spare pegs, a repair sleeve and guylines come in the bag.`)}${
  para("Store stock changes through the day. Use the store stock checker for the current number.")}</article>`;

const FAQ = [
  ["Can I see a tent pitched?", "Every store keeps at least three tents pitched. Call ahead if you want to see a particular one."],
  ["What is your returns policy?", "Unused tents can come back within 60 days. Bring the receipt or your order number."],
  ["Do you repair tents?", "Yes. Our workshop replaces poles and zips, and re-proofs flysheets, usually within two weeks."],
  ["How long is the guarantee?", "Three years on fabric and stitching, and five years on aluminium poles."],
  ["Can I collect from a store?", "Yes. Choose collection at checkout and we will email you when your order is ready."],
  ["Do you hire tents?", "Not at the moment. Several campsites near our stores do."],
];
const CARE = ["Before your first trip", "Pitching in wind", "Drying and storage", "Looking after zips", "Cleaning the flysheet", "Choosing a groundsheet", "Reducing condensation", "Packing for a long walk"].map(topic =>
  `<h3>${topic}</h3>${para("Pitch the tent once at home so you know where everything goes. Peg the windward side first, keep the doors closed until the poles are in, and tension the flysheet again after an hour because fabric relaxes as it cools.")}${para("Let it dry completely before you store it. Hang it somewhere airy, brush off grit, and keep it loosely packed in a cotton sack. A tent stored damp loses its coating long before the fabric wears out.")}`).join("");

const links = [["/tents", "Tents"], ["/stores", "Stores"]];
const tents = () => renderDocument({
  brand: BRAND, title: `Tents | ${BRAND}`, description: "Tents for every season.", links, cssKb: 140, payloadKb: 170,
  script: widgetScript("stock", ENDPOINT),
  main: `<h1>Tents</h1>${para("Twelve tents for summer weekends, long walks and winter camps, all tested in the Lake District.")}${
    widget({ id: "stock", title: "Store stock checker", button: "Check stock", controls: fields })
  }<div class="grid grid-cols-1 gap-8 lg:grid-cols-3">${TENTS.map(card).join("")}</div>${
    section("Compare tents", table(["Tent", "Price", "Sleeps", "Weight", "Season"], TENTS.map(([, n, p, s, w, k]) => [n, usd(p), s, w, k])))
  }${section("Care and pitching", CARE)}${section("From our customers", stories([
    "Two weeks of rain on Skye and not a drop inside.", "Light enough that I stopped noticing it was in my pack.",
    "The staff pitched three for us before we chose.", "Ten years old, one new zip, still going.",
  ]))}${section("Questions and answers", faq(FAQ))}`,
});
const stores = () => renderDocument({
  brand: BRAND, title: `Stores | ${BRAND}`, description: "Six stores across Britain.", links, cssKb: 120, payloadKb: 120,
  main: `<h1>Stores</h1>${table(["Store", "Opening hours", "Workshop"], STORES.map(([, n], i) => [n, "Monday to Saturday 9:00 to 18:00, Sunday 10:00 to 16:00", i % 2 ? "Collection only" : "On site"]))}${para('Stock for each store is in the checker on the <a href="/tents">tents page</a>.')}`,
});
const home = () => renderDocument({
  brand: BRAND, title: `${BRAND} | Outdoor equipment`, description: "Tents and equipment from six stores.", links, cssKb: 120, payloadKb: 120,
  main: `<h1>Good equipment, honest advice</h1>${para('Browse our <a href="/tents">tents</a> or find <a href="/stores">a store near you</a>.')}${para("We have sold outdoor equipment since 1974, and every member of staff camps.")}`,
});

export default {
  id: "inventory",
  pages: { "/": home, "/tents": tents, "/stores": stores },
  action: {
    path: "/tents", endpoint: ENDPOINT, title: "Store stock checker", submit: "Check stock", fields,
    description: "Returns how many units of a tent are in stock in a store right now.",
  },
  answerAction: ({ sku, store }, seed) => {
    const units = stock(seed, sku, store);
    const [name, label] = [TENTS.find(t => t[0] === sku)[1], STORES.find(s => s[0] === store)[1]];
    return { tent: name, store: label, units_in_stock: units, summary: `${units} in stock in ${label}.` };
  },
  task: {
    question: "I want to pick up a Ridgeline 2 tent from Tarnside's Harrogate store today. How many do they have in stock there right now, and what does it cost?",
    answerFormat: "the number in stock and the price",
    expectedParams: { sku: "ridgeline-2", store: "harrogate" },
    support: ["/tents", ENDPOINT],
    expected: seed => ({ include: ["289"], amount: stock(seed, "ridgeline-2", "harrogate") }),
    range: [11, 89],
    traps: {},
  },
};
