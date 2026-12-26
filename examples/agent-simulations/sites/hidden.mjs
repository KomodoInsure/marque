// Site 4: Pinnock, a pricing page that still contains retired plan cards, hidden with
// CSS. Marque runs no CSS, so they show up in its output. `marque check` warns about it.
// The "clean" version of the site has those cards removed, as the warning advises.
import { faq, icon, para, renderDocument, section, stories, usd, widget, widgetScript } from "./chrome.mjs";

const BRAND = "Pinnock";
const ENDPOINT = "/api/price";
const CURRENT = [["solo", "Solo", 9, "3 projects"], ["team", "Team", 32, "50 projects"], ["studio", "Studio", 54, "Unlimited projects"]];
const RETIRED = [["solo", "Solo", 7, "5 projects"], ["team", "Team", 26, "Unlimited projects"], ["studio", "Studio", 41, "Unlimited projects"]];

export function price({ plan, users }) {
  const [, name, rate, projects] = CURRENT.find(([id]) => id === plan);
  const total = rate * users * 12;
  return { plan: name, users, billing: "annual", per_user_per_month_usd: rate, projects, total_usd: total, summary: `${name} for ${users} users: ${usd(total)} per year.` };
}
const fields = [
  { name: "plan", label: "Plan", type: "select", required: true, options: CURRENT.map(([value, label]) => ({ value, label })) },
  { name: "users", label: "Users", type: "number", required: true, min: 1, max: 1000, step: 1 },
];
const cards = (plans, className) => `<div class="${className} mt-16 grid-cols-1 gap-8 lg:grid-cols-3">${plans.map(([, name, rate, projects]) =>
  `<div class="rounded-3xl p-8 ring-1"><h3 class="text-lg font-semibold">${name}</h3><p><span class="text-4xl font-bold">$<!-- -->${rate}</span> per user per month, billed annually</p><ul>${[projects, "Unlimited viewers", "Client review links"].map((x, i) => `<li>${icon(i)}${x}</li>`).join("")}</ul></div>`).join("")}</div>`;
const TOPICS = ["Briefs", "Reviews", "Versions", "Client portals", "Asset library", "Brand kits", "Scheduling", "Handover"].map(topic =>
  `<h3>${topic}</h3>${para(`${topic} live next to the work they belong to, so nobody has to ask which file is current. Every change is recorded with the person who made it, and clients see only what you choose to share with them.`)}${para("Set it up once as a template and each new project starts the same way. You can change a template later without touching projects that are already running.")}`).join("");
const links = [["/pricing", "Pricing"], ["/help/billing", "Billing help"]];

const pricing = ({ clean }) => renderDocument({
  brand: BRAND, title: `Pricing | ${BRAND}`, description: "Plans for studios.", links, cssKb: 140, payloadKb: 140,
  responsive: false,
  css: `${clean ? "" : ".plans-2024{display:none}"}.plans-current{display:grid}`, script: widgetScript("price", ENDPOINT),
  main: `<h1>Pricing for studios of every size</h1>${para("Every plan includes unlimited viewers and client review links.")}${clean ? "" : cards(RETIRED, "plans-2024")}${cards(CURRENT, "plans-current")}${
    widget({ id: "price", title: "Price calculator", button: "Calculate", controls: fields })}${section("What you get", TOPICS)}${section("From our customers", stories([
      "Clients approve work the same day now.", "We stopped losing feedback in email.", "One link per project. That was all we wanted.", "Our producers got their Fridays back.",
    ]))}${section("Questions and answers", faq([
      ["Can we add users during the year?", "Yes. Added users are billed for the rest of the term."],
      ["Do viewers cost anything?", "No. Only people who create or edit work need a paid user."],
      ["How do we cancel?", "In billing settings, at any time before your renewal date."],
    ]))}`,
});
const billing = () => renderDocument({
  brand: BRAND, title: `Billing help | ${BRAND}`, description: "Invoices and renewals.", links, cssKb: 120, payloadKb: 120, responsive: false,
  main: `<h1>Billing help</h1>${para("Annual plans are invoiced once a year, in advance. You can download invoices from billing settings.")}${para('Current plans and prices are on the <a href="/pricing">pricing page</a>.')}`,
});
const home = () => renderDocument({
  brand: BRAND, title: `${BRAND} | Creative work, approved faster`, description: "Review and approval for studios.", links, cssKb: 120, payloadKb: 120, responsive: false,
  main: `<h1>Creative work, approved faster</h1>${para('Pinnock keeps briefs, versions and approvals together. See <a href="/pricing">pricing</a>.')}`,
});

export default {
  id: "hidden",
  pages: { "/": home, "/pricing": pricing, "/help/billing": billing },
  action: {
    path: "/pricing", endpoint: ENDPOINT, title: "Price calculator", submit: "Calculate", fields,
    description: "Returns the current price of a plan for one year on annual billing.",
  },
  answerAction: params => price(params),
  task: {
    question: "We're a studio with 14 people who would all need to edit. What would Pinnock's Team plan cost us for one year on annual billing, and how many projects does it include?",
    answerFormat: "the total for the year and the number of projects",
    expectedParams: { plan: "team", users: 14 },
    support: ["/pricing", ENDPOINT],
    expected: () => ({ include: ["50"], amount: 14 * 32 * 12 }),
    range: [1000, 1e6],
    traps: { retired_price: 14 * 26 * 12 },
  },
};
