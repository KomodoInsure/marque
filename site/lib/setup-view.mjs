// HTML for a setup plan. The server uses it for the plan in the first response, and
// the page's own script for every plan after that, so the two can't drift apart.
import { HOSTS } from "./setup-plan.mjs";

const escapeHtml = text => String(text).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const block = ({ title, note, code }) => `<section class="snippet"><div class="snippet-head"><h3>${escapeHtml(title)}</h3></div>${note ? `<p>${escapeHtml(note)}</p>` : ""}<pre tabindex="0"><code>${escapeHtml(code.trimEnd())}</code></pre></section>`;

const FORMAT_TITLES = {
  markdown: "Markdown + compact HTML",
  accept: "Markdown for any client that asks",
  html: "compact HTML only",
};

/** @param {ReturnType<import("./setup-plan.mjs").buildPlan>} plan */
export const planTitle = plan => `${plan.host.name}, ${FORMAT_TITLES[plan.choices.format]}`;

/** @param {ReturnType<import("./setup-plan.mjs").buildPlan>} plan */
export function renderPlan(plan) {
  return [
    ...plan.files.map(({ name, note, code }) => block({ title: name, note, code })),
    `<p class="folder">${escapeHtml(plan.folder)}</p>`,
    ...plan.run.map(block),
    `<section class="limits-list"><h3>Limits of this setup</h3><ul>${plan.caveats.map(caveat => `<li>${escapeHtml(caveat)}</li>`).join("")}</ul></section>`,
    ...plan.verify.map(block),
    `<section class="limits-list"><h3>Roll back</h3><p>${escapeHtml(plan.rollback)}</p><p><a href="${escapeHtml(plan.guide.url)}">Full guide: ${escapeHtml(plan.guide.path)}</a></p></section>`,
  ].join("\n");
}

// One row per host, from the tables in integration/ADAPTER_ROUTES.md.
const SWITCHES = {
  cloudflare: ["MARQUE_MARKDOWN and MARQUE_SITE_ORIGIN", "MARQUE_MARKDOWN_BY_ACCEPT", "MARQUE_ACTIONS", "MARQUE_ANALYTICS_JSON"],
  nextjs: ["markdown: true", "markdownByAccept: true, in the rewrites too", "actions and siteOrigin", "analytics: { jsonLog: true }"],
  vercel: ["--markdown", "--markdown-by-accept", "--actions and --site-origin", "--analytics-json"],
  aws: ["Markdown=true and PublicSiteOrigin", "--markdown-by-accept in the build", "--actions in the build, SiteActions=true", "AnalyticsJson=true"],
  nginx: ["Not available", "Not available", "--actions and --site-origin, HTML only", "nginx-analytics.conf"],
  caddy: ["Not available", "Not available", "--actions and --site-origin, HTML only", "Caddyfile.analytics"],
  node: ["--markdown in the build, markdown: true", "markdownByAccept: true", "--actions and --site-origin", "analytics: { jsonLog: true }"],
  custom: ["markdown: true", "markdownByAccept: true", "actions and url", "createAnalyticsCollector()"],
};

export const renderSwitches = () => `<table><caption>The name of each switch, host by host</caption>
<thead><tr><th scope="col">Host</th><th scope="col">Markdown</th><th scope="col">Markdown for any client that asks</th><th scope="col">Configured actions</th><th scope="col">JSON lines</th></tr></thead>
<tbody>${HOSTS.map(host => `<tr><th scope="row">${escapeHtml(host.name)}</th>${SWITCHES[host.id].map(name => `<td>${escapeHtml(name)}</td>`).join("")}</tr>`).join("\n")}</tbody></table>`;
