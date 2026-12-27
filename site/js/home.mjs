import { buildPlan } from "../lib/setup-plan.mjs";
import { $, copyButton, count, el, markedSource, selectTab, tabKeys } from "./dom.mjs";
import { startMotion } from "./motion.mjs";

startMotion();

const copyPrompt = copyButton("Copy prompt", () => $("prompt").textContent);
copyPrompt.className = "button";
$("prompt-tools").prepend(copyPrompt);

// The folder at the top: this page's own source, put through Marque's core right here.
document.querySelector(".proof a").addEventListener("click", () => {
  document.querySelector("#verify details").open = true;
});
const live = $("live");
const tabs = live.querySelector('[role="tablist"]');
const numbers = Object.fromEntries(["original", "compact", "markdown"].map(key => [key, Number(live.dataset[key].replaceAll(",", ""))]));
const FORMAT = { browser: "Original HTML", reader: "Compact HTML", readerMarkdown: "Markdown" };
const KEY = { browser: "Original source", reader: "Struck out = removed · Blue = action added", readerMarkdown: "Assistant requesting Markdown" };
const SIZE = { browser: numbers.original, reader: numbers.compact, readerMarkdown: numbers.markdown };
let source = null;

function show(client) {
  selectTab(tabs, tabs.querySelector(`[data-client="${client}"]`));
  $("sheet").setAttribute("aria-labelledby", `tab-${client}`);
  $("live-bytes").textContent = count(SIZE[client]);
  $("live-format").textContent = `This page / ${FORMAT[client]}`;
  const savings = Math.round(100 * (1 - SIZE[client] / numbers.original));
  $("live-note").replaceChildren(...(client === "browser" ? ["The original HTML, before other files load."] :
    [el("strong", {}, `${savings}% smaller`), ` than the browser’s ${count(numbers.original)} bytes.`]));
  $("live-square").style.setProperty("--side", Math.sqrt(SIZE[client] / numbers.original).toFixed(3));
  $("live-key").textContent = client === "reader" && !source.segments ? "Compact HTML" : KEY[client];
  $("live-tools").replaceChildren($("live-key"), copyButton(`Copy ${client === "readerMarkdown" ? "Markdown" : "HTML"}`, () => source[client]));
  const view = $("live-source");
  if (client !== "reader" || !source.segments) view.replaceChildren(source[client]);
  else view.replaceChildren(markedSource(source.segments, 40_000));
  view.tabIndex = 0;
  view.scrollTop = 0;
}
tabs.addEventListener("click", event => {
  const tab = event.target.closest("[data-client]");
  if (tab) show(tab.dataset.client);
});
tabKeys(tabs);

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
  if (new TextEncoder().encode(html).length !== numbers.original || compact.bytes !== numbers.compact || markdown.bytes !== numbers.markdown) return;
  const segments = markAddition(describeRemoval(html).segments, compact.body, { actions, url: canonical });
  source = { browser: html, reader: compact.body, readerMarkdown: markdown.body, segments: segments && fold(segments) };
  tabs.hidden = false;
  $("sheet").setAttribute("role", "tabpanel");
  show(tabs.querySelector('[aria-selected="true"]').dataset.client);
}
/** Long removed runs, cut to their first lines. */
const fold = segments => segments.map(segment => (segment.kind && segment.kind !== "added" && segment.text.length > 420 ? { ...segment, text: `${segment.text.slice(0, 380)}\n[${count(segment.text.length - 380)} more characters removed]` } : segment));
readSelf().catch(() => {}); // the three sizes are already on the page

// Pointing at a host shows the file it needs, beside the list.
const hosts = document.querySelector(".hosts ul");
let selected;
const preview = id => {
  if (selected === id) return;
  selected = id;
  for (const link of hosts.querySelectorAll("[data-host]")) link.classList.toggle("previewing", link.dataset.host === id);
  const plan = buildPlan({ host: id });
  const first = plan.files[0] ?? { name: "commands to run", code: plan.run.at(-1).code };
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
document.querySelector(".preview").hidden = false;

for (const code of document.querySelectorAll("pre > code")) {
  const label = code.id === "action-config" ? "Copy JSON" : code.textContent.startsWith("curl") ? "Copy curl" : "Copy command";
  code.parentElement.prepend(copyButton(label, () => code.textContent));
}
