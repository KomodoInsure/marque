// The site's one read-only endpoint, GET /api/plan-estimate. It prices a plan of
// Kestrel, the fictional product on /pricing-demo, from the query string alone: it
// stores nothing, calls nothing and gives the same answer every time.

export const PLANS = Object.freeze({
  free: Object.freeze({ name: "Free", seatPrice: 0, maxSeats: 3, records: "1,000 records" }),
  starter: Object.freeze({ name: "Starter", seatPrice: 19, maxSeats: 25, records: "50,000 records" }),
  team: Object.freeze({ name: "Team", seatPrice: 49, maxSeats: null, records: "Unlimited records" }),
});

export const BILLING = Object.freeze({ monthly: 12, annual: 10 }); // months paid for per year
export const MAX_SEATS = 500;
export const ESTIMATE_PATH = "/api/plan-estimate";

const FIELDS = ["plan", "seats", "billing"];

/**
 * @param {URLSearchParams} query
 * @returns {{ status: number, body: object }}
 */
export function planEstimate(query) {
  const problems = [];
  for (const name of new Set(query.keys())) {
    if (!FIELDS.includes(name)) problems.push("The query has a field this endpoint does not take.");
    else if (query.getAll(name).length > 1) problems.push(`"${name}" must appear once.`);
  }
  const planId = query.get("plan") ?? "";
  const plan = Object.hasOwn(PLANS, planId) ? PLANS[planId] : null;
  if (!plan) problems.push('"plan" must be free, starter or team.');
  const rawSeats = query.get("seats") ?? "";
  const seats = /^[0-9]{1,3}$/.test(rawSeats) ? Number(rawSeats) : 0;
  if (seats < 1 || seats > MAX_SEATS) problems.push(`"seats" must be a whole number from 1 to ${MAX_SEATS}.`);
  const billing = query.get("billing") || "monthly";
  if (!Object.hasOwn(BILLING, billing)) problems.push('"billing" must be monthly or annual.');
  if (problems.length > 0) return { status: 400, body: { error: "invalid_query", problems: [...new Set(problems)] } };

  const fits = plan.maxSeats === null || seats <= plan.maxSeats;
  const perMonth = plan.seatPrice * seats;
  return {
    status: 200,
    body: {
      product: "Kestrel (fictional)",
      plan: plan.name,
      seats,
      billing,
      available: fits,
      currency: "USD",
      pricePerSeatPerMonth: plan.seatPrice,
      dueEachPeriod: fits ? (billing === "annual" ? perMonth * BILLING.annual : perMonth) : null,
      totalPerYear: fits ? perMonth * BILLING[billing] : null,
      records: plan.records,
      note: fits
        ? billing === "annual" ? "Annual billing charges ten months for twelve." : "Billed monthly."
        : `${plan.name} allows up to ${plan.maxSeats} seats.`,
    },
  };
}

/** Answer GET and HEAD; refuse every other method. */
export function planEstimateResponse(request) {
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(`${JSON.stringify({ error: "method_not_allowed" })}\n`, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
  }
  const { status, body } = planEstimate(new URL(request.url).searchParams);
  return new Response(request.method === "HEAD" ? null : `${JSON.stringify(body, null, 2)}\n`, { status, headers });
}
