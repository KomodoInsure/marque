// Small helpers the pages share. Text always goes in as text, never as markup.
export const $ = id => document.getElementById(id);

export function el(name, props = {}, ...children) {
  const node = document.createElement(name);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value === "boolean") node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter(child => child !== null && child !== undefined));
  return node;
}

export const count = value => value.toLocaleString("en-US");

/** Arrow keys, Home and End for a row of tabs. */
export function tabKeys(list) {
  list.addEventListener("keydown", event => {
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    const at = tabs.indexOf(document.activeElement);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (at === -1 || next === undefined) return;
    event.preventDefault();
    const tab = tabs[(next + tabs.length) % tabs.length];
    tab.focus();
    tab.click();
  });
}
export function selectTab(list, chosen) {
  for (const tab of list.querySelectorAll('[role="tab"]')) {
    const isChosen = tab === chosen;
    tab.setAttribute("aria-selected", String(isChosen));
    tab.tabIndex = isChosen ? 0 : -1;
  }
}

/** Page source with the removed parts struck out and an added one marked. Long pages are cut, and say so. */
export function markedSource(segments, limit = 60_000) {
  const fragment = document.createDocumentFragment();
  let left = limit;
  for (const { kind, text } of segments) {
    if (left <= 0) break;
    const part = text.length > left ? text.slice(0, left) : text;
    left -= part.length;
    fragment.append(kind === null ? part : kind === "added" ? el("ins", {}, part) : el("del", { class: `k-${kind}` }, part));
  }
  if (left <= 0) fragment.append(el("p", {}, "The rest is left out here to keep the page quick. The counts cover all of it."));
  return fragment;
}

async function copyText(button, text) {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Copy manually";
    // Keep the full text available even for a folded diff or a generated plan.
    const field = el("textarea", { readonly: "", "aria-label": label, rows: 5 }, text);
    const dialog = el("dialog", { "aria-label": label }, field,
      el("button", { type: "button", class: "copy", onclick: () => dialog.close() }, "Close"));
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    field.select();
  }
  setTimeout(() => { button.textContent = label; button.removeAttribute("aria-disabled"); }, 1600);
}

export function copyButton(label, read) {
  return el("button", {
    type: "button", class: "copy", "aria-live": "polite",
    onclick: event => copyText(event.currentTarget, read()),
  }, label);
}
