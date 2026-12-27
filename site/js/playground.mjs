import { parseMarkdownActions } from "../../core/actions.mjs";
import { PRESETS, presetById } from "../lib/presets.mjs";
import { KINDS, estimateTokens } from "../lib/removed.mjs";
import { CLIENTS, actionsAfterEdit, inspectPage, readActions } from "../lib/simulate.mjs";
import { $, copyButton, count, el, markedSource, selectTab, tabKeys } from "./dom.mjs";

const REASONS = {
  html_shell: "The page has no text until JavaScript runs.",
  streamed_suspense: "Part of the page is still a loading placeholder that a script would fill.",
  malformed_html: "The HTML breaks off in the middle of a tag, comment or script.",
  no_change: "There is nothing to remove, or the result would not be smaller.",
  navigation_request: "It looks like a browser loading a page.",
  not_reader: "This client isn't one of the three named readers.",
  crawler_not_eligible: "This is a crawler on Marque's list.",
  markdown_unavailable: "This client may only get Markdown, and the page has no smaller Markdown version.",
  markdown_not_preferred: "This client didn't ask for Markdown.",
  empty_body: "There is no page yet.",
  too_large: "The page is over 1 MiB, Marque's default limit.",
};

let preset = PRESETS[0];
let result = null;
let sample = null; // the action list this page filled in, while the sample HTML it belongs to is there
const views = { before: "removed", after: "served" };

const json = value => JSON.stringify(value, null, 2);
const pre = (...children) => el("pre", { class: "view", tabindex: "0" }, ...children);
const NO_MARKDOWN = "Marque can't turn this page into Markdown without losing something, so it makes none.";

const VIEWS = {
  before: {
    removed: ["What comes out", () => (result.removal.exact ? pre(markedSource(result.removal.segments)) : pre("The removed parts couldn't be placed in the source of this page. The sizes above are still right."))],
    original: ["Original HTML", () => pre($("html").value)],
    rendered: ["In a browser", () => el("iframe", { class: "view", sandbox: "", title: "The page without scripts or outside files", srcdoc: rendered() })],
  },
  after: {
    served: ["Response", () => pre(`${result.served.headers.map(([name, value]) => `${name}: ${value}`).join("\n")}\n\n`, result.served.body)],
    compact: ["Compact HTML", () => pre(result.compact)],
    markdown: ["Markdown", () => pre(result.markdownBody ?? NO_MARKDOWN)],
    actions: ["Actions", () => pre(
      "extractActions(), from the page's own forms\n\n", json(result.native),
      "\n\npreviewActions(), from your configured list\n\n", result.previews.length > 0 ? json(result.previews[0]) : "No actions are configured.",
      result.markdownBody ? `\n\nRead back from the Markdown\n\n${json(parseMarkdownActions(result.markdownBody).map(({ title, method, endpoint, uriTemplate }) => ({ title, method, endpoint, uriTemplate })))}` : "",
    )],
    callbacks: ["Callbacks", () => pre(`onDecision\n\n${json(result.served.decision)}\n\nonActions\n\n${json(result.served.actionStatus)}\n\nonActionDelivery\n\n${result.served.deliveries.length > 0 ? json(result.served.deliveries) : "Not called for this request."}`)],
  },
};

/** The page for a sandboxed frame: no script can run, and the policy blocks every outside file. */
function rendered() {
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'">`;
  return policy + $("html").value;
}

for (const [side, entries] of Object.entries(VIEWS)) {
  const pane = document.querySelector(`[data-pane="${side}"]`);
  const list = pane.querySelector('[role="tablist"]');
  const panel = el("div", { role: "tabpanel", id: `panel-${side}` });
  pane.append(panel);
  for (const [id, [name]] of Object.entries(entries)) {
    list.append(el("button", { type: "button", role: "tab", id: `view-${id}`, "aria-controls": panel.id, onclick: () => { views[side] = id; showPane(side); } }, name));
  }
  tabKeys(list);
}
function showPane(side) {
  const pane = document.querySelector(`[data-pane="${side}"]`);
  const id = views[side];
  selectTab(pane.querySelector('[role="tablist"]'), $(`view-${id}`));
  const panel = $(`panel-${side}`);
  panel.setAttribute("aria-labelledby", `view-${id}`);
  const view = VIEWS[side][id][1]();
  panel.replaceChildren(view);
  pane.querySelector(".copy")?.remove();
  if (side === "after" && (id !== "markdown" || result.markdownBody !== null)) {
    pane.querySelector("h2").append(copyButton(`Copy ${VIEWS.after[id][0]}`, () => view.textContent));
  }
}

const size = (bytes, before) => [
  count(bytes), " bytes",
  el("small", {}, `about ${count(estimateTokens(bytes))} tokens${before && bytes < before ? `, ${Math.round(100 * (1 - bytes / before))}% smaller` : ""}`),
];

function verdict() {
  const { served } = result;
  const { decision } = served;
  const name = CLIENTS[$("client").value].name;
  if (decision.outcome === "optimized") {
    const format = served.headers.some(([key, value]) => key === "content-type" && value.startsWith("text/markdown")) ? "Markdown" : "compact HTML";
    const actions = served.actionStatus.applied > 0 ? `, with ${served.actionStatus.applied === 1 ? "the action" : `${served.actionStatus.applied} actions`}` : "";
    return `${name} gets ${format}${actions}: ${count(served.bytes)} bytes.`;
  }
  return `${name} gets the original. ${REASONS[decision.reason] ?? `Reason: ${decision.reason}.`}`;
}

function draw() {
  const { removal } = result;
  $("verdict").textContent = verdict();
  const format = result.served.isOriginal ? "original" :
    result.served.headers.some(([key, value]) => key === "content-type" && value.startsWith("text/markdown")) ? "markdown" : "compact";
  for (const cell of document.querySelectorAll(".sizes dd")) {
    cell.parentElement.classList.toggle("served", cell.id === `size-${format}`);
  }
  $("size-original").replaceChildren(...size(removal.bytesBefore));
  $("size-compact").replaceChildren(...(result.compactBytes < removal.bytesBefore ? size(result.compactBytes, removal.bytesBefore) : ["None", el("small", {}, "the original is served")]));
  $("size-markdown").replaceChildren(...(result.markdownBytes === null ? ["None", el("small", {}, "it doesn't convert")] : size(result.markdownBytes, removal.bytesBefore)));

  const parts = Object.entries(removal.removed).filter(([, { bytes }]) => bytes > 0).map(([kind, { bytes, count: number }]) => ({ kind, bytes, text: `${KINDS[kind]}: ${count(bytes)} bytes in ${number}` }));
  const kept = { kind: "kept", bytes: removal.bytesAfter, text: `Kept: ${count(removal.bytesAfter)} bytes` };
  const all = removal.bytesBefore > 0 ? [kept, ...parts] : [];
  $("bar").replaceChildren(...all.map(({ kind, bytes, text }) => el("span", { class: `k-${kind}`, style: `--bytes:${bytes}`, title: text })));
  $("bar").setAttribute("aria-label", all.map(({ text }) => text).join(". "));
  $("key").replaceChildren(...all.map(({ kind, text }) => el("li", { class: `k-${kind}` }, text)));

  const findings = result.findings.filter(({ severity }) => severity !== "info");
  const notFitting = result.served.actionStatus.reason === "over_budget" ? [el("li", {}, "The action doesn't fit. With it, the page would be as large as the original, so it is served without it.")] : [];
  const omitted = result.served.decision.omittedForms;
  const notices = omitted ? [el("li", {}, `Markdown leaves out ${omitted} visible ${omitted === 1 ? "form" : "forms"}. Open the original HTML to use ${omitted === 1 ? "it" : "them"}.`)] : [];
  $("findings").replaceChildren(...findings.map(({ message }) => el("li", {}, message)), ...notFitting,
    ...notices, ...result.questions.map(({ question }) => el("li", {}, question)));
  $("findings").hidden = $("findings").childElementCount === 0;
  showPane("before");
  showPane("after");
}

function readUrl() {
  const error = $("url-error");
  let url = null;
  try {
    url = new URL($("url").value);
    if (!/^https?:$/.test(url.protocol) || url.search !== "" || url.hash !== "" || url.username !== "") url = null;
  } catch {
    // Reported below.
  }
  error.hidden = url !== null;
  error.textContent = url ? "" : "Enter a full http or https address without a query, such as https://example.com/pricing.";
  $("url").setAttribute("aria-invalid", String(url === null));
  return url;
}

let turn = 0;
async function run() {
  const mine = ++turn;
  const url = readUrl();
  $("results").hidden = !url;
  if (!url) return;
  const actions = readActions($("actions").value, { path: url.pathname, url: url.href });
  const configured = actions.prepared?.actions.length ?? 0;
  $("actions").setAttribute("aria-invalid", String(!actions.ok));
  $("actions-status").className = actions.ok ? "hint" : "error";
  $("actions-status").textContent = !actions.ok ? actions.error : configured === 0 ? "Off. This is a list of your own read-only GET endpoints." : `Valid. ${configured === 1 ? "It adds" : "They add"} ${count(actions.previews[0].htmlBytes)} bytes of HTML or ${count(actions.previews[0].markdownBytes)} of Markdown.`;
  $("actions-toggle").textContent = configured > 0 || !actions.ok ? "Remove the actions" : "Use the sample action";
  $("markdownByAccept").disabled = !$("markdown").checked;
  const next = await inspectPage({
    html: $("html").value, url: url.href, client: $("client").value,
    markdown: $("markdown").checked, markdownByAccept: $("markdownByAccept").checked, actions: actions.prepared ?? undefined,
  });
  if (mine !== turn) return;
  result = { ...next, previews: actions.previews.filter(({ ok }) => ok) };
  draw();
}
const sampleActions = () => {
  const path = readUrl()?.pathname ?? "/pricing";
  const list = preset?.actions.length > 0 ? preset.actions : PRESETS[0].actions;
  return json(list.map(action => ({ ...action, path })));
};

function load(chosen) {
  preset = chosen;
  $("html").value = chosen.html;
  $("url").value = chosen.url;
  sample = chosen.actions.length > 0 ? json(chosen.actions) : null;
  $("actions").value = sample ?? "";
  $("preset-note").textContent = chosen.note;
  for (const input of document.querySelectorAll('[name="preset"]')) input.checked = input.value === chosen.id;
  run();
}
$("presets").append(...PRESETS.map(({ id, name }) => el("label", { class: "option" }, el("input", { type: "radio", name: "preset", value: id, onchange: () => load(presetById(id)) }), el("span", {}, name))));
$("client").append(...Object.entries(CLIENTS).map(([id, { name }]) => el("option", { value: id }, name)));
$("client").value = "readerMarkdown";

let timer;
const later = () => { clearTimeout(timer); timer = setTimeout(run, 180); };
$("html").addEventListener("input", () => {
  if (preset) for (const input of document.querySelectorAll('[name="preset"]')) input.checked = false;
  $("preset-note").textContent = "Your own HTML. It stays in this tab.";
  $("actions").value = actionsAfterEdit({ text: $("actions").value, sample, edited: "html" });
  sample = null; // one asked for after this belongs to the reader's own page
  later();
});
$("url").addEventListener("input", () => {
  const url = readUrl();
  if (url && sample !== null) {
    const text = actionsAfterEdit({ text: $("actions").value, sample, edited: "url", pathname: url.pathname });
    if ($("actions").value === sample) sample = text;
    $("actions").value = text;
  }
  later();
});
$("actions").addEventListener("input", later);
for (const id of ["markdown", "markdownByAccept", "client"]) $(id).addEventListener("change", run);
$("actions-toggle").addEventListener("click", () => {
  $("actions").value = $("actions").value.trim() === "" ? sampleActions() : "";
  run();
});

$("controls").append(el("a", { class: "jump", href: "#results" }, "View results ↓"));
document.querySelector(".bench").hidden = false;
load(presetById(new URLSearchParams(location.search).get("sample")) ?? PRESETS[0]);
