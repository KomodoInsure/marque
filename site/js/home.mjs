import { buildPlan } from "../lib/setup-plan.mjs";
import { $, count, el, markedSource, selectTab, tabKeys } from "./dom.mjs";
import { startMotion } from "./motion.mjs";

startMotion();

// The folder at the top: this page's own source, put through Marque's core right here.
const live = $("live");
const tabs = live.querySelector('[role="tablist"]');
const numbers = Object.fromEntries(["original", "compact", "markdown"].map(key => [key, Number(live.dataset[key].replaceAll(",", ""))]));
const NOTES = {
  browser: `This page as you got it. Marque never touches a page load in a browser.`,
  reader: `This page as an assistant gets it, with one action added. A browser gets ${count(numbers.original)} bytes.`,
  readerMarkdown: `This page as Markdown. A browser gets ${count(numbers.original)} bytes of HTML.`,
};
const SIZE = { browser: numbers.original, reader: numbers.compact, readerMarkdown: numbers.markdown };
let source = null; // { segments, markdown } once the page has been read

function show(client) {
  selectTab(tabs, tabs.querySelector(`[data-client="${client}"]`));
  $("sheet").setAttribute("aria-labelledby", `tab-${client}`);
  $("live-bytes").textContent = count(SIZE[client]);
  $("live-note").textContent = NOTES[client];
  $("live-square").style.setProperty("--side", Math.sqrt(SIZE[client] / numbers.original).toFixed(3));
  if (!source) return;
  const view = $("live-source");
  if (client === "readerMarkdown") view.replaceChildren(source.markdown);
  else if (client === "browser") view.replaceChildren(source.html.slice(0, 40_000));
  else view.replaceChildren(markedSource(source.segments, 40_000));
  view.tabIndex = 0;
  view.scrollTop = 0;
}
tabs.addEventListener("click", event => {
  const tab = event.target.closest("[data-client]");
  if (tab) show(tab.dataset.client);
});
tabKeys(tabs);
show("reader");

async function readSelf() {
  const canonical = document.querySelector('link[rel="canonical"]').href;
  const [{ describeRemoval, markAddition }, { CLIENTS, serve }, html, actions] = await Promise.all([
    import("../lib/removed.mjs"),
    import("../lib/simulate.mjs"),
    fetch("/", { headers: { accept: "text/html" } }).then(response => response.text()),
    fetch("/actions.json").then(response => response.json()),
  ]);
  const markdown = await serve({ html, url: canonical, client: CLIENTS.readerMarkdown, markdown: true, actions });
  // The byte count includes the configured action, so the source shown must have it too.
  const compact = await serve({ html, url: canonical, client: CLIENTS.reader, markdown: true, actions });
  const segments = markAddition(describeRemoval(html).segments, compact.body, { actions, url: canonical });
  source = { html, markdown: markdown.body, segments: segments ? fold(segments) : [{ kind: null, text: compact.body }] };
  show(tabs.querySelector('[aria-selected="true"]').dataset.client);
}
/** Long removed runs, cut to their first lines. */
const fold = segments => segments.map(segment => (segment.kind && segment.kind !== "added" && segment.text.length > 420 ? { ...segment, text: `${segment.text.slice(0, 380)}\n[${count(segment.text.length - 380)} more characters removed]` } : segment));
readSelf().catch(() => {}); // the numbers and the first line are already on the page

// Pointing at a host shows the file it needs, beside the list.
const hosts = document.querySelector(".hosts ul");
const preview = id => {
  const plan = buildPlan({ host: id, format: id === "nginx" || id === "caddy" ? "html" : "markdown", origin: "https://example.com" });
  const first = plan.files.at(-1) ?? { name: "commands to run", code: plan.run.at(-1).code };
  const second = plan.run[0];
  $("preview-name").textContent = `${plan.host.name}: ${first.name}`;
  $("preview-code").replaceChildren(first.code, ...(second && plan.files.length > 0 ? ["\n", el("b", {}, `${second.title}\n\n`), second.code] : []));
};
for (const event of ["pointerover", "focusin"]) {
  hosts.addEventListener(event, ({ target }) => {
    const link = target.closest("[data-host]");
    if (link) preview(link.dataset.host);
  });
}
preview("cloudflare");
