import {
  BLOCK, FOREIGN_HTML, HEADINGS, NO_METADATA, OpenElements, SKIPPED, VOID_ELEMENTS, declaredMetaCharset, decodeAttribute, decodeEntities,
  decodeText, hasUnknownReference, inspectHtml, stripUnsafe,
} from "./html.mjs";
import { DEFAULT_MAX_BYTES } from "./policy.mjs";

// What a reader can do on a page without JavaScript: its explicit, visible,
// server-backed GET forms. html.mjs is the only tokenizer; this module reads its
// token stream and models form ownership, disabled and hidden controls, and what
// a browser would submit. Nothing is executed, fetched or guessed: a form is
// either an executable action or in the `rejected` list with a reason code.
//
// The second half writes actions as the "## Actions" section of a Markdown page,
// reads that section back, and compares the contract of two actions.
//
// The last part is about actions a site's operator declares: it checks the
// configuration, and adds those actions to a page in the same two forms.

const MAX_TOKENS = 200_000;
const MAX_DEPTH = 128;
const MAX_FORMS = 200;
const MAX_CONTROLS = 5_000;
const MAX_ACTIONS = 32;
const MAX_FIELDS = 100; // per form
const MAX_OPTIONS = 1_000; // per form
const MAX_LABEL = 300; // characters; longer display text is cut
const MAX_DESCRIPTION = 1_000;
const MAX_VALUE = 2_000; // longer names, values and URLs reject the form
const MAX_ORIGINS = 100;

// Results that say nothing usable about the page. A page that merely looks like
// an app shell ("html_shell") was still read to its end.
const UNREADABLE = new Set(["empty_body", "too_large", "nul_byte", "malformed_html", "streamed_suspense"]);

// ---------------------------------------------------------------------------
// Rules shared with core/markdown.mjs and cli/analyze.mjs

/**
 * Whether an element hides its subtree. Core's `hidden` token flag is not
 * enough, because without implied end tags an unclosed `<p hidden>` would hide
 * every later sibling. `get(name)` returns an attribute value or undefined.
 */
export function hidesElement(name, get) {
  const hidden = get("hidden");
  if (hidden !== undefined && !/^until-found$/i.test(hidden)) return true;
  if (name === "dialog" && get("open") === undefined) return true;
  if (get("inert") !== undefined || (get("aria-hidden") ?? "").trim().toLowerCase() === "true") return true;
  return inlineHiding(get("style")) === true;
}

/**
 * What a form control is for: "submit" for native submit controls only
 * (<input type=submit|image>, and any <button> but type=button and type=reset, as
 * a missing or invalid type means "submit"), "hidden", "field", or "other" for
 * type=button and type=reset, which do nothing without script. Null for any other
 * element. As in HTML, only ASCII case is ignored: "submit " is not "submit".
 */
export function controlRole(name, rawType) {
  const type = asciiLower(rawType ?? "");
  if (name === "button") return type === "button" || type === "reset" ? "other" : "submit";
  if (name === "select" || name === "textarea") return "field";
  if (name !== "input") return null;
  if (type === "submit" || type === "image") return "submit";
  if (type === "hidden") return "hidden";
  return type === "button" || type === "reset" ? "other" : "field";
}

/**
 * Why nobody can submit a form with these controls ({ role, hidden, disabled })
 * without JavaScript, or null. It needs a visible, enabled native submit control;
 * implicit submission is not proof. When it has visible fields, at least one must
 * be enabled.
 */
export function submitProblem(controls) {
  const submits = controls.filter(c => c.role === "submit");
  if (submits.length === 0) return "missing_native_submit";
  const visible = submits.filter(c => !c.hidden);
  if (visible.length === 0) return "submit_hidden";
  if (visible.every(c => c.disabled)) return "submit_disabled";
  const fields = controls.filter(c => c.role === "field" && !c.hidden);
  return fields.length > 0 && fields.every(c => c.disabled) ? "controls_disabled" : null;
}

// ---------------------------------------------------------------------------
// CSS that hides elements
//
// Not a CSS engine: it answers whether a page's <style> elements hide an element,
// might hide it, or do not. A selector of one type, class, id or attribute part is
// applied exactly, with the cascade among such rules. Any other hiding rule (a
// combinator, a pseudo-class, @media, nesting...) counts as "unclear" for every
// element its last part could match. External stylesheets are not read.

const MAX_CSS_RULES = 20_000;
const MAX_CSS_SELECTORS = 50_000; // of those rules together
const MAX_CSS_STEPS = 500_000; // condition checks for a whole page
const MAX_SELECTOR_DEPTH = 16;

const DISPLAY_SHOWN = new Set(
  ("block inline inline-block flex inline-flex grid inline-grid contents flow flow-root table inline-table table-row table-cell " +
    "table-row-group table-header-group table-footer-group table-column table-column-group table-caption list-item ruby " +
    "math run-in -webkit-box -webkit-flex -ms-flexbox initial unset revert").split(" "),
);
const HIDING_VALUES = {
  display: { hide: new Set(["none"]), show: DISPLAY_SHOWN },
  visibility: { hide: new Set(["hidden", "collapse"]), show: new Set(["visible", "initial"]) },
  "content-visibility": { hide: new Set(["hidden"]), show: new Set(["visible", "auto", "initial"]) },
};
// At-rules whose blocks hold no style rules for the page as it is shown.
const NO_STYLE_RULES = /^@(?:[\w-]*keyframes|font-[\w-]+|page|property|counter-style|color-profile|position-try|starting-style|view-transition)(?![\w-])/i;

const asciiLower = s => s.replace(/[A-Z]+/g, c => c.toLowerCase());
const isCssSpace = c => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";

// Escaped and quoted characters that would read as CSS syntax move to a private-use range.
const encodeCss = c => (/[^\w\u0080-\uffff-]/.test(c) ? String.fromCharCode(0xe000 + c.charCodeAt(0)) : c);
const decodeCss = s => s.replace(/[\ue000-\ue07f]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xe000));

/** The end of a CSS escape at `i` and the character it stands for. */
function readEscape(css, i) {
  const next = css[i + 1];
  if (next === "\r" && css[i + 2] === "\n") return ["", i + 3];
  if (next === undefined || next === "\n" || next === "\r" || next === "\f") return ["", i + 2];
  let end = i + 1;
  while (end < i + 7 && /^[0-9a-fA-F]$/.test(css[end] ?? "")) end++;
  if (end === i + 1) return [encodeCss(next), i + 2];
  const cp = parseInt(css.slice(i + 1, end), 16);
  if (css[end] === "\r" && css[end + 1] === "\n") end++;
  if (end < css.length && isCssSpace(css[end])) end++;
  const valid = cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
  return [valid ? encodeCss(String.fromCodePoint(cp)) : "\ufffd", end];
}

/** CSS with comments and url() contents removed, and strings and escapes made inert, in one pass. */
function normalizeCss(css) {
  if (!/["'\\]|\/\*|<!|-->|]]>|url\(/i.test(css)) return css;
  let out = "";
  let from = 0;
  let i = 0;
  const special = /["'\\]|\/\*|url\(/ig;
  const cut = (text, next) => {
    out += css.slice(from, i) + text;
    from = i = Math.min(next, css.length);
  };
  while (i < css.length) {
    special.lastIndex = i;
    const match = special.exec(css);
    if (!match) break;
    i = match.index;
    const c = css[i];
    if (c === "/" && css[i + 1] === "*") {
      const close = css.indexOf("*/", i + 2);
      cut(" ", close === -1 ? css.length : close + 2);
    } else if (c === '"' || c === "'") {
      cut('"', i + 1);
      // A string ends at an unescaped line break too.
      while (i < css.length && css[i] !== c && css[i] !== "\n" && css[i] !== "\r" && css[i] !== "\f") {
        if (css[i] === "\\") cut(...readEscape(css, i));
        else cut(encodeCss(css[i]), i + 1);
      }
      cut('"', css[i] === c ? i + 1 : i);
    } else if (c === "\\") {
      cut(...readEscape(css, i));
    } else if ((c === "u" || c === "U") && /^url\($/i.test(css.slice(i, i + 4)) && !/[\w\u0080-\uffff-]/.test(css[i - 1] ?? "")) {
      let end = i + 4;
      while (end < css.length && isCssSpace(css[end])) end++;
      if (css[end] === '"' || css[end] === "'") i = end; // an ordinary function with a string
      else {
        while (end < css.length && css[end] !== ")") end += css[end] === "\\" ? 2 : 1;
        cut("url()", end + 1);
      }
    } else i++;
  }
  return (out + css.slice(from)).replace(/<!--|-->|<!\[CDATA\[|]]>/g, " ");
}

/** Split normalized CSS at `separator`, but not inside brackets. */
function splitCss(css, separator) {
  if (!/[([{]/.test(css)) return css.split(separator);
  const parts = [];
  const closers = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === "(") closers.push(")");
    else if (c === "[") closers.push("]");
    else if (c === "{") closers.push("}");
    else if (closers.length > 0) {
      if (c === closers[closers.length - 1]) closers.pop();
    } else if (c === separator) {
      parts.push(css.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(css.slice(start));
  return parts;
}

/** What one declaration does: { property, state: "hide" | "show" | "unclear", important }, or null when nothing that matters. */
function readDeclaration(text) {
  const colon = text.indexOf(":");
  if (colon === -1) return null;
  const property = asciiLower(text.slice(0, colon).trim());
  if (!Object.hasOwn(HIDING_VALUES, property)) return null;
  const [raw, priority, ...rest] = asciiLower(text.slice(colon + 1)).split("!");
  if (rest.length > 0 || (priority !== undefined && priority.trim() !== "important")) return null; // browsers drop it
  const value = raw.trim();
  const important = priority !== undefined;
  if (value.includes("(")) return { property, state: "unclear", important }; // var(), env()...
  const { hide, show } = HIDING_VALUES[property];
  if (hide.has(value)) return { property, state: "hide", important };
  return value !== "" && value.split(/\s+/).every(word => show.has(word)) ? { property, state: "show", important } : null;
}

/** Whether an inline style hides its element: true, false or "unclear". */
function inlineHiding(style) {
  if (!style || !/none|hidden|collapse|\\|\(/i.test(style)) return false;
  const winners = new Map();
  for (const text of splitCss(normalizeCss(style), ";")) {
    const decl = readDeclaration(text);
    if (!decl) continue;
    const prev = winners.get(decl.property);
    if (!prev || decl.important || !prev.important) winners.set(decl.property, decl);
  }
  const states = [...winners.values()].map(d => d.state);
  return states.includes("hide") || (states.includes("unclear") && "unclear");
}

/**
 * The last compound of a selector, as the conditions an element must meet for the
 * selector to match it. `simple`: they are the whole selector. Null when it can
 * only match something that is not an element of the page, such as `::before`.
 */
function readSelector(selector, parents, depth) {
  let start = 0;
  let combinator = false;
  const closers = [];
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (closers.length === 0 && (isCssSpace(c) || c === ">" || c === "+" || c === "~")) {
      combinator = true;
      continue;
    }
    if (combinator) start = i;
    combinator = false;
    if (c === "(") closers.push(")");
    else if (c === "[") closers.push("]");
    else if (c === closers[closers.length - 1]) closers.pop();
  }
  if (combinator || selector === "") return null; // browsers drop it

  const out = { type: null, ids: [], classes: [], attrs: [], any: [], custom: false, simple: start === 0, specificity: 0 };
  const seenIds = new Set();
  const seenClasses = new Set();
  const compound = selector.slice(start);
  const NAME = /[\w\u0080-\uffff-]+/y;
  let i = 0;
  const readName = () => {
    NAME.lastIndex = i;
    const name = NAME.exec(compound)?.[0] ?? "";
    i += name.length;
    return decodeCss(name);
  };
  while (i < compound.length) {
    const c = compound[i];
    if (c === "*") i++;
    else if (c === "." || c === "#") {
      i++;
      const name = readName();
      if (name === "") return null;
      if (c === ".") {
        if (!seenClasses.has(name)) {
          seenClasses.add(name);
          out.classes.push([name, name.toLowerCase()]);
        }
        out.specificity += 1e3;
      } else {
        if (!seenIds.has(name)) {
          seenIds.add(name);
          out.ids.push([name, name.toLowerCase()]);
        }
        out.specificity += 1e6;
      }
    } else if (c === "[") {
      const close = compound.indexOf("]", i);
      const inner = compound.slice(i + 1, close === -1 ? undefined : close);
      i = close === -1 ? compound.length : close + 1;
      const eq = inner.indexOf("=");
      const left = (eq === -1 ? inner : inner.slice(0, eq)).trim();
      const operator = eq === -1 ? "" : /[~|^$*]$/.exec(left)?.[0] ?? "=";
      const name = asciiLower(decodeCss((operator === "" || operator === "=" ? left : left.slice(0, -1)).trim()));
      const [rawVal, flag] = eq === -1 ? [""] : inner.slice(eq + 1).trim().split(/\s+/);
      const unquoted = rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2 ? rawVal.slice(1, -1) : rawVal;
      if (name.includes("|")) out.simple = false;
      const value = decodeCss(unquoted);
      out.attrs.push({ name: name.slice(name.lastIndexOf("|") + 1), operator, value, lowerValue: value.toLowerCase(), ignoreCase: flag !== undefined });
      out.specificity += 1e3;
    } else if (c === "&") {
      i++;
      out.simple = false;
      if (parents && depth < MAX_SELECTOR_DEPTH) out.any.push(parents);
    } else if (c === ":") {
      out.simple = false;
      if (compound[i + 1] === ":") return null;
      i++;
      const name = asciiLower(readName());
      if (/^(?:before|after|first-line|first-letter|host|host-context)$/.test(name)) return null;
      if (name === "root") out.type ??= "html";
      if (compound[i] !== "(") continue;
      const argumentFrom = i + 1;
      let level = 0;
      do {
        if (compound[i] === "(") level++;
        else if (compound[i] === ")") level--;
        i++;
      } while (i < compound.length && level > 0);
      const argument = compound.slice(argumentFrom, level === 0 ? i - 1 : i);
      if (name === "not") out.custom ||= argument.trim().toLowerCase() === ":defined";
      else if (/^(?:is|where|matches|-webkit-any|-moz-any)$/.test(name) && depth < MAX_SELECTOR_DEPTH) {
        out.any.push(splitCss(argument, ",").map(part => readSelector(part.trim(), parents, depth + 1)).filter(Boolean));
      }
    } else {
      const name = readName();
      if (name === "") {
        out.simple = false; // a namespace, or not a selector
        i++;
      } else {
        out.type = asciiLower(name);
        out.specificity += 1;
      }
    }
  }
  return out;
}

/**
 * Read one normalized stylesheet into `rules`, those that hide or show elements.
 * Most rules do neither, so a rule's selectors are read only once they matter:
 * `pending` is their text until then. `owner` is the style rule a block's
 * declarations belong to: itself, the rule around an at-rule, or null outside
 * style rules. `parentRule` is the rule its "&" stands for, if it has to be read.
 * `count.selectors` is how many selectors `rules` has, over all stylesheets.
 */
function readStylesheet(css, conditional, rules, count) {
  // Every block has this shape, and gets a map of effects only when it has any.
  const newBlock = (owner, conditional, ignored, depth) =>
    ({ owner, conditional, ignored, effects: null, depth, parentRule: null, pending: undefined, selectors: null });
  const blocks = [newBlock(null, conditional, false, 0)];
  const closers = [];
  let start = 0;
  let broken = false; // stray syntax before a rule makes browsers drop it
  const declare = end => {
    const block = blocks[blocks.length - 1];
    if (block.owner === null || block.ignored) return;
    const raw = css.slice(start, end);
    if (!/display|visibility/i.test(raw)) return; // escapes and comments are resolved already
    const declaration = readDeclaration(raw);
    if (!declaration) return;
    const effects = (block.effects ??= new Map());
    if (declaration.important || !effects.get(declaration.property)?.important) effects.set(declaration.property, declaration);
  };
  // Reads a rule's selectors, after those of the rules around it that they refer to.
  const prepare = rule => {
    const chain = []; // shorter than MAX_SELECTOR_DEPTH, as deeper rules have no parentRule
    for (let r = rule; r !== null && r.pending !== undefined; r = r.parentRule) chain.push(r);
    while (chain.length > 0) {
      const r = chain.pop();
      const parents = r.parentRule === null ? null : r.parentRule.selectors;
      const parts = splitCss(r.pending, ",");
      if (parts.length > MAX_CSS_SELECTORS) throw new Limit("too_many_css_rules");
      const list = parts.map(part => readSelector(part.trim(), parents, r.depth));
      r.conditional ||= list.some(selector => !selector?.simple);
      r.selectors = list.filter(Boolean);
      r.parentRule = null;
      r.pending = undefined;
    }
  };
  const open = prelude => {
    const parent = blocks[blocks.length - 1];
    const block = newBlock(parent.owner, parent.conditional, parent.ignored, parent.depth);
    blocks.push(block);
    if (parent.ignored || prelude.startsWith("--")) block.ignored = true;
    else if (prelude[0] === "@") {
      const media = /^@media(?![\w-])/i.test(prelude) ? prelude.slice(6) : null;
      block.ignored = NO_STYLE_RULES.test(prelude) || (media !== null && isPrintOnly(media));
      block.conditional ||= media === null || !isScreen(media) || parent.owner !== null;
    } else {
      block.owner = block;
      block.depth++;
      block.conditional ||= parent.owner !== null || broken;
      // readSelector() looks at the parents for "&" only, and not at this depth or deeper.
      // An escaped or quoted "&" is encoded, so every "&" that counts is in the text.
      if (block.depth < MAX_SELECTOR_DEPTH && prelude.includes("&")) block.parentRule = parent.owner;
      block.pending = prelude;
      broken = false;
    }
  };
  const close = () => {
    const block = blocks.pop();
    const { owner } = block;
    if (owner === null || block.effects === null) return;
    const effects = [...block.effects.values()];
    const onlyShows = effects.every(effect => effect.state === "show");
    if (block.conditional && onlyShows) return; // it can only reveal
    prepare(owner);
    const maybe = block.conditional || owner.conditional;
    if (maybe && onlyShows) return; // its selectors made it conditional
    rules.push({ selectors: owner.selectors, certain: !maybe, effects });
    count.selectors += owner.selectors.length;
    if (rules.length > MAX_CSS_RULES || count.selectors > MAX_CSS_SELECTORS) throw new Limit("too_many_css_rules");
  };
  const delimiter = /[()\[\]{};]/g;
  let found;
  while ((found = delimiter.exec(css)) !== null) {
    const i = found.index;
    const c = css[i];
    if (c === "(") closers.push(")");
    else if (c === "[") closers.push("]");
    else if (closers.length > 0) {
      if (c === closers[closers.length - 1]) closers.pop();
      else if (c === "{") closers.push("}");
    } else if (c === ";") {
      if (blocks[blocks.length - 1].owner === null && css.slice(start, i).trim()[0] !== "@") broken = true;
      declare(i);
      start = i + 1;
    } else if (c === "{") {
      open(css.slice(start, i).trim());
      start = i + 1;
    } else if (c === "}") {
      declare(i);
      if (blocks.length > 1) close();
      else broken = true;
      start = i + 1;
    }
  }
  declare(css.length);
  while (blocks.length > 1) close();
}

const isScreen = media => /^(?:all|screen)?$/i.test(media.trim());
const isPrintOnly = media => media.split(",").every(query => /^\s*(?:only\s+)?(?:print|speech)(?![\w-])/i.test(query));

function matchAttribute({ name, operator, value, lowerValue, ignoreCase }, element) {
  if (name === "style") return 1; // optimizeHtml() may have dropped it
  // Decoded at most once per element, however many rules ask for it.
  let attribute = element.attributes.get(name);
  if (attribute === undefined) {
    const isUnknown = Object.hasOwn(element.rawAttrs, name) && hasUnknownReference(element.rawAttrs[name]);
    const actual = isUnknown ? undefined : element.get(name);
    attribute = { isUnknown, actual, lower: actual?.toLowerCase() };
    element.attributes.set(name, attribute);
  }
  const { isUnknown, actual, lower } = attribute;
  if (isUnknown) return 1;
  if (actual === undefined) return 0;
  if (operator === "") return 2;
  element.budget.steps += actual.length >> (operator === "~" ? 3 : 6); // "~" splits the value
  const test = (a, b) => {
    switch (operator) {
      case "=": return a === b;
      case "~": return b !== "" && a.split(/[\t\n\f\r ]+/).includes(b);
      case "|": return a === b || (a[b.length] === "-" && a.startsWith(b));
      case "^": return b !== "" && a.startsWith(b);
      case "$": return b !== "" && a.endsWith(b);
      default: return b !== "" && a.includes(b);
    }
  };
  if (!ignoreCase && test(actual, value)) return 2;
  return test(lower, lowerValue) ? (ignoreCase ? 2 : 1) : 0;
}

/** Whether a selector matches an element: 0 no, 1 maybe, 2 yes. */
function matchSelector(selector, element) {
  const work = 1 + selector.ids.length + selector.classes.length + selector.attrs.length;
  if ((element.budget.steps += work) > MAX_CSS_STEPS) throw new Limit("too_many_css_rules");
  if ((selector.type !== null && selector.type !== element.name) || (selector.custom && !element.name.includes("-"))) return 0;
  let result = selector.simple ? 2 : 1;
  // 2 equal, 1 equal but for case (as in quirks mode), 0 different.
  for (const [id, lower] of selector.ids) result = Math.min(result, element.id === id ? 2 : element.lowerId === lower ? 1 : 0);
  for (const [name, lower] of selector.classes) result = Math.min(result, element.classes.has(name) ? 2 : element.lowerClasses.has(lower) ? 1 : 0);
  if (result === 0) return 0;
  for (const attribute of selector.attrs) if ((result = Math.min(result, matchAttribute(attribute, element))) === 0) return 0;
  return selector.any.every(list => list.some(inner => matchSelector(inner, element) > 0)) ? result : 0;
}

/**
 * Whether the page's <style> elements hide an element itself, as a function of its
 * name and raw attributes: true, false or "unclear". `tokens` are inspectHtml()'s.
 * The function throws when the CSS is too much work to apply.
 */
export function cssHiding(tokens) {
  const rules = [];
  const count = { selectors: 0 };
  let shadow = 0;
  for (const t of tokens) {
    if (t.inert) continue;
    if (t.kind === "tag" && t.name === "template") shadow = Math.max(0, shadow + (t.end ? -1 : 1));
    if (t.kind !== "style" || !t.content) continue;
    const attribute = name => asciiLower(decodeAttribute(t.attrs[name] ?? "")).trim();
    const type = attribute("type");
    if ((type !== "" && type !== "text/css") || (attribute("media") !== "" && isPrintOnly(attribute("media")))) continue;
    readStylesheet(normalizeCss(t.content), shadow > 0 || !isScreen(attribute("media")), rules, count);
  }
  if (!rules.some(rule => rule.effects.some(effect => effect.state !== "show"))) return () => false;

  // By one condition an element must meet, so that few rules are compared with each element.
  const index = new Map();
  rules.forEach((rule, order) => {
    for (const selector of rule.selectors) {
      const [id] = selector.ids;
      const [firstClass] = selector.classes;
      const key = id !== undefined ? `#${id[1]}` : firstClass !== undefined ? `.${firstClass[1]}` : (selector.type ?? "*");
      const entry = { rule, selector, order };
      if (index.has(key)) index.get(key).push(entry);
      else index.set(key, [entry]);
    }
  });
  const budget = { steps: 0 };

  return (name, attrs) => {
    const get = key => (Object.hasOwn(attrs, key) ? decodeAttribute(attrs[key]) : undefined);
    const id = get("id") ?? "";
    const lowerId = id.toLowerCase();
    const classes = new Set((get("class") ?? "").split(/[\t\n\f\r ]+/).filter(Boolean));
    const lowerClasses = new Set([...classes].map(c => c.toLowerCase()));
    const element = { name, id, lowerId, classes, lowerClasses, get, rawAttrs: attrs, attributes: new Map(), budget };
    const winners = new Map(); // property -> the rule that decides it, among those that surely match
    let unclear =
      (Object.hasOwn(attrs, "id") && hasUnknownReference(attrs.id)) ||
      (Object.hasOwn(attrs, "class") && hasUnknownReference(attrs.class));
    for (const key of [`#${lowerId}`, ...[...lowerClasses].map(c => `.${c}`), name, "*"]) {
      for (const { rule, selector, order } of index.get(key) ?? []) {
        const match = matchSelector(selector, element);
        if (match === 0) continue;
        const certain = rule.certain && match === 2;
        for (const { property, state, important } of rule.effects) {
          if (state === "unclear" || (state === "hide" && !certain)) unclear = true;
          if (state === "unclear" || !certain) continue;
          const rank = (important ? 1e12 : 0) + selector.specificity;
          const winner = winners.get(property);
          if (!winner || rank > winner.rank || (rank === winner.rank && order >= winner.order)) winners.set(property, { state, rank, order });
        }
      }
    }
    if ([...winners.values()].some(winner => winner.state === "hide")) return true;
    return unclear && "unclear";
  };
}

// ---------------------------------------------------------------------------
// Reading forms and controls from the token stream

const INPUT_TYPES = new Set(
  ("hidden text search tel url email password date month week time datetime-local number range color checkbox radio file " +
    "submit image reset button").split(" "),
);
const WIDGETS = new Set(["input", "textarea", "select", "option", "optgroup", "datalist", "button"]);

const squash = s => s.replace(/[\t\n\f\r \u00a0\u2028\u2029]+/g, " ").trim();
/** Decoded text for display: one line of at most `max` characters, without control and bidi characters. */
function display(text, max = MAX_LABEL) {
  const line = squash(stripUnsafe(text ?? ""));
  return line.length > max ? `${line.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}\u2026` : line;
}

/** Collects character data. `exact` also reads hidden text, as an option's value is its whole text. */
const makeSink = (exact = false) => ({ text: "", exact, cut: false, unreadable: false });
function feed(sink, text) {
  if (sink.text.length < MAX_VALUE) sink.text += text.slice(0, MAX_VALUE + 1);
  else if (text !== "") sink.cut = true;
}
function exactText(sink) {
  if (sink.unreadable) throw new Refusal("ambiguous_character_reference");
  return sink.cut || sink.text.length > MAX_VALUE ? null : sink.text;
}

/** Thrown when a page exceeds a limit; the reason is reported and no action is. */
class Limit extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// Attributes that decide what a form sends, where to, and what is refused.
const FORM_ATTRS = ["action", "method", "enctype", "id"];
const CONTROL_ATTRS = ["id", "form", "name", "type", "value", "autocomplete", "formaction", "formmethod", "formenctype", "formtarget"];
const hasUnknownAttribute = (attrs, names) => names.some(name => Object.hasOwn(attrs, name) && hasUnknownReference(attrs[name]));

/**
 * Every form and control on the page, with ownership settled as far as nesting goes.
 * `isHidden(name, attrs)` returns true, false or "unclear", like cssHiding()'s result.
 */
function readForms(tokens, isHidden) {
  const root = {
    name: "#root", foreign: false, skip: false, hidden: false, unclear: false, disabled: false, shadow: false, datalist: false, sinks: [],
    label: null, select: null, group: null, fieldset: null, metadata: true,
  };
  const open = new OpenElements(root);
  const page = { forms: [], controls: [], ids: new Map(), hasUnknownId: false, hasUnknownOwner: false, labels: [], baseHref: undefined, hasUnknownBase: false };
  let current = null; // the parser's form element pointer, which outlives broken nesting

  /** Any element can hold the id a form attribute names, also one that is never shown. */
  const registerId = attrs => {
    if (!Object.hasOwn(attrs, "id")) return;
    if (hasUnknownReference(attrs.id)) page.hasUnknownId = true;
    const id = decodeAttribute(attrs.id);
    if (id === "") return;
    if (page.ids.has(id)) page.ids.get(id).count++;
    else page.ids.set(id, { count: 1, forms: [] });
  };

  const onStart = t => {
    const { name } = t;
    const get = key => (Object.hasOwn(t.attrs, key) ? decodeAttribute(t.attrs[key]) : undefined);
    const applyHiding = (frame, parent) => {
      const css = isHidden(name, t.attrs);
      frame.hidden = parent.hidden || hidesElement(name, get) || css === true;
      frame.unclear =
        parent.unclear ||
        css === "unclear" ||
        inlineHiding(get("style")) === "unclear" ||
        (Object.hasOwn(t.attrs, "style") && hasUnknownReference(t.attrs.style));
    };
    if (!open.top.shadow) registerId(t.attrs);
    if (name === "html" || name === "body") {
      applyHiding(root, root);
      return;
    }
    if (name === "head") return;

    open.beforeStart(name);
    const parent = open.top;
    const frame = { ...parent, name };
    if (name === "svg" || name === "math") frame.foreign = true;
    if (frame.foreign || (SKIPPED.has(name) && !WIDGETS.has(name))) frame.skip = true;
    if (name === "template") frame.shadow = true; // Declarative Shadow DOM: inert templates never get here
    if (NO_METADATA.has(name)) frame.metadata = false;
    if (name === "base") {
      // The first one with an address counts, also in content that is not shown.
      if (frame.metadata && page.baseHref === undefined && Object.hasOwn(t.attrs, "href")) {
        page.baseHref = get("href");
        page.baseEnd = t.next;
        page.hasUnknownBase = hasUnknownReference(t.attrs.href);
      }
      return;
    }
    if (!frame.skip) {
      applyHiding(frame, parent);
      onElement(name, get, parent, frame, t);
    }
    if (VOID_ELEMENTS.has(name) || (frame.foreign && t.selfClosing)) return;
    open.stack.push(frame);
    if (open.stack.length > MAX_DEPTH) throw new Limit("too_deep");
  };

  const onElement = (name, get, parent, frame, token) => {
    const { attrs } = token;
    if (BLOCK.has(name) || name === "br" || controlRole(name) !== null) for (const sink of parent.sinks) feed(sink, " ");
    const collect = () => {
      const sink = makeSink();
      frame.sinks = [...frame.sinks, sink];
      return sink;
    };

    if (HEADINGS.has(name)) {
      if (current && !current.heading) current.heading = collect();
      return;
    }
    switch (name) {
      case "form": {
        if (page.forms.length === MAX_FORMS) throw new Limit("too_many_forms");
        const form = {
          get, hidden: frame.hidden, unclear: frame.unclear, shadow: frame.shadow, nested: false, controls: [], heading: null, legend: null,
          flaw: hasUnknownAttribute(attrs, FORM_ATTRS) ? "ambiguous_character_reference" : null, token, endToken: null,
        };
        page.forms.push(form);
        if (form.shadow) return; // reported, but not read
        // A browser ignores a form inside a form, but its end tag ends the outer one.
        if (current) current.nested = form.nested = true;
        else current = form;
        if (get("id")) page.ids.get(get("id")).forms.push(form);
        return;
      }
      case "fieldset":
        frame.disabled = parent.disabled || get("disabled") !== undefined;
        frame.fieldset = { outerDisabled: parent.disabled, legend: null };
        return;
      case "legend":
        // Controls in a fieldset's first legend stay enabled.
        if (parent.name === "fieldset" && !parent.fieldset.legend) {
          frame.disabled = parent.fieldset.outerDisabled;
          parent.fieldset.legend = collect();
          if (current) current.legend ??= parent.fieldset.legend;
        }
        return;
      case "label":
        frame.label = { target: get("for"), sink: collect(), control: null };
        page.labels.push(frame.label);
        return;
      case "datalist":
        // A browser neither shows, checks nor sends the controls in it.
        frame.sinks = [];
        frame.datalist = true;
        frame.select = null;
        return;
      case "optgroup":
        frame.group = { label: display(get("label") ?? "") || null, disabled: get("disabled") !== undefined };
        return;
      case "option":
        if (!frame.select) return;
        if (frame.select.options.length > MAX_OPTIONS) throw new Limit("too_many_options");
        if (frame.unclear) frame.select.unclear = true;
        if (hasUnknownAttribute(attrs, ["value"])) frame.select.isUnknown = true;
        frame.sinks = [makeSink(true)];
        frame.select.options.push({
          value: get("value"),
          sink: frame.sinks[0],
          label: get("label"),
          disabled: get("disabled") !== undefined || Boolean(frame.group?.disabled),
          hidden: frame.hidden && !frame.select.hidden,
          selected: get("selected") !== undefined,
          group: frame.group?.label ?? null,
        });
        return;
    }

    const role = controlRole(name, get("type"));
    if (role === null || frame.datalist) return;
    if (frame.select) {
      // A browser closes the select here, so what belongs to what is unclear.
      // A <button> is only the select's own face.
      if (name !== "button" && current) current.flaw = "malformed_form";
      return;
    }
    if (page.controls.length === MAX_CONTROLS) throw new Limit("too_many_controls");
    const type = asciiLower(get("type") ?? "");
    const control = {
      token,
      role,
      type: name === "input" ? (INPUT_TYPES.has(type) ? type : "text") : name,
      get,
      name: get("name") ?? "",
      hidden: frame.hidden,
      unclear: frame.unclear,
      isUnknown: hasUnknownAttribute(attrs, CONTROL_ATTRS),
      hasUnknownOwner: hasUnknownAttribute(attrs, ["form"]),
      disabled: parent.disabled || get("disabled") !== undefined,
      owner: frame.shadow ? null : current,
      detached: frame.shadow,
      label: null,
      sink: null,
      options: [],
      legend: parent.fieldset?.legend ?? null,
    };
    page.controls.push(control);
    if (role !== "hidden" && parent.label && !parent.label.control) parent.label.control = control;
    if (name === "select") frame.select = control;
    if (name !== "input") {
      control.sink = makeSink(name === "textarea");
      frame.sinks = name === "select" ? [] : [control.sink];
    }
    frame.label = null;
  };

  // A page may leave these tags out, and has the elements all the same.
  for (const name of ["html", "body"]) if (!tokens.some(t => t.kind === "tag" && t.name === name && !t.end)) onStart({ name, attrs: {} });
  let inertTemplateDepth = 0;
  for (const t of tokens) {
    if (t.inert) {
      // An inert <template> element itself still lives in the document tree and owns its id;
      // only its descendants are inert.
      if (t.kind === "tag" && t.name === "template") {
        if (!t.end) {
          if (inertTemplateDepth === 0 && !open.top.shadow) registerId(t.attrs);
          inertTemplateDepth++;
        } else if (inertTemplateDepth > 0) {
          inertTemplateDepth--;
        }
      }
      continue;
    }
    const { top } = open;
    if (t.kind === "text") {
      if (top.skip || top.sinks.length === 0 || t.text === "") continue;
      const text = decodeEntities(t.text);
      for (const sink of top.sinks) {
        if (sink.exact) {
          sink.unreadable ||= hasUnknownReference(t.text);
          feed(sink, decodeText(t.text));
        } else if (!top.hidden) feed(sink, text);
      }
    } else if (t.kind === "script" || t.kind === "style" || t.kind === "link") {
      if (!top.shadow) registerId(t.attrs);
    } else if (t.kind === "tag" && !t.end) {
      onStart(t);
    } else if (t.kind === "tag") {
      if (BLOCK.has(t.name)) for (const sink of top.sinks) if (!sink.exact) feed(sink, " ");
      if (t.name === "form") {
        // Elements left open inside a form stay open, so a stray </form> never ends a hidden <div>.
        const k = open.stack.findLastIndex(frame => frame.name === "form");
        if (!top.shadow && !top.skip) {
          if (current) current.endToken = t;
          current = null;
        }
        if (k > 0) open.stack.splice(k, 1);
      } else open.end(t.name);
    }
  }
  return page;
}

/** Give controls to their forms and labels to their controls. */
function associate(page) {
  const byId = new Map();
  for (const control of page.controls) {
    const id = control.get("id");
    if (id && !control.detached && !byId.has(id)) byId.set(id, control);
    const named = control.get("form");
    if (named === undefined) {
      control.owner?.controls.push(control);
      continue;
    }
    if (control.hasUnknownOwner && !control.detached) {
      page.hasUnknownOwner = true;
      continue;
    }
    // A form attribute overrides nesting, and may name a form that comes later.
    const target = control.detached || named === "" ? undefined : page.ids.get(named);
    if (!target) continue;
    if (target.count > 1 || (page.hasUnknownId && target.forms.length > 0)) {
      for (const form of [...target.forms, control.owner]) if (form) form.flaw ??= "ambiguous_form_ownership";
    } else target.forms[0]?.controls.push(control);
  }
  if (page.hasUnknownOwner) for (const form of page.forms) form.flaw ??= "ambiguous_character_reference"; // it may belong to any
  for (const label of page.labels) {
    const control = label.target === undefined ? label.control : byId.get(label.target);
    if (!control) continue;
    const text = display(label.sink.text);
    if (text) control.label = control.label ? `${control.label} ${text}` : text;
  }
}

const labelOf = control =>
  control.label || display(control.get("aria-label") ?? "") || display(control.get("placeholder") ?? "") || null;

// ---------------------------------------------------------------------------
// Sensitive fields

const SENSITIVE_PART =
  /csrf|xsrf|token|nonce|secret(?!ar)|passw|passphrase|passcode|pwd|api_?key|access_?key|private_?key|auth_?(?:key|code|entic)|credential|jwt|bearer|credit_?card|card_?num|sess_?id|session_?id|requestverification/;
const SENSITIVE_WORD = /(?:^|_)(?:auth|oauth\d?|authorization|session|sess|sid|ssn|cvv\d?|cvc\d?|otp|pin|pass)(?:_|$)/;
const SENSITIVE_AUTOCOMPLETE = /(?:^|\s)(?:cc-[a-z-]+|(?:current|new)-password|one-time-code)(?:\s|$)/i;

/** A field name in snake_case, so that ownerEmail, owner-email and owner_email are one. */
const toSnakeCase = name =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");

function isSensitive(control) {
  if (control.type === "password" || SENSITIVE_AUTOCOMPLETE.test(control.get("autocomplete") ?? "")) return true;
  const name = toSnakeCase(control.name.slice(0, MAX_VALUE));
  return SENSITIVE_PART.test(name) || SENSITIVE_PART.test(name.replaceAll("_", "")) || SENSITIVE_WORD.test(name);
}

// ---------------------------------------------------------------------------
// Endpoints

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const UNKNOWN = "https://origin.invalid"; // stands for a page whose URL is not known

function parseUrl(value, base) {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}
const isWeb = url => url.protocol === "https:" || url.protocol === "http:";
const isAsciiSpace = c => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/** `s` without outer ASCII whitespace, in linear time. */
function trimAscii(s) {
  let from = 0;
  let to = s.length;
  while (from < to && isAsciiSpace(s.charCodeAt(from))) from++;
  while (to > from && isAsciiSpace(s.charCodeAt(to - 1))) to--;
  return s.slice(from, to);
}

/** Whether an address uses http: somewhere it could be read or changed on the way. */
const isInsecure = ({ protocol, hostname }) =>
  protocol === "http:" && hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]" && !hostname.endsWith(".localhost");

/** How the page's addresses are resolved and which ones are approved. */
function addressing(options, baseHref) {
  const given = options?.url;
  let url = given === undefined || given === null ? null : parseUrl(String(given));
  if (url && (!isWeb(url) || url.username !== "" || url.password !== "")) url = null;
  const document = url ?? new URL(`${UNKNOWN}/`);
  let base = document;
  if (baseHref !== undefined) {
    // As in a browser, an unreadable, data: or javascript: base is ignored. Any
    // other one applies, and the endpoint checks refuse what it leads to.
    const declared = parseUrl(trimAscii(baseHref), document);
    if (declared && declared.protocol !== "data:" && declared.protocol !== "javascript:") base = declared;
  }
  const allowed = new Set();
  for (const origin of Array.isArray(options?.allowedOrigins) ? options.allowedOrigins.slice(0, MAX_ORIGINS) : []) {
    const parsed = typeof origin === "string" ? parseUrl(origin) : null;
    if (parsed?.protocol === "https:") allowed.add(parsed.origin);
  }
  return { known: url !== null, document, base, allowed };
}

/** Where a GET submission goes, without the query it replaces: `{ endpoint, reason }`, reason null when approved. */
function resolveEndpoint(raw, { known, document, base, allowed }) {
  const shown = url => (known || url.origin !== document.origin ? url.origin : "") + url.pathname;
  const refuse = (reason, url = null) => ({ endpoint: url && isWeb(url) ? shown(url) : null, reason });
  const action = trimAscii(raw ?? "");
  if (action === "") return refuse("missing_action", known ? document : null);
  if (action.length > MAX_VALUE || CONTROL_CHARS.test(action)) return refuse("invalid_action");
  if (action[0] === "#") return refuse("inert_action", known ? document : null); // a placeholder for script
  const url = parseUrl(action, base);
  if (!url) return refuse("invalid_action");
  if (!isWeb(url)) return refuse("unsafe_action_scheme");
  if (url.username !== "" || url.password !== "") return refuse("credentialed_action", url);
  if (!known && url.origin === document.origin) {
    if (action[0] !== "/" || action[1] === "/" || action.includes("\\")) return refuse("unresolved_action");
  } else if (url.origin !== document.origin) {
    if (url.protocol === "http:" && document.protocol === "https:") return refuse("insecure_action", url);
    if (!allowed.has(url.origin)) return refuse("cross_origin_action", url);
  }
  if (isInsecure(document) || isInsecure(url)) return refuse("insecure_action", url);
  // What is checked must be what is written: "/a/..//host/path" ends up as "//host/path", another site.
  const endpoint = shown(url);
  const written = /^(?:https?:\/\/|\/(?!\/))[^\\]*$/.test(endpoint) ? parseUrl(endpoint, document) : null;
  if (written?.origin !== url.origin || written.pathname !== url.pathname) return refuse("unresolved_action");
  return { endpoint, reason: null };
}

// ---------------------------------------------------------------------------
// Fields

/** Thrown with the reason code when a form cannot be described exactly. */
class Refusal extends Limit {}

const exact = value => {
  if (value === null || value.length > MAX_VALUE) throw new Refusal("limit_exceeded");
  return value;
};
const optionText = option => trimAscii(exact(exactText(option.sink)).replace(/[\t\n\f\r ]+/g, " "));
const optionValue = option => exact(option.value ?? optionText(option));

/** The values a <select> submits when it is left alone. */
function selectedValues(select) {
  const multiple = select.get("multiple") !== undefined;
  const selected = select.options.filter(option => option.selected);
  if (multiple) return selected.filter(option => !option.disabled).map(optionValue);
  // The last one wins; without any, a drop-down shows its first enabled option.
  const size = Number(select.get("size") ?? 1);
  const shown = selected[selected.length - 1] ?? (size > 1 ? undefined : select.options.find(option => !option.disabled));
  return shown && !shown.disabled ? [optionValue(shown)] : [];
}

const VALID_NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const NUMBER_LIMIT = /^[\w.:+-]{1,32}$/; // min, max and step
const VALID_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/;
const VALID_EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function isValidCalendarDate(s) {
  const m = /^(\d{4,})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function isValidMonth(s) {
  const m = /^(\d{4,})-(0[1-9]|1[0-2])$/.exec(s);
  return m !== null && Number(m[1]) >= 1;
}

function isValidWeek(s) {
  const m = /^(\d{4,})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (year < 1) return false;
  if (week <= 52) return true;
  // ISO 8601 / HTML Standard: a year has 53 weeks iff Jan 1 or Dec 31 is Thursday.
  return new Date(Date.UTC(year, 0, 1)).getUTCDay() === 4 || new Date(Date.UTC(year, 11, 31)).getUTCDay() === 4;
}

function sanitizeInputValue(type, raw) {
  switch (type) {
    case "number":
      return VALID_NUMBER.test(raw) && Number.isFinite(Number(raw)) ? raw : "";
    case "date":
      return isValidCalendarDate(raw) ? raw : "";
    case "month":
      return isValidMonth(raw) ? raw : "";
    case "week":
      return isValidWeek(raw) ? raw : "";
    case "time":
      return VALID_TIME.test(raw) ? raw : "";
    case "datetime-local": {
      const m = /^(\d{4,}-\d{2}-\d{2})[T ](.+)$/.exec(raw);
      return m && isValidCalendarDate(m[1]) && VALID_TIME.test(m[2]) ? raw : "";
    }
    default:
      return raw;
  }
}

function ownValue(control) {
  if (control.type === "textarea") return exact(exactText(control.sink)).replace(/^\n/, "");
  const raw = exact(control.get("value") ?? "");
  return control.role === "hidden" ? raw : sanitizeInputValue(control.type, raw);
}
const isChecked = control => control.get("checked") !== undefined;
const isRequired = control => control.get("required") !== undefined;
const checkValue = control => exact(control.get("value") ?? "on");
const isCheckable = control => control.type === "checkbox" || control.type === "radio";

/** What a control nobody can see submits: its fixed values. */
function fixedValues(control) {
  if (control.role === "hidden") return [ownValue(control)];
  if (isCheckable(control)) return isChecked(control) ? [checkValue(control)] : [];
  if (control.type === "select") return selectedValues(control);
  const value = ownValue(control);
  return value === "" ? [] : [value]; // an empty one may be a trap for bots: not offered
}

function isHiddenValueValid(control, value) {
  if (value === "") return false;
  for (const attr of ["pattern", "min", "max", "step", "minlength", "maxlength"]) {
    if (control.get(attr) !== undefined) return false;
  }
  if (control.type === "email") {
    const parts = control.get("multiple") !== undefined ? value.split(",").map(p => p.trim()) : [value.trim()];
    return parts.length > 0 && parts.every(p => VALID_EMAIL.test(p));
  }
  if (control.type === "url") {
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Refuse a form that a browser would not submit, whatever a reader fills in, or
 * whose required control no parameter stands for.
 */
function checkRequired(controls, requiredRadioGroups) {
  const checkedRadios = new Set(controls.filter(c => c.type === "radio" && isChecked(c)).map(c => c.name));
  const isMet = control => {
    if (control.type === "radio") return isChecked(control) || (control.name !== "" && checkedRadios.has(control.name));
    if (control.type === "checkbox") return isChecked(control);
    if (control.type === "select") return selectedValues(control).some(value => value !== "");
    return isHiddenValueValid(control, ownValue(control));
  };
  for (const control of controls) {
    if (control.role !== "field" || control.disabled) continue;
    const req = isRequired(control) || (control.type === "radio" && control.name !== "" && requiredRadioGroups.has(control.name));
    if (!req) continue;
    if (control.hidden && !isMet(control)) throw new Refusal("required_field_hidden");
    if (!control.hidden && control.name === "") throw new Refusal("required_field_unnamed");
  }
}

const withDefaults = (field, values) =>
  field.multiple ? { ...field, defaultValues: values } : { ...field, defaultValue: values[0] ?? null };

/** One submittable field from every enabled control that shares its name. */
function describeField(name, controls, requiredRadioGroups) {
  const kinds = new Set(controls.map(c => (c.role === "hidden" || (c.hidden && c.role === "field") ? "hidden" : c.type)));
  if (kinds.size > 1) throw new Refusal("ambiguous_field");
  const [type] = kinds;
  const [first] = controls;
  const required = controls.some(isRequired) || (type === "radio" && requiredRadioGroups.has(name));
  const field = { name, label: labelOf(first), type, required, multiple: controls.length > 1 };

  if (type === "hidden") {
    const lastRadio = controls.findLast(c => c.type === "radio" && isChecked(c)); // the others lose their check
    const values = controls.filter(c => c.type !== "radio" || c === lastRadio).flatMap(fixedValues);
    if (values.length === 0) return null;
    return withDefaults({ ...field, label: null, required: false, multiple: values.length > 1 }, values);
  }
  if (type === "select") {
    if (controls.length > 1) throw new Refusal("ambiguous_field");
    const options = first.options
      .filter(option => !option.disabled && !option.hidden)
      .map(option => {
        const value = optionValue(option);
        const label = display(option.label || option.sink.text) || value;
        return { value, label, selected: false, group: option.group };
      });
    if (required && !options.some(option => option.value !== "")) throw new Refusal("required_field_unsatisfiable");
    const defaults = selectedValues(first);
    const chosen = new Set(defaults);
    for (const option of options) option.selected = chosen.has(option.value);
    return withDefaults({ ...field, multiple: first.get("multiple") !== undefined, options }, defaults);
  }
  if (isCheckable(first)) {
    const options = controls.map(c => ({ value: checkValue(c), label: labelOf(c) ?? checkValue(c), selected: isChecked(c), group: null }));
    const checked = options.filter(option => option.selected).map(option => option.value);
    if (type === "checkbox" && controls.length === 1) {
      options[0].label = field.label ?? "";
      return withDefaults({ ...field, value: options[0].value, checked: options[0].selected, options }, checked);
    }
    // "Required" holds for each checkbox on its own, which one parameter with several values cannot say.
    if (type === "checkbox" && required) throw new Refusal("ambiguous_required");
    const legend = display(first.legend?.text ?? "") || null;
    const group = { ...field, label: legend, multiple: type === "checkbox", options };
    if (type === "checkbox") return withDefaults(group, checked);
    // Only the last checked radio button of a group stays checked.
    const last = options.findLastIndex(option => option.selected);
    options.forEach((option, i) => (option.selected = i === last));
    return withDefaults(group, checked.slice(-1));
  }
  if (required && !controls.every(isRequired)) throw new Refusal("ambiguous_required");
  if (field.multiple) field.count = controls.length;
  const values = controls.map(ownValue).filter(value => value !== ""); // no value and an empty one are the same state
  for (const key of ["min", "max", "step"]) {
    const limit = first.get(key)?.trim();
    if (first.role === "field" && limit && NUMBER_LIMIT.test(limit)) field[key] = limit;
  }
  return withDefaults(field, values);
}

/** The parameter a named submit button adds, or null. */
function describeSubmit(controls) {
  const usable = controls.filter(c => c.role === "submit" && !c.hidden && !c.disabled);
  const names = new Set(usable.map(c => c.name));
  if (names.size > 1) throw new Refusal("ambiguous_submitter"); // what is sent depends on the button
  const [name] = names;
  if (name === "") return null;
  if (usable.some(c => c.type === "image")) throw new Refusal("ambiguous_submitter"); // sends click coordinates
  const options = [];
  const seen = new Set();
  for (const c of usable) {
    const value = exact(c.get("value") ?? "");
    if (seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: submitText(c) || value, selected: false, group: null });
  }
  const only = options.length === 1;
  options[0].selected = only;
  return { name: exact(name), label: null, type: "submit", required: !only, multiple: false, defaultValue: only ? options[0].value : null, options };
}

const submitText = control =>
  display(control.type === "button" ? control.sink.text : (control.get(control.type === "image" ? "alt" : "value") ?? "")) ||
  display(control.get("aria-label") ?? "") ||
  null;

function describeFields(form) {
  // HTML Standard: a radio button group is required if any radio in the group has `required`, even if disabled.
  const requiredRadioGroups = new Set(
    form.controls.filter(c => c.type === "radio" && c.name !== "" && isRequired(c)).map(c => exact(c.name)),
  );
  checkRequired(form.controls, requiredRadioGroups);
  const groups = new Map();
  for (const control of form.controls) {
    if (control.disabled || control.name === "" || (control.role !== "field" && control.role !== "hidden")) continue;
    const group = groups.get(exact(control.name));
    if (group) group.push(control);
    else groups.set(control.name, [control]);
  }
  const fields = [];
  for (const [name, controls] of groups) {
    const field = describeField(name, controls, requiredRadioGroups);
    if (field) fields.push(field);
  }
  const submit = describeSubmit(form.controls);
  if (submit) {
    if (groups.has(submit.name)) throw new Refusal("ambiguous_field");
    fields.push(submit);
  }
  const options = fields.reduce((n, field) => n + (field.options?.length ?? 0), 0);
  if (fields.length > MAX_FIELDS || options > MAX_OPTIONS) throw new Refusal("limit_exceeded");
  return fields;
}

/** The query's parts: `single` "a=1" and "b={b}", in order, and the names of `repeated` parameters. */
function queryParts(fields) {
  const encodeName = name => String(new URLSearchParams([[name, ""]])).slice(0, -1);
  const isFixed = field => field.type === "hidden" || (field.type === "submit" && field.defaultValue !== null);
  const single = [];
  const repeated = [];
  for (const field of fields) {
    const name = encodeName(field.name);
    if (isFixed(field)) for (const value of field.defaultValues ?? [field.defaultValue]) single.push(String(new URLSearchParams([[field.name, value]])));
    else if (field.multiple) repeated.push(name);
    else single.push(`${name}={${name}}`);
  }
  return { single, repeated };
}

/** "a=1&b={b}{&c*}": fixed values as a browser encodes them, RFC 6570 expressions for the rest. */
function uriTemplate(endpoint, fields) {
  const { single, repeated } = queryParts(fields);
  const query = single.length > 0 ? `?${single.join("&")}` : "";
  return endpoint + query + repeated.map((name, i) => `{${query === "" && i === 0 ? "?" : "&"}${name}*}`).join("");
}

// ---------------------------------------------------------------------------
// Extraction

const toolnameOf = form => /^[\w.-]{1,128}$/.exec(form.get("toolname")?.trim() ?? "")?.[0] ?? null;

function titleOf(form, endpoint, publicLabelOnly = false) {
  const submit = form.controls.find(c => c.role === "submit" && !c.hidden && !c.disabled);
  return (
    display(form.get("aria-label") ?? "", 120) ||
    display(form.legend?.text ?? "", 120) ||
    display(form.heading?.text ?? "", 120) ||
    display((submit && (!publicLabelOnly || submit.type === "button") && submitText(submit)) || "", 120) ||
    (publicLabelOnly && "Form") ||
    toolnameOf(form) ||
    display(endpoint ?? "Form", 120)
  );
}

/** The first reason a form is not an executable action, or null. */
function refusalOf(form, method, address) {
  const { controls } = form;
  if (form.shadow) return "shadow_dom_form";
  if (form.hidden) return "form_hidden";
  if (form.unclear) return "form_visibility_unclear";
  if (form.nested) return "nested_form";
  if (form.flaw) return form.flaw;
  if (controls.some(c => c.isUnknown)) return "ambiguous_character_reference";
  if (method !== "GET") return "unsupported_method";
  if (address.reason === "missing_action") return address.reason;
  if (controls.some(isSensitive)) return "sensitive_input";
  if (controls.some(c => c.type === "file")) return "file_input";
  if ((form.get("enctype") ?? "").trim().toLowerCase() === "multipart/form-data") return "unsupported_enctype";
  const overrides = ["formaction", "formmethod", "formenctype", "formtarget"];
  if (controls.some(c => c.role === "submit" && overrides.some(name => c.get(name) !== undefined))) return "unsupported_submitter_override";
  const problem = address.reason ?? submitProblem(controls);
  if (problem !== null) return problem;
  return controls.some(c => c.unclear && !c.hidden && (c.role === "field" || c.role === "submit")) ? "form_visibility_unclear" : null;
}

/** Where a form is in its page, see extractActions(). */
function placeOf({ token, endToken, controls, get }, baseEnd, addresses, endpoint) {
  const start = token.start ?? null;
  const end = endToken?.next ?? null;
  const isWhole = start !== null && end !== null && controls.every(c => c.token.start > start && c.token.next < end);
  if (!isWhole) return { start, end: null };
  if (baseEnd > end) {
    // A short read ending at </form> would still resolve relative URLs against the document.
    const earlier = resolveEndpoint(get("action"), { ...addresses, base: addresses.document });
    if (earlier.reason !== null || earlier.endpoint !== endpoint) return { start, end, baseEnd };
  }
  return { start, end };
}

/** Tell a caller's `onEntry` where each action is. Its errors change nothing. */
function reportEntries(onEntry, entries) {
  for (const { action, place } of entries) {
    try {
      onEntry(action, place);
    } catch {
      // The actions are the result; this only says where they are.
    }
  }
}

/**
 * extractActions() for a page that is already tokenized. `tokens` are
 * inspectHtml()'s, of which comments may be left out. For `options.onEntry` tag
 * tokens need the `start` and `next` that inspectHtml() gives `onSpan` right after
 * each token; without them no place is known. `timer` is optimize()'s
 * alone, and measures how long the page's <style> elements take to read.
 */
export function extractActionsFromTokens(tokens, options, timer = null) {
  const actions = [];
  const rejected = [];
  const entries = typeof options?.onEntry === "function" ? [] : null; // where each action is, only when asked for
  const result = reason => ({ actions, rejected, reason });
  try {
    if (!tokens.some(t => t.kind === "tag" && t.name === "form" && !t.inert)) return result("ok");
    if (tokens.length > MAX_TOKENS && tokens.filter(t => t.kind !== "comment").length > MAX_TOKENS) return result("too_many_tokens");
    const byStyles = timer === null ? cssHiding(tokens) : timer.run("css", () => cssHiding(tokens));
    const byCaller = typeof options?.isHidden === "function" ? options.isHidden : () => false;
    const isHidden = (name, attrs) => {
      const states = [byStyles(name, attrs), byCaller(name, attrs)];
      return states.includes(true) || (states.some(Boolean) && "unclear");
    };
    const page = readForms(tokens, isHidden);
    associate(page);
    if (page.hasUnknownBase) for (const form of page.forms) form.flaw ??= "ambiguous_character_reference";
    const addresses = addressing(options, page.baseHref);
    for (const form of page.forms) {
      const method = (form.get("method") ?? "").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 16) || "GET";
      const address = resolveEndpoint(form.get("action"), addresses);
      const { endpoint } = address;
      const toolname = toolnameOf(form);
      let reason = refusalOf(form, method, address);
      if (reason === null && actions.length === MAX_ACTIONS) reason = "too_many_actions";
      if (reason === null) {
        try {
          const fields = describeFields(form);
          const title = titleOf(form, endpoint);
          const description = display(form.get("tooldescription") ?? "", MAX_DESCRIPTION) || null;
          const action = { title, toolname, description, method, endpoint, uriTemplate: uriTemplate(endpoint, fields), fields };
          actions.push(action);
          entries?.push({ action, place: placeOf(form, page.baseEnd, addresses, endpoint) });
          continue;
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
          ({ reason } = error);
        }
      }
      // An omission notice may quote this name. Never use an endpoint, an
      // input's value or a machine tool name in place of a public label.
      const title = titleOf(form, null, true);
      rejected.push({ reason, title, toolname, method, endpoint, visible: !form.hidden });
    }
    if (entries !== null) reportEntries(options.onEntry, entries);
    return result("ok");
  } catch (error) {
    actions.length = rejected.length = 0;
    return result(error instanceof Limit ? error.reason : "extraction_error");
  }
}

/** A page's tokens but its comments, inspectHtml()'s reason, and whether there were too many tokens to keep. */
function readTokens(html, maxBytes, withPlaces = false) {
  const tokens = [];
  let overflow = false;
  const { reason } = inspectHtml(html, {
    maxBytes: maxBytes ?? DEFAULT_MAX_BYTES,
    minTextLength: 1,
    onToken(t) {
      if (t.kind === "comment") return;
      if (tokens.length < MAX_TOKENS) tokens.push(t);
      else overflow = true;
    },
    // It follows the token of the same tag.
    ...(withPlaces && {
      onSpan({ start, next }) {
        if (!overflow) Object.assign(tokens[tokens.length - 1], { start, next });
      },
    }),
  });
  return { tokens, reason, overflow };
}

/**
 * The forms on a page a reader can submit without JavaScript, and why the others
 * cannot be. Never throws.
 *
 * `actions` are visible forms with an explicit http(s) `action`, the GET method, an
 * enabled native submit control, no credentials, files or tokens, and an approved
 * endpoint: https: on the page's own origin or one in `allowedOrigins`, or http:
 * on the origin of a page that is on localhost, 127.0.0.1 or [::1]. Each has `title`, `toolname`,
 * `description`, `method`, `endpoint` (without a query, which a GET submission
 * replaces), `uriTemplate` and `fields`. A field has `name`, `label`, `type`,
 * `required`, `multiple`, `defaultValue` (or `defaultValues` when `multiple`), and
 * where they apply `options`, `count` (how many text controls share the name; all
 * or none of them are required), `min`, `max` and `step`.
 *
 * `rejected` lists every other rendered form with a `reason` code. Forms in inert
 * templates, <noscript> and <svg> are not listed at all.
 *
 * `reason` is "ok", or why nothing was read: "empty_body", "too_large",
 * "nul_byte", "malformed_html", "streamed_suspense", "too_many_tokens",
 * "too_deep", "too_many_forms", "too_many_controls", "too_many_options",
 * "too_many_css_rules" or "extraction_error". Both lists are then empty.
 *
 * A form the page's own <style> elements hide is rejected as "form_hidden", and one
 * they might hide, such as in a media query, as "form_visibility_unclear". Give it
 * the original page: optimizeHtml() removes those elements. Without `url`, only
 * root-relative actions are resolved. `isHidden(name, attrs)` may report elements
 * hidden by something this module does not read, such as an external stylesheet,
 * with true or "unclear"; `attrs` holds the raw attribute values.
 *
 * `onEntry(action, { start, end, baseEnd })` is called for each of `actions`, in their order,
 * so that html.slice(start, end) is its <form> element. `end` is null when that is
 * not the whole form: it is never closed, or a control elsewhere belongs to it.
 * `baseEnd` is present only when a later <base> changes the endpoint.
 * @param {string} html
 * @param {{ url?: string | URL | null, allowedOrigins?: string[], maxBytes?: number, isHidden?: (name: string, attrs: Record<string, string>) => boolean | "unclear", onEntry?: (action: object, place: { start: number, end: number | null, baseEnd?: number }) => void }} [options]
 */
export function extractActions(html, options) {
  return extractActionsWithTimer(html, options, null);
}

/** extractActions() for optimize() alone, with its stage timer or null, see extractActionsFromTokens(). */
export function extractActionsWithTimer(html, options, timer) {
  const fail = reason => ({ actions: [], rejected: [], reason });
  try {
    const { tokens, reason, overflow } = readTokens(html, options?.maxBytes, typeof options?.onEntry === "function");
    if (UNREADABLE.has(reason)) return fail(reason);
    return overflow ? fail("too_many_tokens") : extractActionsFromTokens(tokens, options, timer);
  } catch {
    return fail("extraction_error");
  }
}

// ---------------------------------------------------------------------------
// The "## Actions" section
//
// Names, values and URLs are code spans. A value a code span cannot show as it
// is (empty, with outer spaces, a backtick, pipe, backslash, line break or
// invisible character, or starting with a quote) is written as a JSON string.

const HEADING = "## Actions";
// With declared actions a page has them in a section before its text, wrapped by the
// first two lines, and its own forms in a last section, which the third line announces.
// core/markdown.mjs escapes "<!" in the page's text, so outside a code block only Marque
// writes these lines.
const START_OF_SECTION = "<!-- Start of actions -->";
const END_OF_SECTION = "<!-- End of actions -->";
const OWN_FORMS = "<!-- Forms on this page -->";
// Shared with the CLI's text checks. None of these comments is part of the page's visible text.
export const MARKDOWN_ACTION_MARKERS = Object.freeze({ start: START_OF_SECTION, heading: HEADING, end: END_OF_SECTION, native: OWN_FORMS });
const COLUMNS = ["Parameter", "Label", "Type", "Required", "Default", "Values"];
const TABLE_HEADER = `| ${COLUMNS.join(" | ")} |`;
const TABLE_RULE = `|${" --- |".repeat(COLUMNS.length)}`;
const CHECKBOX_NOTE = "Leave out unchecked checkboxes.";
const ESCAPED = /[`|\u007f-\u00a0\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const NEEDS_JSON = new RegExp(`^$|^["\\s]|\\s$|[\\u0000-\\u001f\\\\\\p{Surrogate}]|${ESCAPED.source}`, "u");

function code(value) {
  if (!NEEDS_JSON.test(value)) return `\`${value}\``;
  return `\`${JSON.stringify(value).replace(ESCAPED, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\``;
}
const uncode = text => (text[0] === '"' ? JSON.parse(text) : text);

const escapeInline = text => text.replace(/[\\`*_[\]<>|~#]|&(?=#?[a-zA-Z0-9]+;)/g, "\\$&");
const unescapeInline = text => text.replace(/\\([!-/:-@[-`{-~])/g, "$1");

/** A way back to the actual page. Never turn a refused form into an action. */
export function renderFormNotice(forms, pageUrl) {
  if (!forms.length) return "";
  const labels = forms.map(({ title }, i) => {
    const name = title === "Form" ? "" : ` (${escapeInline(title)})`;
    return `form ${i + 1}${name}`;
  });
  const page = pageUrl ? `[original HTML page](${pageUrl})` : "original HTML page";
  return `Markdown omits ${labels.join(", ")}. Open the ${page} in a browser to use ${forms.length === 1 ? "it" : "them"}.`;
}

function valuesCell(field) {
  if (!field.options) return "";
  let group = null;
  const single = field.type === "checkbox" && !field.multiple; // its label is the field's
  return field.options
    .map(option => {
      const heading = option.group === group ? "" : `*${escapeInline(option.group ?? "ungrouped")}*: `;
      ({ group } = option);
      const label = single || option.label === "" || option.label === option.value ? "" : `: ${escapeInline(option.label)}`;
      return heading + code(option.value) + label;
    })
    .join(", ");
}

function fieldRow(field) {
  const limits = ["min", "max", "step"].filter(key => field[key] !== undefined).map(key => `${key} ${field[key]}`);
  const repeated = field.multiple ? `, repeated${field.count === undefined ? "" : ` ${field.count} times`}` : "";
  const type = `${field.type}${repeated}${limits.length > 0 ? ` (${limits.join(", ")})` : ""}`;
  const defaults = field.defaultValues ?? (field.defaultValue === null ? [] : [field.defaultValue]);
  const cells = [code(field.name), escapeInline(field.label ?? ""), type, field.required ? "yes" : "no", defaults.map(code).join(", "), valuesCell(field)];
  return `| ${cells.join(" | ")} |`;
}

function renderAction(action) {
  const blocks = [`### ${escapeInline(action.title)}${action.toolname ? ` (${code(action.toolname)})` : ""}`];
  if (action.description) blocks.push(`Description: ${escapeInline(action.description)}`);
  blocks.push(`Endpoint: \`${action.method} ${action.endpoint}\``);
  if (action.fields.length === 0) return blocks.join("\n\n");
  blocks.push(`Query template: \`${action.method} ${action.uriTemplate}\``);
  if (action.fields.some(field => field.type === "checkbox")) blocks.push(CHECKBOX_NOTE);
  blocks.push([TABLE_HEADER, TABLE_RULE, ...action.fields.map(fieldRow)].join("\n"));
  return blocks.join("\n\n");
}

/** Actions as a Markdown section, without a final line break. The same action twice is written once. */
export function renderActions(actions) {
  return [HEADING, ...new Set(actions.map(renderAction))].join("\n\n");
}

/** The section of declared actions that comes before the page's text, wrapped by its start and end lines. */
export const renderLeadingActions = actions => `${START_OF_SECTION}\n\n${renderActions(actions)}\n\n${END_OF_SECTION}`;
/** The section of the page's own forms that ends a page with such a section, with the line that announces it. */
export const renderOwnActions = actions => `${OWN_FORMS}\n\n${renderActions(actions)}`;

const CODE = "`([^`]*)`";
const readCodes = cell => [...cell.matchAll(new RegExp(CODE, "g"))].map(m => uncode(m[1]));
const OPTION = /(?:^|, )(?:\*((?:\\.|[^*\\])*)\*: )?`([^`]*)`(?:: ((?:\\.|[^`*\\])*?))?(?=, [`*]|$)/g;

function readRow(line) {
  const cells = line.slice(2, -2).split(" | ");
  const [name] = readCodes(cells[0]);
  const type = /^([\w-]+)(, repeated(?: (\d{1,4}) times)?)?(?: \((.*)\))?$/.exec(cells[2]);
  if (cells.length !== COLUMNS.length || name === undefined || !type || !/^(?:yes|no)$/.test(cells[3])) throw new Error("malformed row");
  const field = { name, label: unescapeInline(cells[1]) || null, type: type[1], required: cells[3] === "yes", multiple: type[2] !== undefined };
  if (type[3] !== undefined) field.count = Number(type[3]);
  for (const limit of type[4]?.split(", ") ?? []) {
    const [key, value] = limit.split(" ");
    field[key] = value;
  }
  const defaults = readCodes(cells[4]);
  const isChoice = type[1] === "select" || type[1] === "radio" || type[1] === "checkbox" || type[1] === "submit";
  if (isChoice) {
    let group = null;
    const chosen = new Set(defaults);
    field.options = [...cells[5].matchAll(OPTION)].map(([, heading, raw, label]) => {
      if (heading !== undefined) group = heading === "ungrouped" ? null : unescapeInline(heading);
      const value = uncode(raw);
      return { value, label: label === undefined ? value : unescapeInline(label), selected: chosen.has(value), group };
    });
  }
  if (field.type === "checkbox" && !field.multiple) {
    const [option] = field.options;
    Object.assign(option, { label: field.label ?? "" });
    Object.assign(field, { value: option.value, checked: option.selected });
  }
  return withDefaults(field, defaults);
}

/**
 * Where the entries of the page's "## Actions" sections are, as { from, to }. The
 * first is before the page's text: the one right after START_OF_SECTION that
 * END_OF_SECTION ends. Then a second counts only right after OWN_FORMS. Without
 * such a first one it is the last section alone. A heading in a code block is none.
 */
function findSections(markdown) {
  const end = markdown.length;
  let leading = null;
  let own = null;
  let last = null;
  let candidate = -1; // the start of what may turn out to be the leading section
  let isStarted = false; // only blank lines since START_OF_SECTION
  let isAnnounced = false; // only blank lines since OWN_FORMS
  let fence = 0; // the length of the open code fence
  for (let at = 0; at <= end; ) {
    const newline = markdown.indexOf("\n", at);
    const next = newline === -1 ? end : newline;
    const line = markdown.slice(at, next);
    const ticks = line.startsWith("```") ? /^(`+)([^`]*)$/.exec(line) : null;
    if (fence > 0) {
      if (ticks && ticks[1].length >= fence && ticks[2].trim() === "") fence = 0;
    } else {
      if (ticks) {
        fence = ticks[1].length;
        candidate = -1; // no section has code blocks
      } else if (line === HEADING) {
        last = { from: Math.min(next + 1, end), to: end };
        if (isAnnounced) own = last;
        candidate = isStarted ? last.from : -1;
      } else if (line === END_OF_SECTION && candidate !== -1) {
        leading ??= { from: candidate, to: at };
        candidate = -1;
      }
      isStarted = line === START_OF_SECTION || (isStarted && line === "");
      isAnnounced = line === OWN_FORMS || (isAnnounced && line === "");
    }
    at = next + 1;
  }
  return (leading === null ? [last] : [leading, own]).filter(section => section !== null);
}

/**
 * The actions in the "## Actions" sections of a Markdown page, in the shape
 * extractActions() returns. When the page has declared actions, those are the section
 * Marque puts before the page's text and the one it adds for the page's own forms, else
 * only the last section. An entry that cannot be read
 * is left out, so a damaged one never passes for the original. `uriTemplate` is null
 * when the entry has fields but no query template, or one for another method. Never throws.
 *
 * `options.onEntry(action, { start, end })` is called for each of them, in their order:
 * markdown.slice(start, end) is the entry from its "### " to its last character.
 * @param {string} markdown
 * @param {{ onEntry?: (action: object, place: { start: number, end: number }) => void }} [options]
 */
export function parseMarkdownActions(markdown, options) {
  const found = [];
  const places = (typeof markdown === "string" ? findSections(markdown) : []).flatMap(section => {
    const starts = [...markdown.slice(section.from, section.to).matchAll(/^### /gm)].map(match => section.from + match.index);
    return starts.map((start, i) => ({ start, end: starts[i + 1] ?? section.to }));
  });
  for (const place of places) {
    while (markdown[place.end - 1] === "\n") place.end--;
    try {
      const [heading, ...rest] = markdown.slice(place.start + "### ".length, place.end).split("\n");
      const [, title, tool] = /^(.*?)(?: \(`([^`]*)`\))?$/.exec(heading);
      const metadata = new Map();
      const table = [];
      for (const line of rest) {
        const [, name, value] = /^(Description|Endpoint|Query template): (.*)$/.exec(line) ?? [];
        if (name !== undefined && !metadata.has(name)) metadata.set(name, value);
        else if (line.startsWith("| ")) table.push(line);
        else if (line !== "" && line !== CHECKBOX_NOTE) throw new Error("unexpected line");
      }
      const [, method, endpoint] = /^`([A-Z]+) (\S+)`$/.exec(metadata.get("Endpoint"));
      const template = /^`([A-Z]+) (\S+)`$/.exec(metadata.get("Query template") ?? "");
      const description = metadata.get("Description");
      const [header, rule, ...rows] = table;
      if (header !== undefined && (header !== TABLE_HEADER || rule !== TABLE_RULE)) throw new Error("unexpected table");
      let uriTemplate = null;
      if (template) uriTemplate = template[1] === method ? template[2] : null;
      else if (rows.length === 0 && !metadata.has("Query template")) uriTemplate = endpoint; // nothing to fill in
      const action = {
        title: unescapeInline(title),
        toolname: tool === undefined ? null : uncode(tool),
        description: description === undefined ? null : unescapeInline(description),
        method,
        endpoint,
        uriTemplate,
        fields: rows.map(readRow),
      };
      found.push({ action, place });
    } catch {
      // Not an entry renderAction() wrote.
    }
  }
  if (typeof options?.onEntry === "function") reportEntries(options.onEntry, found);
  return found.map(({ action }) => action);
}

// ---------------------------------------------------------------------------
// Contracts

/**
 * What an action must keep wherever it is described: its tool name, the method,
 * the endpoint, its fields and its query template. Of a field that is the name,
 * whether it is required, whether and how often it is repeated, and its values:
 * the allowed ones, or for a hidden field the fixed ones in order, with every
 * repetition. `template` lists the query's parts, or is null unless the template
 * says exactly what the method, endpoint and fields say. Labels and the order of
 * fields are not part of the contract.
 */
export function normalizeActionContract(action) {
  const { toolname, method, endpoint } = action;
  const fields = action.fields.map(field => {
    const fixed = field.type === "hidden";
    const values = fixed ? (field.defaultValues ?? [field.defaultValue]) : (field.options?.map(option => option.value).sort() ?? null);
    return { name: field.name, required: field.required, multiple: field.multiple, count: field.count ?? null, fixed, values };
  });
  const { single, repeated } = queryParts(action.fields);
  const template = action.uriTemplate === uriTemplate(endpoint, action.fields) ? [...single, ...repeated.map(name => `${name}*`)].sort() : null;
  return { toolname, method, endpoint, template, fields: fields.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
}

/**
 * The first difference between two actions' contracts as a reason code, or null:
 * "method_changed", "endpoint_changed", "field_dropped", "field_added",
 * "required_changed", "repeated_changed", "values_changed", "toolname_changed" or
 * "template_changed", also for a template that is missing or contradicts the fields.
 */
export function compareActionContracts(expected, actual) {
  const a = normalizeActionContract(expected);
  const b = normalizeActionContract(actual);
  if (a.method !== b.method) return "method_changed";
  if (a.endpoint !== b.endpoint) return "endpoint_changed";
  const kept = new Map(b.fields.map(field => [field.name, field]));
  if (a.fields.some(field => !kept.has(field.name))) return "field_dropped";
  if (a.fields.length !== b.fields.length) return "field_added";
  for (const field of a.fields) {
    const other = kept.get(field.name);
    if (field.required !== other.required) return "required_changed";
    if (field.multiple !== other.multiple || field.count !== other.count) return "repeated_changed";
    if (field.fixed !== other.fixed || JSON.stringify(field.values) !== JSON.stringify(other.values)) return "values_changed";
  }
  if (a.toolname !== b.toolname) return "toolname_changed";
  return a.template === null || JSON.stringify(a.template) !== JSON.stringify(b.template) ? "template_changed" : null;
}

// ---------------------------------------------------------------------------
// Declared actions: configuration
//
// A site's operator may list actions that its pages offer only through script.
// They are written into compact HTML as plain GET forms and into Markdown as
// entries of the "## Actions" section, always with the same contract. Whatever
// cannot be done safely leaves the page as it is without them, with a reason.

const MAX_DECLARED_ACTIONS = 64;
const MAX_DECLARED_ACTIONS_PER_PATH = 8;
const MAX_DECLARED_FIELDS = 20;
const MAX_DECLARED_OPTIONS = 50; // per field
const MAX_DECLARED_OPTIONS_PER_ACTION = 100;
const MAX_DECLARED_BYTES = 65_536; // all normalized actions, as JSON

const ACTION_KEYS = new Set(["path", "title", "description", "endpoint", "fields", "submit"]);
const OPTION_KEYS = new Set(["value", "label"]);
const FIELD_KEYS = new Map(
  Object.entries({ select: ["options", "default"], number: ["min", "max", "step", "default"], checkbox: ["value", "checked"] }).map(
    ([type, keys]) => [type, new Set(["name", "label", "type", "required", ...keys])],
  ),
);
const ANY_FIELD_KEY = new Set([...FIELD_KEYS.values()].flatMap(keys => [...keys]));
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f]|\p{Bidi_Control}|\p{Surrogate}/u;
const DOT_SEGMENT = /\/\.\.?(?:\/|$)/;
const DECLARED_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Names, in snake_case, that ask for an email address or a phone number. Not emailSeats or phoneLines. The page's own forms may have them. */
const DECLARED_CONTACT_NAME =
  /(?:^|_)(?:e_?mail(?:_address)?|(?:tele|cell_?|mobile_?)?phone(?:_num(?:ber)?)?|mobile(?:_num(?:ber)?)?|tel(?:_num(?:ber)?)?)$/;
const DECLARED_ENDPOINT = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/;

/** What prepareActions() returned, with its actions by path. Private, so that no other object can pass for one. */
const PREPARED = new WeakMap();

/** A configuration error. Its message has positions and field names, never a configured value. */
class Invalid extends Error {}
const refuse = (where, problem) => {
  throw new Invalid(`${where} ${problem}`);
};

/** The own values of a plain data object without other keys than `allowed`. Never runs a getter. */
function readRecord(value, where, allowed) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse(where, "must be an object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) refuse(where, "must be a plain object");
  const record = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) refuse(where, "has an unknown key");
    record[key] = readOwn(value, key, where);
  }
  return record;
}
function readOwn(value, key, where) {
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (!property?.enumerable || !Object.hasOwn(property, "value")) refuse(where, "must hold plain data only");
  return property.value;
}
function readList(value, where, min, max) {
  if (!Array.isArray(value)) refuse(where, "must be an array");
  const { length } = value;
  if (length < min || length > max) refuse(where, `must have ${min} to ${max} entries`);
  if (Reflect.ownKeys(value).length !== length + 1) refuse(where, "must hold plain data only");
  return Array.from({ length }, (_, i) => readOwn(value, String(i), where));
}
function readString(value, where, max, normalize = s => s) {
  if (typeof value !== "string") refuse(where, "must be a string");
  if (UNSAFE_TEXT.test(value)) refuse(where, "must not have control, bidirectional or malformed characters");
  const text = normalize(value);
  if (text.length === 0 || text.length > max) refuse(where, `must have 1 to ${max} characters`);
  return text;
}
/** Text for display, without extra spaces. */
const readLine = (value, where, max) => readString(value, where, max, squash);
function readFlag(value, where) {
  if (value !== undefined && typeof value !== "boolean") refuse(where, "must be true or false");
  return value ?? false;
}
function readNumber(value, where) {
  if (typeof value !== "number" || !Number.isFinite(value)) refuse(where, "must be a finite number");
  const number = value === 0 ? 0 : value; // no -0
  if (!VALID_NUMBER.test(String(number)) || !NUMBER_LIMIT.test(String(number))) refuse(where, "is not a number a form can hold");
  return number;
}

/** Whether a browser accepts `value` as a whole number of steps above `min`, in exact decimal arithmetic. */
function isOnStep(value, min, step) {
  const parts = [value, min, step].map(number => {
    const [, sign, whole, fraction = "", exponent = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(number));
    return { digits: BigInt(sign + whole + fraction), exponent: Number(exponent) - fraction.length };
  });
  const scale = Math.min(...parts.map(part => part.exponent));
  const [v, m, s] = parts.map(part => part.digits * 10n ** BigInt(part.exponent - scale));
  return (v - m) % s === 0n;
}

function readField(raw, where) {
  const field = readRecord(raw, where, ANY_FIELD_KEY);
  const { type } = field;
  if (typeof type !== "string" || !FIELD_KEYS.has(type)) refuse(`${where}.type`, 'must be "select", "number" or "checkbox"');
  if (Object.keys(field).some(key => !FIELD_KEYS.get(type).has(key))) refuse(where, "has a key that its type does not allow");
  const { name } = field;
  if (typeof name !== "string" || !DECLARED_NAME.test(name)) refuse(`${where}.name`, "must be a letter and up to 63 letters, digits, _ or -");
  if (isSensitive({ type: "text", name, get: () => undefined })) refuse(`${where}.name`, "suggests a credential or token");
  if (DECLARED_CONTACT_NAME.test(toSnakeCase(name))) refuse(`${where}.name`, "suggests personal contact details");
  const common = { name, label: readLine(field.label, `${where}.label`, 120), type, required: readFlag(field.required, `${where}.required`) };

  if (type === "select") {
    const seen = new Set();
    const options = readList(field.options, `${where}.options`, 1, MAX_DECLARED_OPTIONS).map((entry, i) => {
      const at = `${where}.options[${i}]`;
      const option = readRecord(entry, at, OPTION_KEYS);
      const value = readString(option.value, `${at}.value`, 120);
      if (seen.has(value)) refuse(`${at}.value`, "is a duplicate");
      seen.add(value);
      return { value, label: readLine(option.label, `${at}.label`, 120) };
    });
    if (field.default === undefined) return { ...common, options };
    if (typeof field.default !== "string" || !seen.has(field.default)) refuse(`${where}.default`, "must be the value of one of the options");
    return { ...common, options, default: field.default };
  }
  if (type === "checkbox") {
    const value = field.value === undefined ? "true" : readString(field.value, `${where}.value`, 64);
    return { ...common, value, checked: readFlag(field.checked, `${where}.checked`) };
  }
  for (const key of ["min", "max", "step", "default"]) if (field[key] !== undefined) common[key] = readNumber(field[key], `${where}.${key}`);
  const { min = -Infinity, max = Infinity, step, default: value } = common;
  if (min > max) refuse(`${where}.min`, "must not be above max");
  if (step !== undefined && step <= 0) refuse(`${where}.step`, "must be above 0");
  if (value !== undefined && (value < min || value > max)) refuse(`${where}.default`, "must be between min and max");
  // As in HTML: steps are 1 by default and count from min. Without min they count from the default itself.
  if (value !== undefined && common.min !== undefined && !isOnStep(value, min, step ?? 1)) refuse(`${where}.default`, "must align with min and step");
  return common;
}

/** An exact path as requests have it: they are compared as a URL writes them, so any other spelling could never match. */
const isExactPath = path =>
  typeof path === "string" && path.length <= 255 && /^\/[^?#\\%\s]*$/.test(path) && !path.includes("//") && !DOT_SEGMENT.test(path) &&
  !UNSAFE_TEXT.test(path) && parseUrl(path, UNKNOWN)?.pathname === path;

function readAction(raw, where) {
  const action = readRecord(raw, where, ACTION_KEYS);
  const path = readString(action.path, `${where}.path`, 255);
  if (!isExactPath(path)) refuse(`${where}.path`, "must be an exact path that starts with /");
  const endpoint = readString(action.endpoint, `${where}.endpoint`, 255);
  if (!DECLARED_ENDPOINT.test(endpoint) || DOT_SEGMENT.test(endpoint)) refuse(`${where}.endpoint`, "must be a plain path on the same site, without a query");
  const title = readLine(action.title, `${where}.title`, 120);
  const description = action.description === undefined ? {} : { description: readLine(action.description, `${where}.description`, 300) };
  const names = new Set();
  let options = 0;
  const fields = readList(action.fields, `${where}.fields`, 1, MAX_DECLARED_FIELDS).map((entry, i) => {
    const field = readField(entry, `${where}.fields[${i}]`);
    if (names.has(field.name)) refuse(`${where}.fields[${i}].name`, "is a duplicate");
    names.add(field.name);
    options += field.options?.length ?? 0;
    if (options > MAX_DECLARED_OPTIONS_PER_ACTION) refuse(where, `must not have more than ${MAX_DECLARED_OPTIONS_PER_ACTION} options`);
    return field;
  });
  const submit = action.submit === undefined ? "Submit" : readLine(action.submit, `${where}.submit`, 80);
  return { path, title, ...description, endpoint, fields, submit };
}

function deepFreeze(value) {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
}

/** No action may lead to a page that is itself rewritten, and with a list of paths every page must be on it. */
function checkPaths(actions, paths, mustContain) {
  actions.forEach((action, i) => {
    if (mustContain && !paths.has(action.path)) refuse(`actions[${i}].path`, "is not an enrolled path");
    if (paths.has(action.endpoint)) refuse(`actions[${i}].endpoint`, "must not be an enrolled page or a page with actions");
  });
}

function prepare(config) {
  const actions = readList(config === undefined ? [] : config, "actions", 0, MAX_DECLARED_ACTIONS).map((raw, i) => readAction(raw, `actions[${i}]`));
  const byPath = new Map();
  actions.forEach((action, i) => {
    const others = byPath.get(action.path) ?? [];
    if (others.some(other => other.endpoint === action.endpoint)) refuse(`actions[${i}].endpoint`, "is a duplicate for its path");
    if (others.length === MAX_DECLARED_ACTIONS_PER_PATH) refuse(`actions[${i}].path`, `must not have more than ${MAX_DECLARED_ACTIONS_PER_PATH} actions`);
    byPath.set(action.path, [...others, action]);
  });
  checkPaths(actions, new Set(byPath.keys()), false);
  if (utf8Bytes(JSON.stringify(actions)) > MAX_DECLARED_BYTES) refuse("actions", "must not be larger than 64 KiB");
  const prepared = deepFreeze({ version: 1, actions, paths: [...byPath.keys()].sort() });
  PREPARED.set(prepared, byPath);
  return prepared;
}

/** Whether `value` was returned by this module's prepareActions(). */
export const isPreparedActions = value => PREPARED.has(value);

/**
 * Check a list of declared actions once, for use in every request. Returns a
 * frozen `{ version: 1, actions, paths }`: the normalized actions, which JSON
 * writes in the same way every time and this function accepts again, and the
 * paths that have any. A list that is prepared already is returned as it is.
 *
 * Throws a TypeError for anything that is not exactly valid. Its message names the
 * entry and the rule, and never repeats a configured value. With `options.paths`,
 * the enrolled paths, every action must be on one of them and lead to none of them.
 * @param {object[] | object} [config]
 * @param {{ paths?: string[] }} [options]
 */
export function prepareActions(config, options) {
  try {
    const prepared = isPreparedActions(config) ? config : prepare(config);
    const paths = options?.paths;
    if (paths !== undefined) {
      if (!Array.isArray(paths) || !paths.every(path => typeof path === "string" && path[0] === "/")) refuse("options.paths", "must be an array of exact paths");
      checkPaths(prepared.actions, new Set(paths), true);
    }
    return prepared;
  } catch (error) {
    throw new TypeError(`Invalid actions: ${error instanceof Invalid ? error.message : "the configuration cannot be read"}`);
  }
}

// ---------------------------------------------------------------------------
// Declared actions: both formats

const utf8Bytes = s => new TextEncoder().encode(s).byteLength;

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHtml(text, asciiOnly) {
  const escaped = text.replace(/[&<>"']/g, c => HTML_ESCAPES[c]);
  return asciiOnly ? escaped.replace(/[^\u0000-\u007f]/gu, c => `&#x${c.codePointAt(0).toString(16)};`) : escaped;
}

const SECTION_START = "<section data-marque-actions><h2>Actions</h2>";
const SECTION_END = "</section>";

function renderControl(field, escape) {
  const name = `name="${escape(field.name)}"`;
  const label = escape(field.label);
  const required = field.required ? " required" : "";
  const initial = field.default ?? field.defaultValue ?? null;
  if (field.type === "checkbox") {
    return `<p><label><input type="checkbox" ${name} value="${escape(field.value)}"${field.checked ? " checked" : ""}${required}> ${label}</label></p>`;
  }
  if (field.type === "number") {
    const limits = ["min", "max", "step"].filter(key => field[key] !== undefined).map(key => ` ${key}="${escape(String(field[key]))}"`);
    const value = initial === null ? "" : ` value="${escape(String(initial))}"`;
    return `<p><label>${label} <input type="number" ${name}${limits.join("")}${value}${required}></label></p>`;
  }
  // Without a default, a disabled choice comes first, or the first option would be sent when nothing is chosen.
  const options = field.options.map(option => `<option value="${escape(option.value)}"${option.value === initial ? " selected" : ""}>${escape(option.label)}</option>`);
  if (initial === null) options.unshift('<option value="" disabled selected>Select</option>');
  return `<p><label>${label} <select ${name}${required}>${options.join("")}</select></label></p>`;
}

const endpointPath = action => action.endpoint[0] === "/" ? action.endpoint : new URL(action.endpoint).pathname;

function renderForm(action, asciiOnly) {
  const escape = text => escapeHtml(text, asciiOnly);
  const endpoint = endpointPath(action);
  const description = action.description ? `<p>${escape(action.description)}</p>` : "";
  const controls = action.fields.map(field => renderControl(field, escape)).join("");
  return (
    `<form method="get" action="${escape(endpoint)}"><h3>${escape(action.title)}</h3>${description}${controls}` +
    `<p><button type="submit">${escape(action.submit ?? "Submit")}</button></p></form>`
  );
}

// Plain text survives readers that discard every form, attribute and link target.
// Keep machine values distinct from their display names. Quote punctuation and
// preserve significant spaces that HTML rendering would otherwise collapse.
function literal(value) {
  if (/^[\p{L}\p{N}._~-]+$/u.test(value)) return value;
  return JSON.stringify(value).replace(/^" +| +"$| {2,}/g, part => part.replaceAll(" ", "\\u0020"));
}

function describeChoice(field) {
  const { name, label, type, required } = field;
  const initial = field.default ?? field.defaultValue;
  const redundant = name.toLowerCase().replace(/_id$/, "") === label.toLowerCase();
  const key = (required ? "required " : "optional ") + name + (redundant ? "" : ` (${label})`);
  if (type === "checkbox") {
    return `${key} = ${literal(field.value)} when checked${required ? "" : ", omitted otherwise"}${field.checked ? " (checked by default)" : ""}`;
  }
  const fallback = initial == null ? "" : ` (default ${literal(String(initial))})`;
  if (type === "select") {
    const choices = field.options.map(({ value, label }) => literal(value) + (value.toLowerCase() === label.toLowerCase() ? "" : ` (${label})`));
    return `${key} = ${choices.join(" or ")}${fallback}`;
  }
  const { min, max, step = 1 } = field;
  const range = min != null ? (max != null ? `${min} to ${max}` : `at least ${min}`) : max != null ? `at most ${max}` : "a number";
  // A number input's steps start at min, then its initial value, then zero.
  const base = min == null ? ` from ${initial ?? 0}` : "";
  return `${key} = ${range} in steps of ${step}${base}${fallback}`;
}

const MAX_ADDRESS_CHOICES = 200; // characters of one field's values in the full address

/** One field as `name={a|b}`, ready for a URL: an encoded value cannot contain a brace or a bar. */
function addressPart({ name, type, options, value, min, max }) {
  if (type === "checkbox") return `${name}=${encodeURIComponent(value)}`;
  if (type === "number") return `${name}={${min == null && max == null ? "number" : `${min ?? ""}..${max ?? ""}`}}`;
  const choices = options.map(option => encodeURIComponent(option.value)).join("|");
  if (options.length === 1) return `${name}=${choices}`;
  return `${name}={${choices.length > MAX_ADDRESS_CHOICES ? name : choices}}`;
}

/**
 * The full address with the accepted values in place. Some clients give their
 * model a summary of the page. It keeps an address but often drops the list of
 * values beside it, so a single example makes the model guess the other values.
 */
function addressText(action, origin, layout) {
  const required = action.fields.filter(field => field.required).map(addressPart).join("&");
  const optional = action.fields.filter(field => !field.required).map((field, i) => `[${required || i > 0 ? "&" : ""}${addressPart(field)}]`).join("");
  const url = `${origin}${endpointPath(action)}?${required}${optional}`;
  if (layout === "url") return optional ? `Optional parts in [ ]: ${url}` : url;
  const how = `one value for each field${optional ? " and optional parts in [ ]" : ""}`;
  return `Full address, with ${how}: ${url}`;
}

// All layouts keep the complete form and the same prose contract. Give each
// one its own marker so that stripping a URL from a full paragraph is a
// mismatch, never mistaken for an intentional fallback.
const LAYOUTS = ["action", "url", "path"];

/** `origin` is needed only for an action as configured, whose endpoint is a path. */
function instructionText(action, layout, origin = new URL(action.endpoint).origin) {
  const prose = `${action.title} via GET ${endpointPath(action)} with ${action.fields.map(describeChoice).join(", ")}.`;
  return layout === "path" ? prose : `${prose} ${addressText(action, origin, layout)}`;
}

function renderInstruction(action, { asciiOnly, origin }, layout) {
  // Some text extractors concatenate adjacent nodes, even across block tags.
  return `\n<p data-marque-${layout}>${escapeHtml(instructionText(action, layout, origin), asciiOnly)}</p>\n`;
}

/**
 * Which injected contracts lack a visible instruction matching the form?
 * Read back the actual text, ignoring attributes, scripts, hidden content and
 * instructions inside forms. Native duplicates need no generated instruction.
 */
export function inconsistentInstructions(tokens, injected, forms) {
  if (!injected.length) return [];
  const lines = new Map();
  let inForm = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "tag" || t.inert) continue;
    if (t.name === "form") inForm = !t.end;
    if (inForm || t.name !== "p" || t.end) continue;
    const markers = LAYOUTS.filter(layout => Object.hasOwn(t.attrs, `data-marque-${layout}`));
    if (markers.length !== 1) continue;
    const text = tokens[i + 1], end = tokens[i + 2];
    if (text?.kind === "text" && text.nonChrome && end?.kind === "tag" && end.end && end.name === "p") {
      const [layout] = markers;
      if (!lines.has(layout)) lines.set(layout, new Set());
      lines.get(layout).add(decodeText(text.text));
    }
  }
  return injected.filter(expected => {
    if (!LAYOUTS.some(layout => lines.get(layout)?.has(instructionText(expected, layout)))) return true;
    return !forms.some(form => {
      if (form.endpoint !== expected.endpoint || compareActionContracts(expected, form) !== null) return false;
      // The general comparison ignores labels, numeric bounds and defaults.
      // The instruction promises all three.
      try { return instructionText(form, "action") === instructionText(expected, "action"); } catch { return false; }
    });
  });
}

/** First declared action missing or changed in a finished HTML or Markdown file. */
export function actionProblem(expected, found) {
  for (const action of expected) {
    const matches = found.filter(candidate => candidate.endpoint === action.endpoint);
    if (!matches.length) return "action_missing";
    const problems = matches.map(candidate => compareActionContracts(action, candidate));
    if (!problems.includes(null)) return problems[0];
  }
  return null;
}

/**
 * Static builders must verify the actual bytes they are about to publish. For
 * injected forms the instructions must still match. For a pre-existing form,
 * only the original with its styles can tell us whether it really was visible.
 */
export function htmlActionProblem({ html, originalHtml, expected, options, snapshot }) {
  const { url, maxBytes } = options;
  const { tokens, reason, overflow } = readTokens(html, maxBytes);
  if (overflow || UNREADABLE.has(reason)) return "action_missing";
  const found = extractActionsFromTokens(tokens, { url }).actions;
  const problem = actionProblem(expected, found);
  if (problem !== null) return problem;

  let injected = expected;
  if (snapshot.skippedDuplicate !== 0 || snapshot.applied !== expected.length) {
    const native = extractActions(originalHtml, { url, maxBytes });
    injected = admitDeclaredActions(selectDeclaredActions(options), native).contracts;
    const added = new Set(injected.map(action => action.endpoint));
    for (const action of expected) {
      if (added.has(action.endpoint)) continue;
      const issue = actionProblem([action], native.actions);
      if (issue === null) continue;
      if (issue !== "action_missing") return issue;
      return native.rejected.find(form => form.visible && form.endpoint === action.endpoint)?.reason ?? issue;
    }
  }
  return inconsistentInstructions(tokens, injected, found).length ? "instruction_mismatch" : null;
}

function renderParts(actions, { asciiOnly, origin, maxAddedBytes = Infinity }) {
  const forms = SECTION_START + actions.map(action => renderForm(action, asciiOnly)).join("") + SECTION_END;
  const formBytes = utf8Bytes(forms);
  if (formBytes >= maxAddedBytes) return null;
  for (const layout of LAYOUTS) {
    const instructions = actions.map(action => renderInstruction(action, { asciiOnly, origin }, layout)).join("");
    const bytesAdded = formBytes + utf8Bytes(instructions);
    if (bytesAdded <= maxAddedBytes) return { forms, instructions, bytesAdded };
  }
  return null;
}

/**
 * Preview both pieces together. On a page the instructions go in the main text.
 * `options.origin` is that of the page's public URL. Contracts have it already.
 */
export function renderDeclaredActionsHtml(actions, options) {
  if (actions.length === 0) return "";
  const parts = renderParts(actions, { asciiOnly: options?.asciiOnly === true, origin: options?.origin, maxAddedBytes: options?.maxAddedBytes });
  return parts ? parts.forms + parts.instructions : "";
}

/** A declared action exactly as extractActions() describes its form. */
function toContract({ title, description, endpoint: path, fields: declared }, url) {
  const fields = declared.map(({ name, label, type, required, options, value, checked, ...rest }) => {
    const field = { name, label, type, required, multiple: false };
    if (type === "checkbox") {
      return { ...field, value, checked, options: [{ value, label, selected: checked, group: null }], defaultValue: checked ? value : null };
    }
    const initial = rest.default ?? null;
    if (type === "select") {
      return { ...field, options: options.map(option => ({ ...option, selected: option.value === initial, group: null })), defaultValue: initial };
    }
    for (const key of ["min", "max", "step"]) if (rest[key] !== undefined) field[key] = String(rest[key]);
    return { ...field, defaultValue: initial === null ? null : String(initial) };
  });
  const endpoint = url.origin + path;
  return deepFreeze({ title, toolname: null, description: description ?? null, method: "GET", endpoint, uriTemplate: uriTemplate(endpoint, fields), fields });
}

/** The contracts of the actions declared for `path`, on the site of the public `url`. */
export const toDeclaredActionContracts = (prepared, path, url) =>
  (PREPARED.get(prepareActions(prepared)).get(path) ?? []).map(action => toContract(action, new URL(String(url))));

/** The page's public URL: `{ url, reason }`. Only an address the operator states is trusted, never a request's. */
function readPublicUrl(value) {
  if (value === undefined || value === null) return { url: null, reason: "missing_public_url" };
  const url = parseUrl(String(value));
  const isPublic =
    url !== null && isWeb(url) && !isInsecure(url) && url.username === "" && url.password === "" && !/(?:^|\.)invalid\.?$/i.test(url.hostname);
  return isPublic ? { url, reason: null } : { url: null, reason: "invalid_public_url" };
}

/**
 * The declared actions of one page: `{ reason, actions, path, url, declared }`, where
 * `actions` is the prepared configuration. `reason` is null when some may be used, or "invalid_actions", "invalid_path",
 * "no_actions_for_path", "missing_public_url", "invalid_public_url" or
 * "url_path_mismatch". `path` defaults to that of `url`. Never throws.
 */
export function selectDeclaredActions({ actions, path, url }) {
  const selection = { reason: "invalid_actions", actions: null, path: null, url: null, declared: [] };
  try {
    selection.actions = prepareActions(actions);
    const byPath = PREPARED.get(selection.actions);
    selection.reason = "invalid_public_url"; // should reading it throw
    const address = readPublicUrl(url);
    if (path !== undefined && !isExactPath(path)) return { ...selection, reason: "invalid_path" };
    selection.path = path ?? address.url?.pathname ?? null;
    selection.declared = byPath.get(selection.path) ?? [];
    if (selection.declared.length === 0 && (selection.path !== null || byPath.size === 0)) return { ...selection, reason: "no_actions_for_path" };
    if (address.url === null) return { ...selection, reason: address.reason };
    if (address.url.pathname !== selection.path) return { ...selection, reason: "url_path_mismatch" };
    return { ...selection, url: address.url, reason: null };
  } catch {
    return selection;
  }
}

/**
 * What the actions declared for `path` look like in both formats, without a page.
 * Never throws. `options.url` is the page's public URL and is required. Returns a
 * frozen `{ ok, reason, path, url, actions, html, markdown, htmlBytes, markdownBytes }`.
 * `reason` is "ok", "no_actions_for_path" (also `ok`), or why the input was refused:
 * see selectDeclaredActions().
 */
export function previewActions(actions, path, options) {
  let url;
  try {
    url = options?.url;
  } catch {
    // Treated as missing.
  }
  const selection = selectDeclaredActions({ actions, path: path ?? null, url });
  const contracts = selection.reason === null ? selection.declared.map(action => toContract(action, selection.url)) : [];
  const html = contracts.length > 0 ? renderDeclaredActionsHtml(selection.declared, { origin: selection.url.origin }) : "";
  const markdown = contracts.length > 0 ? renderActions(contracts) : "";
  return Object.freeze({
    ok: selection.reason === null || selection.reason === "no_actions_for_path",
    reason: selection.reason ?? "ok",
    path: selection.path,
    url: selection.url?.href ?? null,
    actions: Object.freeze(contracts),
    html,
    markdown,
    htmlBytes: utf8Bytes(html),
    markdownBytes: utf8Bytes(markdown),
  });
}

// ---------------------------------------------------------------------------
// Declared actions: on a page

/**
 * What became of a page's declared actions, without anything the page or its
 * configuration says. `status` is "applied", also when the page's own forms covered
 * some ("applied_partial" as the reason), "skipped" or "none".
 */
export function declaredStatus(reason, { configured = 0, applied = 0, skippedDuplicate = 0, bytesAdded = null } = {}) {
  const status = applied > 0 ? "applied" : reason === "not_configured" || reason === "no_actions_for_path" ? "none" : "skipped";
  return { status, reason, configured, applied, skippedDuplicate, bytesAdded };
}

// Open elements a section must not be put into, besides SKIPPED ones: it would change their meaning or not be shown.
const CLOSED_TO_SECTIONS = new Set("a caption details dl label menu ol plaintext summary table tbody td template tfoot th thead tr ul".split(" "));

// What may come before a page's content without being part of it.
const BEFORE_CONTENT = new Set("base basefont bgsound head html link meta noframes noscript script style template title".split(" "));
// Elements a section can precede when a page has no <body> tag. Like the section, they start the body and close nothing.
const FIRST_CONTENT = new Set(
  ("address article aside blockquote center details dialog dir div dl fieldset figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr main menu " +
    "nav ol p pre search section table ul").split(" "),
);

// A reader that extracts the article often drops the page header and even the
// first child of <main> (a hero). Follow the majority of the prose through its
// wrappers, then use the first paragraph there or in its first prose section.
// Count text once, and roll totals up once, even for deeply nested documents.
const PROSE_BLOCKS = new Set(["#root", "main", "article", "section", "div"]);
function leadOf(blocks) {
  let main = null;
  for (let i = blocks.length - 1; i > 0; i--) {
    const child = blocks[i];
    const { parent } = child;
    parent.size += child.size;
    if (child.size >= (parent.largest?.size ?? 0)) parent.largest = child;
    if (child.paragraph !== undefined) parent.firstChildParagraph = child.paragraph;
    if (child.main && child.size >= (main?.size ?? 0)) main = child;
  }
  let block = main ?? blocks[0];
  while (block.largest && block.largest.size > block.size / 2) block = block.largest;
  return block.paragraph ?? block.firstChildParagraph ?? block.start;
}

/**
 * Where a section can be added to a page, best place first, the raw <base href> in
 * effect, and whether an earlier one is in <select> or in HTML inside <svg> or <math>,
 * where parsers disagree on whether it counts.
 *
 * The best place is ahead of all content, so that a reader that cuts the page short
 * still gets the section: right after the <body> tag, or before the first element when
 * that tag is left out. The other one is before the last </main> where a section is shown
 * and keeps its meaning, else before such a </body>, else before </html> or at the end if
 * those are left out. A page without this second place has none: its structure is in doubt.
 * Follows readForms() in what is open, and html.mjs in what is a tag at all.
 */
function surveyPage(html, maxBytes) {
  const blocks = [{ size: 0 }];
  const root = { name: "#root", foreign: false, skip: false, shadow: false, blocks: false, metadata: true, inertBase: false, ambiguousBase: false, prose: blocks[0] };
  const open = new OpenElements(root);
  const forms = new Set(); // the open form, by whether <noscript> or the like is around it
  const ends = new Map(); // "main", "body" or "html" -> the last end tag with room before it
  const seen = new Set();
  let baseHref;
  let ambiguousBase = false;
  let first; // the place ahead of all content, or -1; undefined before any content
  const hasRoom = () => forms.size === 0 && !open.stack.some(frame => frame.blocks);

  const onStart = ({ name, attrs, selfClosing, start, next }) => {
    const get = key => (Object.hasOwn(attrs, key) ? decodeAttribute(attrs[key]) : undefined);
    if (first === undefined && open.stack.length === 1 && !BEFORE_CONTENT.has(name)) {
      first = !hasRoom() ? -1 : name === "body" ? next : FIRST_CONTENT.has(name) ? start : -1;
    }
    // Text before a <frameset> makes a browser ignore it. A <meta> that names the encoding counts only near the start.
    if (name === "frameset" || (name === "meta" && first !== undefined && (Object.hasOwn(attrs, "charset") || Object.hasOwn(attrs, "http-equiv")))) first = -1;
    const isHidden = hidesElement(name, get) || inlineHiding(get("style")) === "unclear" || (Object.hasOwn(attrs, "style") && hasUnknownReference(attrs.style));
    if (name === "html" || name === "body") root.blocks ||= isHidden;
    if (name === "html" || name === "body" || name === "head") return;
    open.beforeStart(name);
    const frame = { ...open.top, name };
    if (name === "svg" || name === "math") {
      frame.foreign = true;
      frame.ambiguousBase = false;
    } else if (frame.foreign ? FOREIGN_HTML.has(name) : name === "select") frame.ambiguousBase = true;
    if (!frame.foreign && (name === "template" || name === "noscript")) frame.inertBase = true;
    if (frame.foreign || (SKIPPED.has(name) && !WIDGETS.has(name))) frame.skip = true;
    if (name === "template") frame.shadow = true;
    if (NO_METADATA.has(name)) frame.metadata = false;
    frame.blocks = isHidden || SKIPPED.has(name) || CLOSED_TO_SECTIONS.has(name) || (name === "fieldset" && get("disabled") !== undefined);
    if (frame.blocks || name === "form" || name === "nav" || name === "aside" || name === "header" || name === "footer") frame.prose = null;
    if (frame.prose && forms.size === 0 && PROSE_BLOCKS.has(open.top.name)) {
      if (name === "p") frame.prose.paragraph ??= start;
      if (PROSE_BLOCKS.has(name)) {
        frame.prose = { size: 0, start: next, parent: frame.prose, main: name === "main" || get("role") === "main" };
        blocks.push(frame.prose);
      }
    }
    if (name === "base" && baseHref === undefined && Object.hasOwn(attrs, "href")) {
      if (!frame.inertBase && frame.ambiguousBase) ambiguousBase = true;
      if (frame.metadata) baseHref = attrs.href;
    }
    if (name === "form" && !frame.foreign && !frame.shadow) forms.add(frame.skip);
    if (VOID_ELEMENTS.has(name) || (frame.foreign && selfClosing)) return;
    open.stack.push(frame);
    if (open.stack.length > MAX_DEPTH) root.blocks = true;
  };
  const onSpan = span => {
    if (span.kind !== "tag" || span.inert || root.blocks) return;
    if (!span.end) return onStart(span);
    const { name } = span;
    if (name === "body" || name === "html" || (name === "main" && open.stack.some(frame => frame.name === name))) {
      seen.add(name);
      if (hasRoom()) ends.set(name, span.start);
    }
    if (name === "noscript" && open.top.name !== name) first ??= -1; // without script, what it left open may be around the page
    if (name !== "form") return open.end(name);
    if (!open.top.foreign && !open.top.shadow) forms.delete(open.top.skip);
    const k = open.stack.findLastIndex(frame => frame.name === name);
    if (k > 0) open.stack.splice(k, 1);
  };

  const onToken = token => {
    if (token.kind === "text" && token.nonChrome && open.top.prose) open.top.prose.size += token.text.trim().length;
  };
  const isReadable = inspectHtml(html, { maxBytes, minTextLength: 1, onSpan, onToken }).html !== null;
  let at = ends.get("main") ?? ends.get("body") ?? (seen.has("body") ? undefined : ends.get("html"));
  // A final "</" is text, and would make a comment of the next tag.
  if (at === undefined && !seen.has("body") && !seen.has("html") && hasRoom() && !html.endsWith("</")) at = html.length;
  const places = isReadable && !root.blocks && at !== undefined ? [...new Set([first ?? -1, at])].filter(place => place !== -1) : [];
  const lead = first === -1 || places.length === 0 ? undefined : leadOf(blocks);
  return { places, lead, baseHref, ambiguousBase };
}

/** Two independent positions in the unmodified source. Never split or move page content. */
function insertParts(html, formsAt, lead = formsAt, { forms, instructions }) {
  if (lead < formsAt) return html.slice(0, lead) + instructions + html.slice(lead, formsAt) + forms + html.slice(formsAt);
  return html.slice(0, formsAt) + forms + html.slice(formsAt, lead) + instructions + html.slice(lead);
}

/** Whether <base href> leaves every endpoint where the public URL has it. */
function isSafeBase(baseHref, url, contracts) {
  if (baseHref === undefined) return true;
  if (hasUnknownReference(baseHref)) return false;
  const base = parseUrl(trimAscii(decodeAttribute(baseHref)), url);
  if (base?.origin !== url.origin) return false;
  return contracts.every(({ endpoint }) => parseUrl(new URL(endpoint).pathname, base)?.href === endpoint);
}

/**
 * The selected actions that can be added next to the page's own, given
 * extractActions()'s result for those: `{ reason, declared, contracts, skippedDuplicate }`.
 * An endpoint that a form on the page uses already is left to that form, also when
 * the form was refused. A form without an address, driven by script, is no obstacle.
 */
export function admitDeclaredActions({ declared, url }, native, baseHref, ambiguousBase = false) {
  const refused = (reason, skippedDuplicate = 0) => ({ reason, declared: [], contracts: [], skippedDuplicate });
  if (native.reason !== "ok") return refused("unsafe_document_structure");
  const taken = new Set(native.actions.map(action => action.endpoint));
  for (const { visible, endpoint, reason } of native.rejected) {
    if (visible && endpoint !== null && reason !== "missing_action" && reason !== "inert_action") taken.add(endpoint);
  }
  const admitted = declared.filter(action => !taken.has(url.origin + action.endpoint));
  const contracts = admitted.map(action => toContract(action, url));
  const skippedDuplicate = declared.length - admitted.length;
  if (admitted.length === 0) return refused("duplicate_native_action", skippedDuplicate);
  if (native.actions.length + admitted.length > MAX_ACTIONS) return refused("action_limit_exceeded", skippedDuplicate);
  if (ambiguousBase || !isSafeBase(baseHref, url, contracts)) return refused("unsafe_document_base", skippedDuplicate);
  return { reason: null, declared: admitted, contracts, skippedDuplicate };
}

/**
 * Add a page's declared actions to its compact HTML. Never throws, and returns
 * `compactHtml` itself whenever they cannot be added safely.
 *
 * `originalHtml` is the page before compaction, whose <style> elements say which
 * of its own forms are shown. The result is read back, and is used only when every
 * added form is an action with exactly the declared contract. `appliedEndpoints`
 * are the added actions' endpoints as configured, in that order.
 *
 * `readNative` is for optimize() alone: it returns what extractActions() says of
 * `originalHtml` for the same `url` and `maxBytes`, read once per request.
 */
export function projectHtmlActions(compactHtml, options, readNative) {
  let configured = 0;
  let skippedDuplicates = 0;
  const unchanged = reason => ({
    html: compactHtml, changed: false, appliedActions: [], appliedEndpoints: [], skippedDuplicates,
    diagnostic: { ...declaredStatus(reason, { configured, skippedDuplicate: skippedDuplicates }), format: null },
  });
  try {
    const { originalHtml, actions, url: publicUrl, path, charset } = options;
    const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
    const selection = selectDeclaredActions({ actions, path, url: publicUrl });
    configured = selection.declared.length;
    if (selection.reason !== null) return unchanged(selection.reason);
    const url = selection.url.href;
    const source = typeof originalHtml === "string" ? originalHtml : compactHtml;

    const page = surveyPage(compactHtml, maxBytes);
    const native = readNative ? readNative() : extractActions(source, { url, maxBytes });
    const { reason, declared, contracts, skippedDuplicate } = admitDeclaredActions(selection, native, page.baseHref, page.ambiguousBase);
    skippedDuplicates = skippedDuplicate;
    if (reason !== null) return unchanged(reason);
    if (page.places.length === 0) return unchanged("unsafe_document_structure");

    const asciiOnly = (charset ?? declaredMetaCharset(source)) === "us-ascii";
    const maxAddedBytes = Math.min(maxBytes, options.maxOutputBytes ?? maxBytes) - utf8Bytes(compactHtml);
    const parts = renderParts(declared, { asciiOnly, origin: selection.url.origin, maxAddedBytes });
    if (!parts) return unchanged("over_budget");
    const { bytesAdded } = parts;
    const addAt = place => insertParts(compactHtml, place, page.lead, parts);
    const place = page.places.find(candidate => {
      const { tokens, reason: outcome, overflow } = readTokens(addAt(candidate), maxBytes);
      const isReadable = !overflow && (outcome === "no_change" || outcome === "optimized");
      const found = isReadable ? extractActionsFromTokens(tokens, { url }).actions : [];
      return isReadable && inconsistentInstructions(tokens, contracts, found).length === 0;
    });
    if (place === undefined) return unchanged("unsafe_document_structure");
    const applied = declaredStatus(skippedDuplicate > 0 ? "applied_partial" : "applied", {
      configured, applied: contracts.length, skippedDuplicate, bytesAdded,
    });
    return {
      html: addAt(place), changed: true, appliedActions: contracts, appliedEndpoints: declared.map(action => action.endpoint), skippedDuplicates,
      diagnostic: { ...applied, format: "html" },
    };
  } catch {
    return unchanged("unsafe_document_structure");
  }
}

const MAX_SECTIONS = 4; // sections looked at from either end of a page

/** The places of the first and the last sections in a page, the last one first. */
function sectionPlaces(html) {
  const places = new Set();
  for (let at = html.length, looked = 0; at > 0 && looked < MAX_SECTIONS; looked++) {
    at = html.lastIndexOf(SECTION_START, at - 1);
    if (at !== -1) places.add(at);
  }
  for (let at = -1, looked = 0; looked < MAX_SECTIONS; looked++) {
    at = html.indexOf(SECTION_START, at + 1);
    if (at === -1) break;
    places.add(at);
  }
  return places;
}

/** The section Marque would write at `at` for these forms, some of which may be left out, or null. */
function readSection(html, at, renderings) {
  let end = at + SECTION_START.length;
  let instructions = "";
  for (const { form, instruction } of renderings) {
    if (!html.startsWith(form, end)) continue;
    end += form.length;
    instructions += instruction;
  }
  return instructions && html.startsWith(SECTION_END, end) ? { end: end + SECTION_END.length, instructions } : null;
}

/**
 * The unmodified page and both additions, or null if they do not match. Marker
 * attributes prove nothing. Match both pieces byte for byte for the same subset
 * of actions, and check both insertion points against the remaining page.
 * With an original, require that we recover it (or its compact copy) exactly.
 */
export function projectedParts(html, { declared, url }, originalHtml, maxBytes, pruneResponsiveHidden) {
  if (url === null || typeof html !== "string" || !html.includes(SECTION_START)) return null;
  const original = typeof originalHtml === "string" ? (inspectHtml(originalHtml, { maxBytes, minTextLength: 1, pruneResponsiveHidden }).html ?? originalHtml) : null;
  if (html === original || html === originalHtml) return null;
  const layouts = LAYOUTS.filter(layout => html.includes(`<p data-marque-${layout}>`));
  const renderings = layouts.flatMap(layout => [false, true].map(asciiOnly => declared.map(action => ({
    form: renderForm(action, asciiOnly), instruction: renderInstruction(action, { asciiOnly, origin: url.origin }, layout),
  }))));
  for (const at of sectionPlaces(html)) {
    for (const rendering of renderings) {
      const section = readSection(html, at, rendering);
      if (!section) continue;
      const { end, instructions } = section;
      const rest = html.slice(0, at) + html.slice(end);
      for (const lead of new Set([rest.indexOf(instructions), rest.lastIndexOf(instructions)])) {
        if (lead === -1 || (lead < at && lead + instructions.length > at)) continue;
        const page = rest.slice(0, lead) + rest.slice(lead + instructions.length);
        if (original !== null && page !== original && page !== originalHtml) continue;
        const place = lead < at ? at - instructions.length : at;
        const survey = surveyPage(page, maxBytes);
        if (survey.places.includes(place) && (survey.lead ?? place) === lead) {
          return { page, formsAt: place, forms: html.slice(at, end), lead, instructions };
        }
      }
    }
  }
  return null;
}

export function withoutProjectedActions(html, selection, originalHtml, maxBytes, pruneResponsiveHidden) {
  return projectedParts(html, selection, originalHtml, maxBytes, pruneResponsiveHidden)?.page ?? html;
}
