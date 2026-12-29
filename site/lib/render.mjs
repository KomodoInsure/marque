// Turns a page template into the HTML the site serves. Pure, so the server, the build
// and the tests all use it. Templates hold {{name}} slots and nothing cleverer.
import { htmlToMarkdown, optimizeHtml, prepareActions, previewActions } from "../../core/index.mjs";
import { DEFAULTS, HOSTS, buildPlan } from "./setup-plan.mjs";
import { byteLength } from "./removed.mjs";
import { planTitle, renderPlan, renderSwitches } from "./setup-view.mjs";

/** Every page, by its public path. `enrolled` pages go through core.optimize(). */
export const PAGES = Object.freeze({
  "/": Object.freeze({ template: "index.html", styles: ["site.css"], enrolled: true }),
  "/playground": Object.freeze({ template: "playground.html", styles: ["site.css", "app.css"], enrolled: false }),
  "/setup": Object.freeze({ template: "setup.html", styles: ["site.css", "app.css"], enrolled: true }),
  "/pricing-demo": Object.freeze({ template: "pricing-demo.html", styles: ["demo.css"], enrolled: true }),
});
export const ENROLLED_PATHS = Object.freeze(Object.keys(PAGES).filter(path => PAGES[path].enrolled));

export const escapeHtml = text => String(text).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const number = value => value.toLocaleString("en-US");

const LINKS = [["/playground", "Playground"], ["/setup", "Setup"], ["/pricing-demo", "Demo"], ["https://github.com/KomodoInsure/marque", "GitHub"]];

const nav = path => `<a class="skip" href="#main">Skip to the page</a>
<nav class="nav wrap" aria-label="Main"><a class="brand" href="/"${path === "/" ? ' aria-current="page"' : ""}><span class="mark" aria-hidden="true"></span>Marque</a>
<ul>${LINKS.map(([href, name]) => `<li><a href="${href}"${href === path ? ' aria-current="page"' : ""}>${name}</a></li>`).join("")}</ul></nav>`;

const LETTERS = `<div class="letters" aria-hidden="true">${[..."Marque"].map((letter, i) => `<span style="--h:${[100, 72, 86, 72, 86, 72][i]}%" data-text="${letter}"></span>`).join("")}</div>
`;
const footer = (closing = "") => `<footer class="foot on-field">
<div class="foot-links">
<div><h2>This site</h2><ul><li><a href="/playground">Playground</a></li><li><a href="/setup">Setup</a></li><li><a href="/pricing-demo">Kestrel demo page</a></li></ul></div>
<div><h2>Guides</h2><ul><li><a href="https://github.com/KomodoInsure/marque/blob/main/README.md">Read me</a></li><li><a href="https://github.com/KomodoInsure/marque/blob/main/core/README.md">Core</a></li><li><a href="https://github.com/KomodoInsure/marque/blob/main/integration/ADAPTER_ROUTES.md">Routing by host</a></li></ul></div>
<div><h2>Tools</h2><ul><li><a href="https://github.com/KomodoInsure/marque/blob/main/cli/README.md">marque check</a></li><li><a href="https://github.com/KomodoInsure/marque/blob/main/cli/MEASURE.md">marque measure</a></li><li><a href="https://github.com/KomodoInsure/marque/blob/main/analytics/README.md">Analytics</a></li></ul></div>
<div><h2>License</h2><ul><li><a href="https://github.com/KomodoInsure/marque/blob/main/LICENSE">AGPL-3.0-only</a></li><li><a href="https://github.com/KomodoInsure/marque/blob/main/assets/hosts/README.md">Host icon credits</a></li><li><a href="/assets/fonts/OFL.txt">Hanken Grotesk, OFL</a></li></ul></div>
</div>
<p class="foot-end">Host logos belong to their owners and don't imply endorsement. The Cloudflare icon is a generic cloud from Tabler Icons. Kestrel is a fictional SaaS product used only as a sample site in Marque’s demos and playground.</p>
${closing}</footer>`;

const hostList = () => HOSTS.map(host => `<li><a href="/setup?host=${host.id}" data-host="${host.id}">${host.icon ? `<img src="/assets/hosts/${host.icon}.svg" alt="" width="44" height="44">` : '<i class="mark" aria-hidden="true"></i>'}<b>${escapeHtml(host.name)}</b> <span>${escapeHtml(host.how)}</span></a></li>`).join("\n");

/** Fill the slots. An unknown one is a mistake in the template, so it throws. */
function fill(template, values) {
  return template.replace(/\{\{([\w.]+)\}\}/g, (slot, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`site: the template has an unknown slot ${slot}`);
    return values[name];
  });
}

/** What the three clients get for one page, as core makes it. */
export function measurePage(html, { path, origin, actions }) {
  const url = `${origin}${path}`;
  const list = prepareActions(actions);
  const own = list.paths.includes(path) ? list : undefined;
  const plain = optimizeHtml(html, { url, path });
  const compact = own ? optimizeHtml(html, { url, path, actions: own }) : plain;
  const markdown = htmlToMarkdown(plain, { url, originalHtml: html, path, ...(own ? { actions: own } : {}) });
  return { compact, markdown, bytes: { original: byteLength(html), compact: byteLength(compact), markdown: markdown === null ? null : byteLength(markdown) } };
}

const sizeSlots = (prefix, bytes) => ({
  [`${prefix}.original`]: number(bytes.original),
  [`${prefix}.compact`]: number(bytes.compact),
  [`${prefix}.markdown`]: bytes.markdown === null ? "no Markdown" : number(bytes.markdown),
  [`${prefix}.compactSide`]: Math.sqrt(bytes.compact / bytes.original).toFixed(3),
  [`${prefix}.markdownSide`]: bytes.markdown === null ? null : Math.sqrt(bytes.markdown / bytes.original).toFixed(3),
  [`${prefix}.savings`]: Math.round(100 * (1 - bytes.compact / bytes.original)),
  [`${prefix}.markdownSavings`]: bytes.markdown === null ? null : Math.round(100 * (1 - bytes.markdown / bytes.original)),
});

/**
 * @param {string} path a key of PAGES
 * @param {{ templates: Record<string, string>, styles: Record<string, string>, origin: string, actions: object[] }} site
 * @returns {string}
 */
export function renderPage(path, site) {
  const { template, styles } = PAGES[path];
  const css = styles.map(name => site.styles[name]).join("\n").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\n\s*/g, "\n").trim();
  const values = {
    styles: `<style>${css}</style>`,
    nav: nav(path),
    footer: footer(path === "/" ? LETTERS : ""),
    canonical: `${site.origin}${path}`,
  };
  const source = site.templates[template];
  if (path === "/setup") {
    const plan = buildPlan(DEFAULTS);
    return fill(source, { ...values, planTitle: escapeHtml(planTitle(plan)), plan: renderPlan(plan), switches: renderSwitches() });
  }
  if (path !== "/") return fill(source, values);

  const demo = measurePage(renderPage("/pricing-demo", site), { path: "/pricing-demo", origin: site.origin, actions: site.actions });
  const preview = previewActions(prepareActions(site.actions), "/pricing-demo", { url: `${site.origin}/pricing-demo` });
  const known = {
    ...values,
    ...sizeSlots("demo", demo.bytes),
    "demo.text": escapeHtml(demo.markdown.trimEnd()),
    "action.config": escapeHtml(JSON.stringify(site.actions.filter(action => action.path === "/pricing-demo"), null, 2)),
    "action.markdown": escapeHtml(preview.markdown.trim()),
    hosts: hostList(),
  };
  // The page states its own size, which its own digits are part of. Render until it agrees.
  let bytes = { original: 60000, compact: 20000, markdown: 10000 };
  for (let round = 0; round < 12; round++) {
    const html = fill(source, { ...known, ...sizeSlots("self", bytes) });
    const next = measurePage(html, { path, origin: site.origin, actions: site.actions }).bytes;
    if (next.original === bytes.original && next.compact === bytes.compact && next.markdown === bytes.markdown) return html;
    bytes = next;
  }
  throw new Error("site: the home page never agreed with its own size");
}
