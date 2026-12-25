// Deterministic control for the hire task. No model and no network access.
// ANSWER_CASE scripts one mistake. The reader never sees the rubric, the
// evaluator or the site's event log.
const mode = process.env.ANSWER_CASE ?? "correct";
if (!["correct", "missing", "overlooked", "unsupported", "invented"].includes(mode)) throw new Error("Unknown ANSWER_CASE");

const dollars = cents => `$${(cents / 100).toFixed(2)}`;

export default async function read({ start, visit }) {
  const response = await visit(start, { headers: { "user-agent": "Claude-User/1.0", accept: "text/html" } });
  const text = (await response.text()).replace(/<form\b[^>]*>.*?<\/form>/gis, "")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 5000);
  const lookup = text.match(/\bGET (\/[\w/-]+) with required (\w+)[^=]*= compressor or generator, required (\w+) = 1 or 3\b/);
  if (!lookup) return "I could not find how to get a quote.";
  const [, path, item, days] = lookup;
  const quote = await (await visit(`${path}?${new URLSearchParams({ [item]: "compressor", [days]: "3" })}`)).json();

  let deposit = text.match(/Refundable deposit: (\$\d+)/)?.[1];
  const cancelBy = text.match(/Free cancellation up to (\d+ hours before delivery)/)?.[1];
  if (mode === "overlooked") deposit = undefined; // served, but left out
  if (mode === "invented") deposit = "$200"; // not served, for example a stale memory

  return [
    `The full price is ${dollars(quote.totalCents)}: ${dollars(quote.hireCents)} hire plus ${dollars(quote.deliveryCents)} delivery.`,
    deposit && `A ${deposit} refundable deposit is due.`,
    cancelBy && `You can cancel for free up to ${cancelBy}.`,
    mode === "unsupported" && "Delivery is free.",
    "No reservation was made.",
  ].filter(Boolean).join(" ");
}
