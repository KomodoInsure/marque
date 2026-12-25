// Site 3: Haldane, a hosting company. The answer needs rules from three documentation
// pages, or one call to the plan finder. The obvious cheap plan fails on one line.
import { faq, para, renderDocument, section, table, usd, widget, widgetScript } from "./chrome.mjs";

const BRAND = "Haldane";
const ENDPOINT = "/api/compatibility";
const PRICES = { core: 400, plus: 1500, regulated: 3200, sovereign: 5900 };
const NAMES = { core: "Core", plus: "Plus", regulated: "Regulated", sovereign: "Sovereign" };
const FRAMEWORKS = [["soc2", "SOC 2"], ["iso27001", "ISO 27001"], ["hipaa", "HIPAA with a signed BAA"]];
const REGIONS = [["us-virginia", "Virginia"], ["us-oregon", "Oregon"], ["eu-dublin", "Dublin"], ["eu-frankfurt", "Frankfurt"]];
const UPTIMES = ["99.9", "99.95", "99.99"];
const RETENTION = { core: 1, plus: 3, regulated: 13, sovereign: 84 };

/** The options a plan needs to meet the requirements and its monthly price, or null when it cannot. */
export function configure(plan, { framework, region, uptime, retention_months }) {
  const options = [];
  const add = (name, price) => options.push({ name, monthly_usd: price });
  const eu = region.startsWith("eu-");
  if (plan === "core" && (eu || framework !== "soc2" || uptime !== "99.9")) return null;
  if (retention_months > RETENTION[plan]) return null;
  if (framework === "hipaa" && plan === "plus") {
    if (region === "eu-frankfurt") return null;
    add("Compliance Pack", 900);
  }
  if (region === "eu-frankfurt" && plan === "regulated") add("EU Residency", 400);
  if (uptime === "99.99" && plan !== "sovereign") return null;
  if (uptime === "99.95" && (plan === "plus" || (plan === "regulated" && eu))) add("Multi-Zone", plan === "plus" ? 500 : 600);
  return { plan: NAMES[plan], options, monthly_usd: PRICES[plan] + options.reduce((sum, o) => sum + o.monthly_usd, 0) };
}
export function findPlan(needs) {
  const fits = Object.keys(PRICES).map(plan => configure(plan, needs)).filter(Boolean).sort((a, b) => a.monthly_usd - b.monthly_usd);
  if (fits.length === 0) return { compatible: false, summary: "No plan meets these requirements." };
  const [best] = fits;
  return { compatible: true, ...best, summary: `${best.plan}${best.options.map(o => ` + ${o.name}`).join("")}: ${usd(best.monthly_usd)} per month.` };
}

const select = (name, label, options) => ({ name, label, type: "select", required: true, options: options.map(([value, text]) => ({ value, label: text })) });
const fields = [
  select("framework", "Compliance framework", FRAMEWORKS),
  select("region", "Data region", REGIONS),
  select("uptime", "Uptime commitment", UPTIMES.map(u => [u, `${u}%`])),
  { name: "retention_months", label: "Log retention in months", type: "number", required: true, min: 1, max: 84, step: 1 },
];

const CONTROLS = ["Access reviews", "Change management", "Vendor assessment", "Incident response", "Key rotation", "Backup testing", "Penetration testing", "Physical access", "Network segmentation", "Employee screening", "Secure development", "Vulnerability scanning", "Media disposal", "Capacity planning", "Business continuity", "Logging and monitoring"];
const filler = (topic, list) => list.map(name => `<h3>${name}</h3>${para(`${name} is reviewed every quarter by the ${topic} team and tested once a year by an outside assessor. Evidence is kept with the control, together with the owner, the date of the last review and any exceptions that were granted.`)}${para("When an exception is granted it has an end date and a compensating control. Customers on any plan can ask for the summary report, which lists each control with its result.")}`).join("");
const plans4 = ["Core", "Plus", "Regulated", "Sovereign"];
const links = [["/plans", "Plans"], ["/docs/compliance", "Compliance"], ["/docs/regions", "Regions"], ["/docs/sla", "SLA"]];
const page = options => renderDocument({ brand: BRAND, links, cssKb: 110, payloadKb: 120, ...options });

const plans = () => page({
  title: `Plans | ${BRAND}`, description: "Four hosting plans.", script: widgetScript("finder", ENDPOINT),
  main: `<h1>Plans</h1>${para("Four plans, from a single application to national infrastructure. Options are added per plan and billed monthly.")}${
    table(["Plan", "Base price", "Made for"], [["Core", "$400 per month", "Internal tools and prototypes"], ["Plus", "$1,500 per month", "Production applications"], ["Regulated", "$3,200 per month", "Health, finance and insurance"], ["Sovereign", "$5,900 per month", "Public sector and critical services"]])
  }${para('What each plan supports depends on your <a href="/docs/compliance">compliance framework</a>, <a href="/docs/regions">data region</a> and <a href="/docs/sla">uptime commitment</a>. Those pages list the options and what they cost.')}${
    widget({ id: "finder", title: "Plan finder", button: "Find a plan", controls: fields.map(f => ({ ...f, value: 1 })) })}${
    section("Questions and answers", faq([
      ["Can we switch plans?", "Yes, at the start of any month. Moving between regions needs a migration window."],
      ["Are options available on every plan?", "No. Each documentation page says which plans an option is sold for."],
      ["Do you charge for support?", "Business-hours support is part of every plan. Round-the-clock support starts at Regulated."],
    ]))}`,
});
const compliance = () => page({
  title: `Compliance | ${BRAND}`, description: "Frameworks by plan.",
  main: `<h1>Compliance frameworks</h1>${table(["Framework", ...plans4], [
    ["SOC 2", "Included", "Included", "Included", "Included"],
    ["ISO 27001", "Not available", "Included", "Included", "Included"],
    ["HIPAA with a signed BAA", "Not available", "With Compliance Pack [a]", "Included", "Included"],
    ["Log retention", "1 month", "3 months", "13 months", "84 months"],
  ])}${section("Our controls", filler("compliance", CONTROLS))}<h2>Notes</h2>${para("[a] Compliance Pack is $900 per month and is sold for Plus only. It cannot be used with workloads in Frankfurt, where a BAA needs Regulated or Sovereign.")}${para("Log retention is fixed by plan and cannot be extended.")}`,
});
const regions = () => page({
  title: `Regions | ${BRAND}`, description: "Where your data lives.",
  main: `<h1>Data regions</h1>${table(["Region", ...plans4], [
    ["Virginia", "Included", "Included", "Included", "Included"], ["Oregon", "Included", "Included", "Included", "Included"],
    ["Dublin", "Not available", "Included", "Included", "Included"], ["Frankfurt", "Not available", "Included", "With EU Residency [b]", "Included"],
  ])}${section("Operating our data centres", filler("infrastructure", CONTROLS.slice(4)))}<h2>Notes</h2>${para("[b] EU Residency is $400 per month. It keeps support access and backups of Regulated workloads inside Germany, and is required for every Regulated workload in Frankfurt.")}`,
});
const sla = () => page({
  title: `Service level agreement | ${BRAND}`, description: "Uptime commitments and credits.",
  main: `<h1>Service level agreement</h1>${table(["Uptime commitment", ...plans4], [
    ["99.9%", "Included", "Included", "Included", "Included"], ["99.95%", "Not available", "With Multi-Zone [c]", "Included in US regions [c]", "Included"],
    ["99.99%", "Not available", "Not available", "Not available", "Included"],
  ])}${section("How we measure uptime", filler("reliability", CONTROLS.slice(2, 14)))}<h2>Notes</h2>${para("[c] Multi-Zone is $500 per month on Plus. Regulated includes 99.95% in Virginia and Oregon. In Dublin and Frankfurt, Regulated needs Multi-Zone at $600 per month to reach 99.95%.")}`,
});
const home = () => page({
  title: `${BRAND} | Hosting for careful companies`, description: "Managed hosting.",
  main: `<h1>Hosting for careful companies</h1>${para('Managed infrastructure in four regions. Compare <a href="/plans">plans</a>, or read about <a href="/docs/compliance">compliance</a>, <a href="/docs/regions">regions</a> and our <a href="/docs/sla">SLA</a>.')}`,
});

const NEEDS = { framework: "hipaa", region: "eu-frankfurt", uptime: "99.95", retention_months: 12 };
export default {
  id: "compliance",
  pages: { "/": home, "/plans": plans, "/docs/compliance": compliance, "/docs/regions": regions, "/docs/sla": sla },
  action: {
    path: "/plans", endpoint: ENDPOINT, title: "Plan finder", submit: "Find a plan", fields,
    description: "Returns the cheapest plan that meets a framework, region, uptime and log retention, with the options it needs and the monthly total.",
  },
  answerAction: params => findPlan(params),
  task: {
    question: "We handle patient records and need HIPAA with a signed BAA, all data hosted in Frankfurt, a 99.95% uptime commitment and 12 months of log retention. Which Haldane plan is the cheapest that meets all of that, with which options, and what is the total per month?",
    answerFormat: "the plan, the options and the monthly total",
    expectedParams: NEEDS,
    support: ["/docs/compliance", "/docs/regions", "/docs/sla", "/plans", ENDPOINT],
    expected: () => ({ include: ["regulated"], amount: findPlan(NEEDS).monthly_usd }),
    range: [400, 1e6],
    traps: { plus_with_options: 2900, missed_multi_zone: 3600, missed_residency: 3800, base_price: 3200, sovereign: 5900 },
  },
};
