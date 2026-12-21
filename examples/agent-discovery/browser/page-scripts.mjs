// Functions evaluated inside the page (serialised with Function#toString).
// They must stay self-contained: no closures over module scope.

/** Rendered, readable view of the current document. */
export function extractPage() {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "SVG", "CANVAS", "IFRAME", "OBJECT",
    "INPUT", "SELECT", "TEXTAREA", "BUTTON", "OPTION", "DATALIST", "META", "LINK"]);
  const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "NAV", "ASIDE", "BLOCKQUOTE",
    "DL", "DT", "DD", "FIGURE", "FIGCAPTION", "DETAILS", "SUMMARY", "ADDRESS", "FORM", "FIELDSET", "LEGEND",
    "UL", "OL", "HR", "CAPTION", "LABEL", "BODY", "OUTPUT", "DIALOG"]);
  const norm = s => (s || "").replace(/\s+/g, " ").trim();
  const visible = el => {
    if (el.hidden) return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    return true;
  };

  const lines = [];
  let buf = "";
  let listDepth = 0;
  const flush = () => {
    const t = norm(buf);
    if (t) lines.push(t);
    buf = "";
  };
  const push = t => { flush(); if (t) lines.push(t); };

  const cellText = c => norm(c.innerText);
  const walk = node => {
    if (node.nodeType === Node.TEXT_NODE) { buf += node.nodeValue; return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node;
    const tag = el.tagName;
    if (SKIP.has(tag)) return;
    if (!visible(el) && tag !== "BODY") return;
    if (/^H[1-6]$/.test(tag)) { push("#".repeat(Number(tag[1])) + " " + norm(el.innerText)); return; }
    if (tag === "BR") { flush(); return; }
    if (tag === "PRE") { flush(); for (const l of el.innerText.split("\n")) if (l.trim()) lines.push("    " + l.replace(/\s+$/, "")); return; }
    if (tag === "IMG") { const a = norm(el.alt); if (a) buf += ` [image: ${a}] `; return; }
    if (tag === "TABLE") {
      flush();
      if (el.caption) lines.push("Table: " + norm(el.caption.innerText));
      for (const row of el.rows) {
        if (!visible(row)) continue;
        const cells = [...row.cells].map(cellText);
        if (cells.some(Boolean)) lines.push("| " + cells.join(" | ") + " |");
      }
      return;
    }
    if (tag === "LI") {
      flush();
      const parent = el.parentElement;
      const indent = "  ".repeat(Math.max(0, listDepth - 1));
      const marker = parent && parent.tagName === "OL" ? `${[...parent.children].indexOf(el) + 1}.` : "-";
      const start = lines.length;
      for (const c of el.childNodes) walk(c);
      flush();
      if (lines.length > start) lines[start] = indent + marker + " " + lines[start];
      return;
    }
    const block = BLOCK.has(tag);
    const list = tag === "UL" || tag === "OL";
    if (block) flush();
    if (list) listDepth++;
    for (const c of el.childNodes) walk(c);
    if (list) listDepth--;
    if (block) flush();
  };
  if (document.body) walk(document.body);
  flush();

  const links = [];
  const seen = new Set();
  for (const a of document.querySelectorAll("a[href]")) {
    if (!visible(a)) continue;
    const text = norm(a.innerText) || norm(a.getAttribute("aria-label")) || norm(a.title) || "(no text)";
    const href = a.href;
    if (!/^https?:/i.test(href)) continue;
    const key = text + "\u0000" + href;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ text, href });
  }

  const labelFor = c => {
    const parts = [];
    if (c.labels) for (const l of c.labels) parts.push(norm(l.innerText));
    if (!parts.length) parts.push(norm(c.getAttribute("aria-label")) || norm(c.placeholder) || norm(c.title));
    return parts.filter(Boolean).join(" / ");
  };
  const forms = [];
  [...document.forms].forEach((f, index) => {
    if (!visible(f)) return;
    const fields = [];
    const groups = new Map();
    const submits = [];
    for (const c of f.elements) {
      const tag = c.tagName;
      const type = (c.type || tag).toLowerCase();
      if (tag === "BUTTON" || type === "submit" || type === "image") {
        if (tag === "BUTTON" && type !== "submit") continue;
        submits.push(norm(c.innerText || c.value) || "Submit");
        continue;
      }
      if (tag === "FIELDSET" || tag === "OUTPUT" || tag === "OBJECT") continue;
      if (type === "hidden" || type === "reset" || type === "button" || !visible(c)) continue;
      const name = c.name || c.id;
      if (!name) continue;
      if (type === "radio" || type === "checkbox") {
        let g = groups.get(name);
        if (!g) {
          g = { name, type, label: "", options: [], required: false };
          groups.set(name, g);
          fields.push(g);
        }
        g.options.push({ value: c.value, label: labelFor(c), checked: c.checked });
        g.required = g.required || c.required;
        continue;
      }
      const field = { name, type: tag === "SELECT" ? "select" : tag === "TEXTAREA" ? "textarea" : type, label: labelFor(c), required: c.required };
      if (tag === "SELECT") field.options = [...c.options].map(o => ({ value: o.value, label: norm(o.text), checked: o.selected }));
      else if (c.value) field.value = c.value;
      if (c.min) field.min = c.min;
      if (c.max) field.max = c.max;
      fields.push(field);
    }
    forms.push({ index, method: (f.method || "get").toUpperCase(), action: f.action, fields, submits });
  });

  return { url: location.href, title: document.title, lines, links, forms };
}

/**
 * Fill and submit a form. Runs in the page.
 * @param {Array<[string,string]>} pairs
 * @param {number|null} formIndex
 */
export function fillAndSubmit(pairs, formIndex) {
  const forms = [...document.forms];
  if (!forms.length) return { error: "This page has no form." };
  const findIn = (f, name) => {
    const named = [...f.elements].filter(c => c.name === name);
    if (named.length) return named;
    const byId = [...f.elements].filter(c => c.id === name);
    return byId;
  };
  let form;
  if (formIndex !== null && formIndex !== undefined) {
    form = forms[formIndex];
    if (!form) return { error: `There is no form ${formIndex}.` };
  } else {
    const matching = forms.filter(f => pairs.every(([n]) => findIn(f, n).length));
    if (!matching.length) {
      const missing = pairs.map(([n]) => n).filter(n => !forms.some(f => findIn(f, n).length));
      return { error: missing.length ? `No form field named: ${missing.join(", ")}` : "No single form has all of these fields; use --form <n>." };
    }
    if (matching.length > 1 && !pairs.length) return { error: "This page has several forms; use --form <n>." };
    form = matching[0];
  }
  const truthy = v => /^(1|true|on|yes|checked)$/i.test(v);
  const setValue = (el, v) => {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
  };
  const fire = el => {
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  for (const [name, value] of pairs) {
    const els = findIn(form, name);
    if (!els.length) return { error: `No form field named: ${name}` };
    const first = els[0];
    const type = (first.type || "").toLowerCase();
    if (first.disabled) return { error: `Field ${name} is disabled.` };
    if (type === "radio") {
      const pick = els.find(e => e.value === value) || els.find(e => e.labels && [...e.labels].some(l => l.innerText.trim().toLowerCase() === value.toLowerCase()));
      if (!pick) return { error: `Field ${name} has no option "${value}".` };
      pick.checked = true;
      fire(pick);
    } else if (type === "checkbox") {
      if (els.length > 1) {
        const pick = els.find(e => e.value === value);
        if (!pick) return { error: `Field ${name} has no option "${value}".` };
        pick.checked = true;
        fire(pick);
      } else {
        first.checked = truthy(value) || (value === first.value && first.value !== "on");
        fire(first);
      }
    } else if (first.tagName === "SELECT") {
      const opt = [...first.options].find(o => o.value === value) || [...first.options].find(o => o.text.trim().toLowerCase() === value.toLowerCase());
      if (!opt) return { error: `Field ${name} has no option "${value}".` };
      setValue(first, opt.value);
      fire(first);
    } else if (first.tagName === "INPUT" || first.tagName === "TEXTAREA") {
      if (["hidden", "file", "submit", "button", "reset", "image"].includes(type)) return { error: `Field ${name} cannot be filled.` };
      setValue(first, value);
      fire(first);
    } else {
      return { error: `Field ${name} cannot be filled.` };
    }
  }
  if (!form.checkValidity()) {
    const bad = [...form.elements].filter(c => c.willValidate && !c.checkValidity()).map(c => `${c.name || c.id}: ${c.validationMessage}`);
    return { error: `The form was not submitted. ${bad.join("; ")}` };
  }
  const submitter = [...form.elements].find(c => (c.tagName === "BUTTON" && c.type === "submit") || (c.tagName === "INPUT" && (c.type === "submit" || c.type === "image")));
  form.requestSubmit(submitter || undefined);
  return { ok: true };
}
