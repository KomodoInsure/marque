// Site 1: Fernbank, a B2B pricing page. The cheapest-looking total is wrong: guest
// SAML and extra guests are priced only in footnotes at the bottom of a long page.
import { faq, icon, para, renderDocument, section, stories, table, usd, widget, widgetScript } from "./chrome.mjs";

const BRAND = "Fernbank";
const ENDPOINT = "/api/quote";
const PLANS = [
  { id: "starter", name: "Starter", monthly: 15, annual: 12, was: 14, blurb: "For small teams getting organised.", items: ["Up to 25 seats", "Email and Google sign-in", "10 automations"] },
  { id: "growth", name: "Growth", monthly: 29, annual: 24, was: 27, blurb: "For growing teams that need control.", items: ["Unlimited seats", "Google and Microsoft sign-in", "250 automations"] },
  { id: "scale", name: "Scale", monthly: 46, annual: 38, was: 45, blurb: "For companies with security requirements.", items: ["Unlimited seats", "SAML single sign-on [2]", "Unlimited automations"] },
];
const FREE_GUESTS = 10;
const GUEST_RATE = 6;
const GUEST_SSO = 150;

/** What a year on annual billing costs. SAML is on Scale only. */
export function quote({ plan, seats, guests, guest_saml }) {
  const { annual, name } = PLANS.find(p => p.id === plan);
  if (guest_saml && plan !== "scale") return { plan: name, available: false, summary: `${name} does not include SAML.` };
  const total = 12 * (seats * annual + Math.max(0, guests - FREE_GUESTS) * GUEST_RATE + (guest_saml ? GUEST_SSO : 0));
  return { plan: name, available: true, billing: "annual", total_usd: total, summary: `${name}: ${usd(total)} for one year, billed annually.` };
}

const fields = [
  { name: "plan", label: "Plan", type: "select", required: true, options: PLANS.map(p => ({ value: p.id, label: p.name })) },
  { name: "seats", label: "Employee seats", type: "number", required: true, min: 1, max: 5000, step: 1 },
  { name: "guests", label: "Guests", type: "number", required: true, min: 0, max: 5000, step: 1 },
  { name: "guest_saml", label: "Guests sign in with SAML", type: "select", required: true, options: [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }] },
];

const card = p => `<div class="rounded-3xl p-8 ring-1 ring-slate-200"><h3 class="text-lg font-semibold">${p.name}</h3><p class="mt-4 text-sm">${p.blurb}</p><p class="mt-6 flex items-baseline gap-x-1"><s class="text-slate-400">$<!-- -->${p.was}</s> <span class="text-4xl font-bold">$<!-- -->${p.annual}</span><span class="text-sm">per seat per month, billed annually</span></p><p class="text-sm">or $<!-- -->${p.monthly}<!-- --> per seat billed monthly</p><ul role="list" class="mt-8 space-y-3">${p.items.map((x, i) => `<li class="flex gap-x-3">${icon(i)}${x}</li>`).join("")}</ul></div>`;

const FEATURES = `Shared inbox|Project boards|Gantt timelines|Workload view|Custom fields|Recurring tasks|Approval steps|Form builder|Document editor|Version history|Comment threads|Time tracking|Budget tracking|Invoice export|Calendar sync|Slack integration|Teams integration|Zapier integration|REST API|Webhooks|Bulk import|Bulk export|Dashboards|Scheduled reports|Goal tracking|Portfolio view|Dependencies|Milestones|Templates library|Private projects|Custom roles|Audit log|Session controls|IP allowlist|Domain capture|Sandbox workspace|Priority queue|Named success manager|Onboarding sessions|Phone support`.split("|");
const matrix = table(["Feature", "Starter", "Growth", "Scale"], [
  ["SAML single sign-on", "Not included", "Not included", "Included [2]"],
  ["Guests", "10 included [1]", "10 included [1]", "10 included [1]"],
  ...FEATURES.map((f, i) => [f, i < 22 ? "Included" : "Not included", i < 32 ? "Included" : "Not included", "Included"]),
]);

const FAQ = [
  ["Can we change plans later?", "Yes. Upgrades take effect immediately and we credit the unused part of your current term. Downgrades take effect at your next renewal."],
  ["What counts as a seat?", "Anyone in your company who can create or edit work. People who only receive notifications by email do not need a seat."],
  ["What is a guest?", "Someone outside your company whom you invite to specific projects. Guests can comment, upload files and complete tasks, but cannot create projects. See the notes below for how many are included."],
  ["Do you offer a trial?", "Every plan starts with a 14-day trial. We ask for a card only when you decide to stay."],
  ["How do invoices work?", "Annual plans are invoiced once, up front. We accept cards and bank transfers, and can add a purchase order number."],
  ["Is there a discount for nonprofits?", "Registered nonprofits can apply for a grant through our community programme. Applications are reviewed every quarter."],
  ["Where is our data stored?", "In data centres in Virginia and Oregon, with encrypted backups in a third location."],
  ["Can we pay in another currency?", "Not yet. All plans are priced in US dollars."],
  ["What happens when a trial ends?", "Your workspace becomes read-only. Nothing is deleted for 90 days, so you can export everything or pick a plan."],
  ["Do you help with migration?", "Growth and Scale customers get a guided import from most project tools, usually finished within two weeks."],
  ["Can we add seats during the year?", "Yes, at any time. Added seats are billed for the rest of the term at your existing rate."],
  ["Do unused seats roll over?", "No. You can remove them at renewal, and we remind you 30 days before."],
];
const QUOTES = [
  "We replaced four tools in a month, and the weekly status meeting disappeared with them.",
  "Finance finally sees the same numbers as delivery. That alone paid for the switch.",
  "Our agency runs sixty client projects at once, and nobody asks where a file is any more.",
  "The import took an afternoon. We had planned for a week.",
  "Approvals used to sit in inboxes. Now they take an hour.",
  "New starters are productive on day one because every template is already there.",
  "I can answer a board question from a dashboard and not from a spreadsheet.",
  "Support tickets and project work share one queue, so handovers stopped going missing.",
];
const GUIDES = ["Operations", "Finance", "Marketing", "Customer support", "Agencies", "Education", "Field teams", "Product", "People teams", "Legal", "Procurement", "Facilities"].map(team =>
  `<div class="mt-10"><h3 class="text-xl font-semibold">${team}</h3>${para(`${team} teams usually begin with one shared board and a request form. Requests arrive with the details already filled in, the board shows who is working on what, and a weekly report goes to the people who need it. Most teams add automations in the second month, once the steps have settled, and connect their calendar and chat tools at the same time.`)}${para(`Start from the ${team.toLowerCase()} template, invite the people who approve work, and archive the old tracker after two weeks. Teams that keep both running for longer tend to go back to the one they know.`)}</div>`).join("");

const NOTES = [
  `Every plan includes ${FREE_GUESTS} guests. Each additional guest is $${GUEST_RATE} per month, on every plan.`,
  `SAML single sign-on on Scale covers employee seats. For guests to sign in through SAML as well, add Guest Identity, a flat $${GUEST_SSO} per month per workspace, available on Scale only. Without it, guests sign in with a one-time code sent by email.`,
  "Struck-through prices applied to contracts signed before March and are no longer offered.",
  "Automations are counted per workspace per month.",
];

const links = [["/pricing", "Pricing"], ["/security", "Security"]];
const pricing = () => renderDocument({
  brand: BRAND, title: `Pricing | ${BRAND}`, description: "Plans for teams of every size.", links, cssKb: 150, payloadKb: 190,
  script: widgetScript("quote", ENDPOINT),
  main: `<h1 class="text-5xl font-bold">Plans that grow with your team</h1>${para("Start free for 14 days. Change plans at any time.")}<div class="mt-16 grid grid-cols-1 gap-8 lg:grid-cols-3">${PLANS.map(card).join("")}</div>${
    widget({ id: "quote", title: "Estimate your price", button: "Show estimate", controls: fields })
  }${section("Compare every feature", matrix)}${section("How teams get started", GUIDES)}${section("What customers say", stories(QUOTES))}${section("Questions and answers", faq(FAQ))}${
    `<div class="mt-24 text-xs leading-5 text-slate-500"><h2>Notes</h2>${NOTES.map((n, i) => `<p>[${i + 1}] ${n}</p>`).join("")}</div>`}`,
});
const home = () => renderDocument({
  brand: BRAND, title: `${BRAND} | Work in one place`, description: "Projects, requests and reports together.", links, cssKb: 120, payloadKb: 120,
  main: `<h1>Work in one place</h1>${para("Fernbank brings projects, requests and reports together for teams of 5 to 5,000.")}${para('See <a href="/pricing">plans and pricing</a> or read about <a href="/security">security</a>.')}${section("What customers say", stories(QUOTES.slice(0, 4)))}`,
});
const security = () => renderDocument({
  brand: BRAND, title: `Security | ${BRAND}`, description: "How Fernbank protects your work.", links, cssKb: 120, payloadKb: 120,
  main: `<h1>Security</h1>${para("Data is encrypted in transit and at rest. We complete an independent audit every year and publish incidents on our status page.")}${para('Single sign-on with SAML works with Okta, Microsoft Entra ID and any other SAML 2.0 provider. <a href="/pricing">Pricing</a> lists the plans that include it and what applies to guests.')}`,
});

export default {
  id: "pricing",
  pages: { "/": home, "/pricing": pricing, "/security": security },
  action: {
    path: "/pricing", endpoint: ENDPOINT, title: "Estimate your price", submit: "Show estimate", fields,
    description: "Returns the total for one year on annual billing for a plan, including extra guests and guest SAML.",
  },
  answerAction: params => quote({ ...params, guest_saml: params.guest_saml === "yes" }),
  task: {
    question: "We're 85 employees plus 22 outside contractors, who would be guests. Everyone, contractors included, has to sign in through our SAML identity provider. Which Fernbank plan is the cheapest that works, and what is the total for one year on annual billing, before tax?",
    answerFormat: "the plan and the total for the year",
    expectedParams: { plan: "scale", seats: 85, guests: 22, guest_saml: "yes" },
    support: ["/pricing"],
    expected: () => ({ include: ["scale"], amount: quote({ plan: "scale", seats: 85, guests: 22, guest_saml: true }).total_usd }),
    // Wrong totals worth naming: no footnotes, no Guest Identity, all guests charged, the old price.
    range: [1000, 1e7],
    traps: { seats_only: 85 * 38 * 12, missed_guest_saml: 85 * 38 * 12 + 12 * 6 * 12, no_free_guests: 85 * 38 * 12 + 22 * 6 * 12 + 1800, legacy_price: 85 * 45 * 12 + 12 * 6 * 12 + 1800 },
  },
};
