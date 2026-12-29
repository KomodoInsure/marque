import { FORMATS, HOSTS, SINKS, buildPlan, choicesFromQuery, isOrigin, isPath, planAsText, queryFromChoices, unavailable } from "../lib/setup-plan.mjs";
import { planTitle, renderPlan } from "../lib/setup-view.mjs";
import { $, copyButton, el } from "./dom.mjs";

let plan = buildPlan(choicesFromQuery(location.search));
const { adjusted: fromLink, ...choices } = plan.choices;
const state = { ...choices };

const choice = (key, list) => list.map(({ id, name, how, icon }) => el("label", { class: `option${icon === undefined ? "" : " has-icon"}` },
  el("input", { type: "radio", name: key, value: id, onchange: () => { state[key] = id; update(); } }),
  icon === undefined ? null : icon ? el("img", { src: `/assets/hosts/${icon}.svg`, alt: "", width: "24", height: "24" }) : el("i", { class: "mark", "aria-hidden": "true" }),
  el("span", {}, name, el("small", {}, how))));

const field = (key, label, isValid, problem) => {
  const error = el("p", { class: "error", id: `${key}-error`, role: "alert", hidden: true }, problem);
  const input = el("input", { type: key === "origin" ? "url" : "text", id: key, spellcheck: "false", autocomplete: "off", "aria-describedby": error.id, oninput: () => {
    const isOk = isValid(input.value);
    error.hidden = isOk;
    input.setAttribute("aria-invalid", String(!isOk));
    if (isOk) { state[key] = input.value; update(); }
  } });
  input.value = state[key];
  return el("div", {}, el("label", { class: "label", for: key }, label), input, error);
};

$("controls").append(
  el("fieldset", {}, el("legend", {}, "Host"), el("div", { class: "options two" }, ...choice("host", HOSTS))),
  el("div", { class: "two", style: "gap:1rem" },
    field("origin", "Site", isOrigin, "Enter an https origin without a path, such as https://example.com."),
    field("path", "Page to enroll", isPath, "Enter one exact path, such as /pricing. No wildcards, queries or /api/ paths.")),
  el("fieldset", {}, el("legend", {}, "Format"), el("div", { class: "options" }, ...choice("format", FORMATS)), el("p", { class: "hint", id: "format-hint" })),
  el("fieldset", {}, el("legend", {}, "Configured actions"), el("div", { class: "options" },
    el("label", { class: "option" }, el("input", { type: "checkbox", id: "actions", onchange: event => { state.actions = event.target.checked; update(); } }),
      el("span", {}, "Expose a read-only GET endpoint", el("small", {}, "Recommended with Markdown. The sample is a stock check at /api/availability"))))),
  el("fieldset", {}, el("legend", {}, "Analytics"), el("div", { class: "options two" }, ...choice("sink", SINKS)), el("p", { class: "hint", id: "sink-hint" })),
);
$("controls").append(el("a", { class: "jump", href: "#instructions" }, "View setup plan ↓"));
const copyPlan = copyButton("Copy plan", () => planAsText(plan));
copyPlan.className = "button";
$("plan-actions").append(copyPlan, copyButton("Copy link", () => location.href));

const notice = el("p", { class: "notice", role: "status", hidden: true });
$("plan").before(notice);

/** @param {string[]} [adjusted] what the plan has instead of what was asked for */
function update(adjusted) {
  plan = buildPlan(state);
  const { choices } = plan;
  notice.textContent = (adjusted ?? choices.adjusted).join(" ");
  notice.hidden = notice.textContent === "";
  // The path stays as typed: the next host may take the slash this one refused.
  for (const key of ["format", "sink"]) state[key] = choices[key];
  const notes = {};
  for (const [key, list] of [["format", FORMATS], ["sink", SINKS]]) {
    for (const { id } of list) {
      const input = document.querySelector(`input[name="${key}"][value="${id}"]`);
      const reason = unavailable(choices.host, key, id);
      input.disabled = reason !== null;
      if (reason) (notes[key] ??= new Set()).add(reason);
    }
    $(`${key}-hint`).textContent = [...(notes[key] ?? [])].join(" ");
    $(`${key}-hint`).hidden = !notes[key];
  }
  for (const key of ["host", "format", "sink"]) document.querySelector(`input[name="${key}"][value="${choices[key]}"]`).checked = true;
  $("actions").checked = choices.actions;

  $("plan-title").textContent = planTitle(plan);
  $("plan").innerHTML = renderPlan(plan); // renderPlan() escapes everything it is given
  for (const [index, head] of document.querySelectorAll("#plan .snippet-head").entries()) {
    const code = head.parentElement.querySelector("code").textContent;
    head.querySelector("h3").id = `snippet-${index}`;
    const button = copyButton("Copy", () => code);
    button.setAttribute("aria-describedby", head.querySelector("h3").id);
    head.append(button);
  }

  const next = queryFromChoices({ ...state, actions: choices.actions });
  history.replaceState(null, "", location.pathname + (next.size > 0 ? `?${next}` : "") + location.hash);
}
update(fromLink);
