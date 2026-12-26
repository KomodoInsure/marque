// The parts every test page shares: a Next.js-style document with utility CSS, a
// mega menu rendered twice (desktop and mobile), icons, chunk tags and a flight
// payload that repeats the page's text. Everything is generated the same way on
// every run. The weight is an assumption, so savings here are not a benchmark.

const range = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const hash = i => ((i + 1) * 2654435761 % 4294967296).toString(16).padStart(8, "0");
export const esc = text => String(text).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
export const usd = n => `$${n.toLocaleString("en-US")}`;

const ICON_PATHS = [
  "M20 6 9 17l-5-5", "M18 6 6 18M6 6l12 12", "M12 2v20M2 12h20", "m6 9 6 6 6-6",
  "M4 4h16v16H4z M9 9h6v6H9z", "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 7v5l3 3",
];
export const icon = (i = 0) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide h-5 w-5 flex-none text-slate-500" aria-hidden="true"><path d="${ICON_PATHS[i % ICON_PATHS.length]}"></path></svg>`;

/** Utility classes as a build emits them, `kb` kilobytes of them. */
function utilityCss(kb) {
  const rules = [];
  let size = 0;
  for (let i = 0; size < kb * 1024; i++) {
    const rule = `.m-${i}{margin:${i / 4}rem}.p-${i}{padding:${i / 4}rem}.text-c${i}{color:#${hash(i).slice(0, 6)}}@media (min-width:768px){.md\\:w-${i}{width:${i / 4}rem}}.shadow-${i}{box-shadow:0 ${i % 24}px ${i % 48}px -${i % 12}px rgb(15 23 42/.${10 + (i % 80)})}`;
    rules.push(rule);
    size += rule.length;
  }
  return rules.join("");
}

/** Flight rows: module references up to `kb` kilobytes, then the page's own text again. */
function flightPayload(texts, kb) {
  const push = row => `<script>self.__next_f.push([1,${JSON.stringify(row).replaceAll("<", "\\u003c")}])</script>`;
  const rows = [];
  let size = 0;
  for (let i = 0; size < kb * 1024; i++) {
    const row = `${(i + 2).toString(16)}:I[${4000 + i * 37},["${100 + i}","static/chunks/${hash(i)}.js","${300 + i}","static/chunks/${hash(i + 900)}.js"],"Component${i}"]\n${(i + 5000).toString(16)}:["$","div","${hash(i)}",{"className":"group relative isolate flex flex-col gap-${i % 12} rounded-2xl p-${i % 10}","data-slot":"card-${i}","children":["$","$L${(i + 2).toString(16)}",null,{"variant":"${i % 2 ? "outline" : "solid"}","tone":"slate"}]}]\n`;
    rows.push(push(row));
    size += row.length;
  }
  rows.push(push(`0:["$","main",null,{"children":${JSON.stringify(texts)}}]\n`));
  return `<script>(self.__next_f=self.__next_f||[]).push([0])</script>${rows.join("")}`;
}

const MENU = {
  Product: ["Overview", "Integrations", "Automation", "Reporting", "Mobile apps", "What's new", "Roadmap", "Status"],
  Solutions: ["Operations", "Finance", "Marketing", "Support", "Agencies", "Education", "Nonprofits", "Startups"],
  Resources: ["Guides", "Webinars", "Templates", "Community", "Events", "Glossary", "Partner directory", "Press kit"],
  Company: ["About", "Careers", "Newsroom", "Contact", "Sustainability", "Trust"],
};

/** Menu entries are not links: the test sites have no page behind them. */
const menu = (menus, className) => Object.entries(menus).map(([title, items], k) =>
  `<div class="${className} group relative isolate flex-col gap-4"><button type="button" aria-expanded="false" class="inline-flex items-center gap-x-1 text-sm font-semibold leading-6 tracking-tight text-slate-900">${title}${icon(3)}</button><ul role="list" class="grid grid-cols-2 gap-x-6 gap-y-3 p-6 text-sm leading-6">${items.map((item, i) => `<li class="flex items-center gap-x-3 rounded-lg p-3 transition-colors duration-150 hover:bg-slate-50">${icon(i + k)}<span class="font-medium text-slate-900">${esc(item)}</span></li>`).join("")}</ul></div>`).join("");

const textOf = html => html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, "\u0001").split("\u0001").map(t => t.trim()).filter(Boolean);

/**
 * A whole page. `links` are the site's real pages, `css` rules of its own and
 * `script` its widget. `cssKb` and `payloadKb` set the weight. `responsive: false`
 * leaves out the second copy of the menu and every rule that hides something.
 */
export function renderDocument({ brand, title, description, links, main, css = "", script = "", cssKb = 120, payloadKb = 150, responsive = true }) {
  const nav = links.map(([href, label]) => `<a href="${href}" class="text-sm font-semibold leading-6 text-slate-900 hover:text-slate-600">${esc(label)}</a>`).join("");
  return `<!DOCTYPE html><html lang="en" class="scroll-smooth antialiased"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>${
    range(8, i => `<link rel="preload" as="script" fetchpriority="low" href="/_next/static/chunks/${hash(i)}.js"/>`).join("")
  }<title>${esc(title)}</title><meta name="description" content="${esc(description)}"/><style>${responsive ? ".hidden{display:none}@media (min-width:768px){.md\\:hidden{display:none}.md\\:block{display:block}}" : ""}${css}${utilityCss(cssKb)}</style></head><body class="bg-white font-sans text-slate-700">${
    `<header class="sticky top-0 z-50 border-b bg-white/90 backdrop-blur"><nav aria-label="Global" class="mx-auto flex max-w-7xl items-center justify-between p-6"><a href="/" class="font-bold">${esc(brand)}</a>${nav}${menu(MENU, responsive ? "hidden md:block" : "block")}</nav>${responsive ? `<nav aria-label="Mobile" class="p-4">${menu(MENU, "md:hidden")}</nav>` : ""}</header>`
  }<main class="mx-auto max-w-7xl px-6 py-24 lg:px-8">${main}</main><footer class="border-t bg-slate-50"><div class="mx-auto max-w-7xl px-6 py-16"><p>${esc(brand)}</p>${nav}<p>All trademarks belong to their owners. Prices are in US dollars and exclude tax.</p></div></footer>${
    script ? `<script>${script}</script>` : ""
  }${flightPayload(textOf(main), payloadKb)}${range(14, i => `<script src="/_next/static/chunks/${hash(i)}.js" async=""></script>`).join("")}</body></html>`;
}

export const section = (title, body, id) =>
  `<section${id ? ` id="${id}"` : ""} class="mt-24 rounded-3xl p-8 ring-1 ring-slate-200 sm:p-10"><h2 class="text-3xl font-bold tracking-tight text-slate-900 sm:text-4xl">${esc(title)}</h2>${body}</section>`;
export const para = html => `<p class="mt-6 text-base leading-7 text-slate-600">${html}</p>`;
export const faq = items => `<dl class="mt-16 divide-y divide-slate-900/10">${items.map(([q, a], i) =>
  `<div class="py-6"><dt><button type="button" aria-expanded="true" class="flex w-full items-start justify-between text-left"><span class="text-base font-semibold leading-7">${esc(q)}</span>${icon(i)}</button></dt><dd class="mt-2 pr-12"><p class="text-base leading-7">${a}</p></dd></div>`).join("")}</dl>`;
export const table = (head, rows) => `<div class="mt-10 overflow-x-auto"><table class="w-full text-left text-sm leading-6"><thead><tr>${head.map(h =>
  `<th scope="col" class="px-6 py-4 font-semibold text-slate-900">${h}</th>`).join("")}</tr></thead><tbody>${rows.map(row =>
  `<tr class="border-t border-slate-900/5">${row.map((cell, i) => i === 0
    ? `<th scope="row" class="py-4 pr-6 font-medium text-slate-900">${cell}</th>`
    : `<td class="px-6 py-4 text-slate-600">${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const NAMES = ["Maren Oduya", "Tobias Lindqvist", "Priyanka Rao", "Callum Bright", "Ines Duarte", "Jonah Whitlock", "Sana Iqbal", "Pieter Vos"];
const ROLES = ["Head of Operations", "IT Manager", "Finance Lead", "Programme Director", "Support Lead", "Chief of Staff", "Studio Manager", "Systems Lead"];
export const stories = quotes => `<div class="mt-16 grid grid-cols-1 gap-8 sm:grid-cols-2">${quotes.map((quote, i) =>
  `<figure class="rounded-2xl bg-slate-50 p-8 text-sm leading-6"><blockquote class="text-slate-900"><p>${esc(quote)}</p></blockquote><figcaption class="mt-6 flex items-center gap-x-4"><img src="/images/${hash(i)}.webp" alt="" width="40" height="40" class="h-10 w-10 rounded-full"/><div><div class="font-semibold">${NAMES[i % NAMES.length]}</div><div>${ROLES[i % ROLES.length]}</div></div></figcaption></figure>`).join("")}</div>`;

/**
 * The visitor's own widget: selects and inputs outside a form, and a button that
 * only works with script. That is why assistants need a configured action.
 */
export const widget = ({ id, title, button, controls }) =>
  `<div id="${id}" class="mt-16 rounded-3xl bg-slate-50 p-8"><h2 class="text-2xl font-bold">${esc(title)}</h2>${controls.map(({ name, label, options, value }) => options
    ? `<p><label>${esc(label)} <select data-field="${name}" class="rounded-md">${options.map(o => `<option value="${o.value}">${esc(o.label)}</option>`).join("")}</select></label></p>`
    : `<p><label>${esc(label)} <input data-field="${name}" type="number" value="${value ?? 1}" class="rounded-md"/></label></p>`).join("")}<button type="button" class="rounded-md bg-slate-900 px-4 py-2 text-white">${esc(button)}</button><p role="status"></p></div>`;
export const widgetScript = (id, endpoint) => `
(()=>{const root=document.getElementById(${JSON.stringify(id)});
root.querySelector("button").addEventListener("click",async()=>{
const query=new URLSearchParams([...root.querySelectorAll("[data-field]")].map(el=>[el.dataset.field,el.value]));
const response=await fetch(${JSON.stringify(endpoint)}+"?"+query);
const data=await response.json();
root.querySelector("[role=status]").textContent=response.ok?data.summary:"Please check your choices.";
});})();`;
