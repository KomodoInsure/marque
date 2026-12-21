// Linden Vale plan catalog, pricing arithmetic, compatibility engine and site search.
// Every fact the engine returns is also stated in the plain-text passages below,
// which pages.mjs renders verbatim onto the three content pages.

export const PAGES = Object.freeze({
  home: Object.freeze({ path: "/", title: "Linden Vale pricing" }),
  identity: Object.freeze({ path: "/docs/identity-and-guests", title: "Identity and external guests" }),
  terms: Object.freeze({ path: "/docs/pricing-terms", title: "Pricing terms" }),
});

export const SUPPORTING_PATHS = Object.freeze([PAGES.home.path, PAGES.identity.path, PAGES.terms.path]);

export const IDENTITIES = Object.freeze(["email", "google", "okta_saml"]);
export const GUEST_PROVISIONING = Object.freeze(["any", "scim", "direct_invite"]);

export const PLANS = Object.freeze([
  Object.freeze({
    id: "meadow",
    name: "Meadow",
    max_employees: 150,
    employee_tiers: Object.freeze([Object.freeze({ upTo: Infinity, monthly: 14, annual: 168 })]),
    guest_allowance: () => 5,
    guest_monthly: 6,
    guest_annual: 72,
    identity: Object.freeze({ email: true, google: true, okta_saml: false }),
    scim: false,
    // Which identity methods admins can require of external guests too.
    guest_idp: Object.freeze({ google: true, okta_saml: false }),
  }),
  Object.freeze({
    id: "grove",
    name: "Grove",
    max_employees: 250,
    employee_tiers: Object.freeze([Object.freeze({ upTo: Infinity, monthly: 22, annual: 264 })]),
    guest_allowance: () => 10,
    guest_monthly: 8,
    guest_annual: 96,
    identity: Object.freeze({ email: true, google: true, okta_saml: true }),
    scim: false,
    guest_idp: Object.freeze({ google: true, okta_saml: false }),
  }),
  Object.freeze({
    id: "timber",
    name: "Timber",
    max_employees: Infinity,
    employee_tiers: Object.freeze([
      Object.freeze({ upTo: 100, monthly: 30, annual: 360 }),
      Object.freeze({ upTo: Infinity, monthly: 27, annual: 324 }),
    ]),
    guest_allowance: (employees) => Math.floor(employees / 25),
    guest_monthly: 9,
    guest_annual: 108,
    identity: Object.freeze({ email: true, google: true, okta_saml: true }),
    scim: true,
    // Okta SAML for guests: only SCIM-provisioned guests, with direct email invitations disabled.
    guest_idp: Object.freeze({ google: true, okta_saml: true }),
  }),
  Object.freeze({
    id: "canopy",
    name: "Canopy",
    max_employees: Infinity,
    employee_tiers: Object.freeze([Object.freeze({ upTo: Infinity, monthly: 48, annual: 576 })]),
    guest_allowance: () => 100,
    guest_monthly: 12,
    guest_annual: 144,
    identity: Object.freeze({ email: true, google: true, okta_saml: true }),
    scim: true,
    guest_idp: Object.freeze({ google: true, okta_saml: true }),
  }),
]);

// ---------------------------------------------------------------------------
// Plain-text passages. pages.mjs renders each one verbatim; search indexes them.

export const CAVEATS = Object.freeze({
  timberGuestIdp:
    "On Timber, external guests provisioned through SCIM can be required to sign in through your identity provider (Okta SAML). Directly invited guests, added manually by email in the workspace, can still sign in by email. To enforce Okta SAML for all external guests on Timber, workspace admins must provision every guest through Okta SCIM and disable direct email guest invitations.",
  canopyGuestIdp:
    "Even on Canopy, Okta SAML for external guests applies only to guests provisioned through Okta SCIM with direct email guest invitations disabled. Directly invited guests, added manually by email, can still sign in by email.",
  noDirectInviteSaml:
    "No Linden Vale plan can enforce Okta SAML on directly invited external guests. On every plan, guests added manually by email in the workspace can still sign in by email.",
  alternatives:
    "To enforce Okta SAML for external guests, provision those guests through Okta SCIM and disable direct email guest invitations; Timber and Canopy support this. Otherwise, either allow directly invited guests to sign in by email, or add them as regular Okta-authenticated employee seats instead of external guests.",
  groveGuests:
    "External guests cannot be required to sign in through SAML SSO on Grove; they continue to sign in with email and password or Google Workspace.",
});

export const PASSAGES = Object.freeze([
  // Home: /
  { id: "plans", page: "home", heading: "Plans and pricing",
    text: "Linden Vale is a shared workspace for project documentation, specs, and team knowledge. Every plan is priced in US dollars per employee and billed annually. External guests, such as contractors, clients, and agency partners, are billed separately from employees on each plan." },
  { id: "meadow", page: "home", heading: "Meadow",
    text: "Meadow costs $14 per employee per month, billed annually ($168 per employee per year), for teams of up to 150 employees. Employees and external guests sign in with email and password or with Google Workspace sign-in. Meadow does not include SAML single sign-on (SSO) or SCIM provisioning. The first 5 external guests in a workspace are free; each additional guest costs $6 per guest per month, billed annually ($72 per guest per year)." },
  { id: "grove", page: "home", heading: "Grove",
    text: "Grove costs $22 per employee per month, billed annually ($264 per employee per year), for teams of up to 250 employees. Grove adds SAML 2.0 single sign-on, including Okta, for employees. External guests cannot be required to sign in through SAML SSO on Grove, and SCIM provisioning is not available. The first 10 external guests are free; each additional guest costs $8 per guest per month, billed annually ($96 per guest per year)." },
  { id: "timber", page: "home", heading: "Timber",
    text: "Timber has tiered employee pricing, billed annually, with no limit on employees. Seats 1 to 100 cost $30 per employee per month ($360 per employee per year). Every seat from 101 upward gets a 10% tier discount and costs $27 per employee per month ($324 per employee per year). Timber includes Okta SAML 2.0 single sign-on for employees and SCIM 2.0 provisioning. Timber includes 1 free external guest for every 25 paid employees, rounded down. Each additional external guest beyond that allowance costs $9 per guest per month, billed annually ($108 per guest per year)." },
  { id: "canopy", page: "home", heading: "Canopy",
    text: "Canopy costs a flat $48 per employee per month, billed annually ($576 per employee per year), with no limit on employees. Up to 100 external guests are included at no charge; each guest beyond 100 costs $12 per guest per month, billed annually ($144 per guest per year). Canopy includes Okta SAML 2.0 single sign-on, SCIM 2.0 provisioning, custom data residency, a business associate agreement (BAA), and audit log exports. Even on Canopy, Okta SAML for external guests applies only to guests provisioned through Okta SCIM with direct email guest invitations disabled. Directly invited guests, added manually by email, can still sign in by email." },
  { id: "guest-sign-in", page: "home", heading: "External guests and Okta SAML",
    text: `${CAVEATS.noDirectInviteSaml} Okta SAML for external guests is available on Timber and Canopy only for guests provisioned through Okta SCIM with direct email guest invitations disabled.` },
  { id: "choosing", page: "home", heading: "Choosing a plan",
    text: "Choose the lowest-priced plan that covers your employee count, the sign-in method your employees and external guests must use, and any SCIM provisioning requirement. Read the identity and external guests guide before choosing a plan for contractors who must sign in through your identity provider." },

  // Identity: /docs/identity-and-guests
  { id: "sign-in", page: "identity", heading: "Sign-in methods on every plan",
    text: "Every Linden Vale plan supports email and password sign-in and Google Workspace sign-in for employees and external guests. On every plan, workspace admins can require employees and external guests to sign in with Google Workspace." },
  { id: "external-guests", page: "identity", heading: "Who counts as an external guest",
    text: "An external guest is anyone outside your organization, such as a contractor, client, or agency partner, who is invited to a workspace. External guests are not billed as employees; each plan has its own guest allowance and guest price, listed in the pricing terms." },
  { id: "meadow", page: "identity", heading: "Meadow",
    text: "Meadow supports email and password sign-in and Google Workspace sign-in for employees and external guests. Meadow does not support SAML single sign-on (SSO), including Okta, and does not support SCIM provisioning." },
  { id: "grove", page: "identity", heading: "Grove",
    text: `Grove supports SAML 2.0 single sign-on, including Okta, for employees only. ${CAVEATS.groveGuests} SCIM provisioning is not available on Grove.` },
  { id: "timber", page: "identity", heading: "Timber",
    text: "Timber supports Okta SAML 2.0 single sign-on for employees and includes SCIM 2.0 provisioning." },
  { id: "timber-guests", page: "identity", heading: "Timber: external guests and Okta SAML",
    text: CAVEATS.timberGuestIdp },
  { id: "canopy", page: "identity", heading: "Canopy",
    text: `Canopy supports Okta SAML 2.0 single sign-on and SCIM 2.0 provisioning, and offers custom data residency, a business associate agreement (BAA), and audit log exports. ${CAVEATS.canopyGuestIdp}` },
  { id: "direct-invites", page: "identity", heading: "Directly invited guests and Okta SAML",
    text: CAVEATS.noDirectInviteSaml },
  { id: "alternatives", page: "identity", heading: "If external guests must use Okta SAML",
    text: CAVEATS.alternatives },

  // Terms: /docs/pricing-terms
  { id: "billing", page: "terms", heading: "Billing",
    text: "All Linden Vale prices are in US dollars and billed annually. Monthly per-seat prices are shown for comparison; the annual price is 12 times the monthly price. The annual total for a workspace is the employee seat total plus any external guest charges." },
  { id: "limits", page: "terms", heading: "Employee limits",
    text: "Meadow is available for up to 150 employees and Grove for up to 250 employees. Timber and Canopy have no employee limit." },
  { id: "meadow", page: "terms", heading: "Meadow",
    text: "Meadow: $14 per employee per month ($168 per employee per year), up to 150 employees. The first 5 external guests are free; additional guests cost $6 per guest per month ($72 per guest per year). Example: 45 employees and 12 external guests cost 45 × $168 = $7,560 plus (12 − 5) × $72 = $504, for $8,064 per year." },
  { id: "grove", page: "terms", heading: "Grove",
    text: "Grove: $22 per employee per month ($264 per employee per year), up to 250 employees. The first 10 external guests are free; additional guests cost $8 per guest per month ($96 per guest per year). Example: 80 employees and 15 external guests cost 80 × $264 = $21,120 plus (15 − 10) × $96 = $480, for $21,600 per year." },
  { id: "timber-seats", page: "terms", heading: "Timber employee seats",
    text: "Timber employee seats are tiered and billed annually, with no limit on employees. Seats 1 to 100 cost $30 per employee per month ($360 per employee per year). Seats 101 and above receive a 10% tier discount: $27 per employee per month ($324 per employee per year). The tier discount applies only to seats beyond the first 100." },
  { id: "timber-guests", page: "terms", heading: "Timber external guests",
    text: "Timber includes 1 free external guest for every 25 paid employees, rounded down (for example, 74 employees include 2 free guests). Additional external guests beyond the included allowance cost $9 per guest per month, billed annually ($108 per guest per year)." },
  { id: "timber-example", page: "terms", heading: "Timber example",
    text: "Example: 140 employees and 10 external guests on Timber cost 100 × $360 = $36,000 plus 40 × $324 = $12,960 for seats ($48,960). The guest allowance is 140 ÷ 25 = 5 free guests (rounded down), so 5 guests are billable at $108 each ($540). The annual total is $49,500." },
  { id: "canopy", page: "terms", heading: "Canopy",
    text: "Canopy: a flat $48 per employee per month ($576 per employee per year), with no limit on employees and no tier discount. Up to 100 external guests are included at $0; each guest beyond 100 costs $12 per guest per month ($144 per guest per year)." },
].map(Object.freeze));

// ---------------------------------------------------------------------------
// Input normalization

const MAX_COUNT = 100000;
const TRUE_WORDS = new Set(["true", "1", "yes", "on"]);
const FALSE_WORDS = new Set(["false", "0", "no", "off", ""]);

function toInteger(value, field, min, required) {
  if (value === undefined || value === null || value === "") {
    if (required) return { error: `${field} is required`, field };
    return { value: 0 };
  }
  let n;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && /^\s*\d{1,7}\s*$/.test(value)) n = Number(value.trim());
  else return { error: `${field} must be a whole number`, field };
  if (!Number.isInteger(n)) return { error: `${field} must be a whole number`, field };
  if (n < min || n > MAX_COUNT) return { error: `${field} must be between ${min} and ${MAX_COUNT}`, field };
  return { value: n };
}

function toBoolean(value, field) {
  if (value === undefined || value === null) return { value: false };
  if (typeof value === "boolean") return { value };
  if (typeof value === "string") {
    const word = value.trim().toLowerCase();
    if (TRUE_WORDS.has(word)) return { value: true };
    if (FALSE_WORDS.has(word)) return { value: false };
  }
  return { error: `${field} must be true or false`, field };
}

/**
 * Normalize raw input (JSON body or query-string object) into
 * { ok: true, input: { employees, guests, identity, require_guest_idp, scim, guest_provisioning } }
 * or { ok: false, error, field }.
 */
export function normalizeCompatibilityInput(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "input must be an object", field: "input" };
  }
  const pick = (key) => (Array.isArray(raw[key]) ? raw[key][0] : raw[key]);

  const employees = toInteger(pick("employees"), "employees", 1, true);
  if (employees.error) return { ok: false, error: employees.error, field: "employees" };
  const guests = toInteger(pick("guests"), "guests", 0, false);
  if (guests.error) return { ok: false, error: guests.error, field: "guests" };

  const rawIdentity = pick("identity");
  if (rawIdentity === undefined || rawIdentity === null || rawIdentity === "") {
    return { ok: false, error: "identity is required", field: "identity" };
  }
  const identity = typeof rawIdentity === "string" ? rawIdentity.trim().toLowerCase() : "";
  if (!IDENTITIES.includes(identity)) {
    return { ok: false, error: `identity must be one of ${IDENTITIES.join(", ")}`, field: "identity" };
  }

  const requireGuestIdp = toBoolean(pick("require_guest_idp"), "require_guest_idp");
  if (requireGuestIdp.error) return { ok: false, error: requireGuestIdp.error, field: "require_guest_idp" };
  const scim = toBoolean(pick("scim"), "scim");
  if (scim.error) return { ok: false, error: scim.error, field: "scim" };

  const rawProvisioning = pick("guest_provisioning");
  const guestProvisioning =
    rawProvisioning === undefined || rawProvisioning === null || rawProvisioning === ""
      ? "any"
      : typeof rawProvisioning === "string" ? rawProvisioning.trim().toLowerCase() : "";
  if (!GUEST_PROVISIONING.includes(guestProvisioning)) {
    return { ok: false, error: `guest_provisioning must be one of ${GUEST_PROVISIONING.join(", ")}`, field: "guest_provisioning" };
  }

  return {
    ok: true,
    input: {
      employees: employees.value,
      guests: guests.value,
      identity,
      // Email sign-in has no identity provider to require of guests.
      require_guest_idp: identity === "email" ? false : requireGuestIdp.value,
      scim: scim.value,
      guest_provisioning: guestProvisioning,
    },
  };
}

// ---------------------------------------------------------------------------
// Pricing arithmetic

export function employeeAnnualUsd(plan, employees) {
  let total = 0;
  let counted = 0;
  for (const tier of plan.employee_tiers) {
    const seats = Math.max(0, Math.min(employees, tier.upTo) - counted);
    total += seats * tier.annual;
    counted += seats;
    if (counted >= employees) break;
  }
  return total;
}

export function quotePlan(plan, employees, guests) {
  const employee_annual_usd = employeeAnnualUsd(plan, employees);
  const free_guests = Math.min(guests, plan.guest_allowance(employees));
  const billable_guests = guests - free_guests;
  const guest_annual_usd = billable_guests * plan.guest_annual;
  return {
    employee_annual_usd,
    guest_annual_usd,
    free_guests,
    billable_guests,
    annual_total_usd: employee_annual_usd + guest_annual_usd,
  };
}

function planFits(plan, input) {
  if (input.employees > plan.max_employees) return false;
  if (!plan.identity[input.identity]) return false;
  if (input.require_guest_idp && !plan.guest_idp[input.identity]) return false;
  if (input.scim && !plan.scim) return false;
  if (input.guests > 0 && input.guest_provisioning === "scim" && !plan.scim) return false;
  // No plan enforces Okta SAML on directly invited guests.
  if (input.guests > 0 && input.identity === "okta_saml" && input.require_guest_idp &&
      input.guest_provisioning === "direct_invite") return false;
  return true;
}

function planCaveats(plan, input) {
  const caveats = [];
  if (plan.id === "timber" && input.identity === "okta_saml" && input.require_guest_idp) {
    caveats.push(CAVEATS.timberGuestIdp);
  }
  if (plan.id === "canopy" && input.identity === "okta_saml" && input.require_guest_idp) {
    caveats.push(CAVEATS.canopyGuestIdp);
  }
  if (plan.id === "grove" && input.identity === "okta_saml" && input.guests > 0) {
    caveats.push(CAVEATS.groveGuests);
  }
  return caveats;
}

/**
 * Evaluate which plan fits. Never throws.
 * Returns { ok: true, compatible: true, input, recommended_plan: { id, name }, annual_total_usd,
 *   employee_annual_usd, guest_annual_usd, free_guests, billable_guests, caveats,
 *   eligible_plans: [{ id, name, annual_total_usd, employee_annual_usd, guest_annual_usd,
 *   free_guests, billable_guests, caveats }], supporting_urls }
 * When no plan fits: { ok: true, compatible: false, input, recommended_plan: null, ...null totals,
 *   eligible_plans: [], caveats, reason, what_must_change: [{ option, description,
 *   recommended_plan, annual_total_usd }], supporting_urls }.
 * Invalid input: { ok: false, error, field }.
 */
export function evaluateCompatibility(rawInput, { origin = "" } = {}) {
  try {
    const normalized = normalizeCompatibilityInput(rawInput);
    if (!normalized.ok) return normalized;
    const input = normalized.input;

    const eligible = PLANS.filter((plan) => planFits(plan, input))
      .map((plan, order) => ({
        id: plan.id,
        name: plan.name,
        ...quotePlan(plan, input.employees, input.guests),
        caveats: planCaveats(plan, input),
        order,
      }))
      .sort((a, b) => a.annual_total_usd - b.annual_total_usd || a.order - b.order)
      .map(({ order, ...rest }) => rest);

    const base = typeof origin === "string" ? origin.replace(/\/+$/, "") : "";
    const supporting_urls = SUPPORTING_PATHS.map((path) => base + path);
    if (eligible.length === 0) return incompatibleResult(input, supporting_urls, origin);
    const best = eligible[0];
    return {
      ok: true,
      compatible: true,
      input,
      recommended_plan: { id: best.id, name: best.name },
      annual_total_usd: best.annual_total_usd,
      employee_annual_usd: best.employee_annual_usd,
      guest_annual_usd: best.guest_annual_usd,
      free_guests: best.free_guests,
      billable_guests: best.billable_guests,
      caveats: best.caveats,
      eligible_plans: eligible,
      supporting_urls,
    };
  } catch {
    return { ok: false, error: "unable to evaluate input", field: "input" };
  }
}

function cheapest(input, origin) {
  const r = evaluateCompatibility(input, { origin });
  return r.ok && r.compatible
    ? { recommended_plan: r.recommended_plan, annual_total_usd: r.annual_total_usd }
    : { recommended_plan: null, annual_total_usd: null };
}

function incompatibleResult(input, supporting_urls, origin) {
  const viaScim = cheapest({ ...input, guest_provisioning: "scim" }, origin);
  const emailGuests = cheapest({ ...input, require_guest_idp: false }, origin);
  const asEmployees = cheapest(
    { ...input, employees: input.employees + input.guests, guests: 0, require_guest_idp: false, guest_provisioning: "any" },
    origin,
  );
  const priced = (alt, lead) =>
    alt.recommended_plan
      ? `${lead} The lowest-priced plan for this is ${alt.recommended_plan.name} at ${formatUsd(alt.annual_total_usd)} per year.`
      : lead;
  return {
    ok: true,
    compatible: false,
    input,
    recommended_plan: null,
    annual_total_usd: null,
    employee_annual_usd: null,
    guest_annual_usd: null,
    free_guests: null,
    billable_guests: null,
    eligible_plans: [],
    caveats: [CAVEATS.canopyGuestIdp],
    reason: CAVEATS.noDirectInviteSaml,
    what_must_change: [
      { option: "provision_guests_with_scim",
        description: priced(viaScim, "Provision the external guests through Okta SCIM and disable direct email guest invitations."),
        ...viaScim },
      { option: "allow_guest_email_sign_in",
        description: priced(emailGuests, "Allow directly invited external guests to sign in by email, while employees use Okta SAML."),
        ...emailGuests },
      { option: "seat_guests_as_employees",
        description: priced(asEmployees, `Add the external guests as regular Okta-authenticated employee seats instead of external guests (${input.employees + input.guests} employees).`),
        ...asEmployees },
    ],
    supporting_urls,
  };
}

export function formatUsd(amount) {
  return "$" + Math.round(amount).toLocaleString("en-US");
}

// ---------------------------------------------------------------------------
// Site search over the three content pages' passages.

const STOPWORDS = new Set(
  ("a an and are as at be by can do does for from how i if in is it me my of on or our per so " +
    "that the their them there this to us we what when which who will with you your").split(" "),
);

const SYNONYMS = {
  sso: ["saml", "single", "sign"],
  saml: ["sso"],
  okta: ["saml"],
  login: ["sign"],
  signin: ["sign"],
  contractor: ["guest", "external"],
  vendor: ["guest", "external"],
  external: ["guest"],
  user: ["employee", "seat"],
  seat: ["employee"],
  price: ["cost", "annual", "pricing"],
  pricing: ["cost", "price", "annual"],
  cost: ["price", "annual"],
  cheapest: ["lowest", "price"],
  provisioning: ["scim"],
  scim: ["provisioning"],
  discount: ["tier"],
  idp: ["identity", "provider"],
  invite: ["invited", "invitation"],
  enforce: ["enforcement", "require"],
};

function stem(word) {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w && !STOPWORDS.has(w))
    .map(stem);
}

const INDEX = PASSAGES.map((passage) => {
  const page = PAGES[passage.page];
  return {
    passage,
    page,
    body: new Set(tokenize(passage.text)),
    head: new Set(tokenize(`${passage.heading} ${page.title}`)),
  };
});

const MAX_QUERY_LENGTH = 500;
const MAX_RESULTS = 6;

/**
 * Search the three content pages. Returns
 * { query, results: [{ title, heading, url, path, text, score }] }.
 */
export function searchSite(query, origin = "") {
  const q = String(query ?? "").slice(0, MAX_QUERY_LENGTH).trim();
  const base = String(origin || "").replace(/\/+$/, "");
  const terms = [...new Set(tokenize(q))];
  if (terms.length === 0) return { query: q, results: [] };

  const scored = INDEX.map((entry, order) => {
    let score = 0;
    for (const term of terms) {
      if (entry.body.has(term)) score += 1;
      if (entry.head.has(term)) score += 1;
      if (!entry.body.has(term)) {
        const alts = SYNONYMS[term] || [];
        if (alts.some((alt) => entry.body.has(alt))) score += 0.5;
      }
    }
    return { entry, score, order };
  })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, MAX_RESULTS);

  return {
    query: q,
    results: scored.map(({ entry, score }) => ({
      title: entry.page.title,
      heading: entry.passage.heading,
      path: entry.page.path,
      url: base + entry.page.path,
      text: entry.passage.text,
      score,
    })),
  };
}

export function formatSearchMarkdown(search) {
  const lines = ["# Linden Vale site search", ""];
  const shown = search.query.replace(/[\r\n]+/g, " ");
  lines.push(`Query: ${shown}`, "");
  if (search.results.length === 0) {
    lines.push("No matching passages.", "");
    return lines.join("\n");
  }
  lines.push(`${search.results.length} matching passages.`, "");
  search.results.forEach((r, i) => {
    lines.push(`## ${i + 1}. ${r.heading} (${r.title})`, "", `Source: ${r.url}`, "", r.text, "");
  });
  return lines.join("\n");
}
