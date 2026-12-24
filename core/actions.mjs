import {
  BLOCK, HEADINGS, OpenElements, SKIPPED, VOID_ELEMENTS, decodeAttribute, decodeEntities, decodeText, hasUnknownReference, inspectHtml,
  stripUnsafe,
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
  const cut = (text, next) => {
    out += css.slice(from, i) + text;
    from = i = Math.min(next, css.length);
  };
  while (i < css.length) {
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
          out.ids.push(name);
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
      out.attrs.push({ name: name.slice(name.lastIndexOf("|") + 1), operator, value: decodeCss(unquoted), ignoreCase: flag !== undefined });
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

/** Read one normalized stylesheet into `rules`, those that hide or show elements. */
function readStylesheet(css, conditional, rules) {
  const blocks = [{ selectors: null, conditional, ignored: false, effects: new Map(), depth: 0 }];
  const closers = [];
  let start = 0;
  let broken = false; // stray syntax before a rule makes browsers drop it
  const declare = end => {
    const { selectors, ignored, effects } = blocks[blocks.length - 1];
    if (selectors === null || ignored) return;
    const declaration = readDeclaration(css.slice(start, end));
    if (declaration && (declaration.important || !effects.get(declaration.property)?.important)) effects.set(declaration.property, declaration);
  };
  const open = prelude => {
    const parent = blocks[blocks.length - 1];
    const block = { ...parent, effects: new Map() };
    blocks.push(block);
    if (parent.ignored || prelude.startsWith("--")) block.ignored = true;
    else if (prelude[0] === "@") {
      const media = /^@media(?![\w-])/i.test(prelude) ? prelude.slice(6) : null;
      block.ignored = NO_STYLE_RULES.test(prelude) || (media !== null && isPrintOnly(media));
      block.conditional ||= media === null || !isScreen(media) || parent.selectors !== null;
    } else {
      block.depth++;
      const list = splitCss(prelude, ",").map(part => readSelector(part.trim(), parent.selectors, block.depth));
      block.conditional ||= parent.selectors !== null || broken || list.some(selector => !selector?.simple);
      block.selectors = list.filter(Boolean);
      broken = false;
    }
  };
  const close = () => {
    const { selectors, conditional: maybe, effects } = blocks.pop();
    if (selectors === null || effects.size === 0) return;
    if (maybe && [...effects.values()].every(effect => effect.state === "show")) return; // it can only reveal
    rules.push({ selectors, certain: !maybe, effects: [...effects.values()] });
    if (rules.length > MAX_CSS_RULES) throw new Limit("too_many_css_rules");
  };
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === "(") closers.push(")");
    else if (c === "[") closers.push("]");
    else if (closers.length > 0) {
      if (c === closers[closers.length - 1]) closers.pop();
      else if (c === "{") closers.push("}");
    } else if (c === ";") {
      if (blocks[blocks.length - 1].selectors === null && css.slice(start, i).trim()[0] !== "@") broken = true;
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

/** How a condition's text compares: 2 equal, 1 equal but for case (as in quirks mode), 0 different. */
const sameText = (a, b) => (a === b ? 2 : a.toLowerCase() === b.toLowerCase() ? 1 : 0);

function matchAttribute({ name, operator, value, ignoreCase }, element) {
  if (name === "style") return 1; // optimizeHtml() may have dropped it
  if (Object.hasOwn(element.rawAttrs, name) && hasUnknownReference(element.rawAttrs[name])) return 1;
  const actual = element.get(name);
  if (actual === undefined) return 0;
  if (operator === "") return 2;
  element.budget.steps += actual.length >> 6;
  const test = (a, b) => {
    switch (operator) {
      case "=": return a === b;
      case "~": return b !== "" && a.split(/[\t\n\f\r ]+/).includes(b);
      case "|": return a === b || a.startsWith(`${b}-`);
      case "^": return b !== "" && a.startsWith(b);
      case "$": return b !== "" && a.endsWith(b);
      default: return b !== "" && a.includes(b);
    }
  };
  if (!ignoreCase && test(actual, value)) return 2;
  return test(actual.toLowerCase(), value.toLowerCase()) ? (ignoreCase ? 2 : 1) : 0;
}

/** Whether a selector matches an element: 0 no, 1 maybe, 2 yes. */
function matchSelector(selector, element) {
  const work = 1 + selector.ids.length + selector.classes.length + selector.attrs.length;
  if ((element.budget.steps += work) > MAX_CSS_STEPS) throw new Limit("too_many_css_rules");
  if ((selector.type !== null && selector.type !== element.name) || (selector.custom && !element.name.includes("-"))) return 0;
  let result = selector.simple ? 2 : 1;
  for (const id of selector.ids) result = Math.min(result, sameText(element.id, id));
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
  let shadow = 0;
  for (const t of tokens) {
    if (t.inert) continue;
    if (t.kind === "tag" && t.name === "template") shadow = Math.max(0, shadow + (t.end ? -1 : 1));
    if (t.kind !== "style" || !t.content) continue;
    const attribute = name => asciiLower(decodeAttribute(t.attrs[name] ?? "")).trim();
    const type = attribute("type");
    if ((type !== "" && type !== "text/css") || (attribute("media") !== "" && isPrintOnly(attribute("media")))) continue;
    readStylesheet(normalizeCss(t.content), shadow > 0 || !isScreen(attribute("media")), rules);
  }
  if (!rules.some(rule => rule.effects.some(effect => effect.state !== "show"))) return () => false;

  // By one condition an element must meet, so that few rules are compared with each element.
  const index = new Map();
  rules.forEach((rule, order) => {
    for (const selector of rule.selectors) {
      const [id] = selector.ids;
      const [firstClass] = selector.classes;
      const key = id !== undefined ? `#${id.toLowerCase()}` : firstClass !== undefined ? `.${firstClass[1]}` : (selector.type ?? "*");
      const entry = { rule, selector, order };
      if (index.has(key)) index.get(key).push(entry);
      else index.set(key, [entry]);
    }
  });
  const budget = { steps: 0 };

  return (name, attrs) => {
    const get = key => (Object.hasOwn(attrs, key) ? decodeAttribute(attrs[key]) : undefined);
    const id = get("id") ?? "";
    const classes = new Set((get("class") ?? "").split(/[\t\n\f\r ]+/).filter(Boolean));
    const lowerClasses = new Set([...classes].map(c => c.toLowerCase()));
    const element = { name, id, classes, lowerClasses, get, rawAttrs: attrs, budget };
    const winners = new Map(); // property -> the rule that decides it, among those that surely match
    let unclear =
      (Object.hasOwn(attrs, "id") && hasUnknownReference(attrs.id)) ||
      (Object.hasOwn(attrs, "class") && hasUnknownReference(attrs.class));
    for (const key of [`#${id.toLowerCase()}`, ...[...lowerClasses].map(c => `.${c}`), name, "*"]) {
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
    label: null, select: null, group: null, fieldset: null,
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
    if (!frame.skip) {
      applyHiding(frame, parent);
      onElement(name, get, parent, frame, t.attrs);
    }
    if (VOID_ELEMENTS.has(name) || (frame.foreign && t.selfClosing)) return;
    open.stack.push(frame);
    if (open.stack.length > MAX_DEPTH) throw new Limit("too_deep");
  };

  const onElement = (name, get, parent, frame, attrs) => {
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
      case "base":
        if (!frame.shadow && page.baseHref === undefined && Object.hasOwn(attrs, "href")) {
          page.baseHref = get("href");
          page.hasUnknownBase = hasUnknownReference(attrs.href);
        }
        return;
      case "form": {
        if (page.forms.length === MAX_FORMS) throw new Limit("too_many_forms");
        const form = {
          get, hidden: frame.hidden, unclear: frame.unclear, shadow: frame.shadow, nested: false, controls: [], heading: null, legend: null,
          flaw: hasUnknownAttribute(attrs, FORM_ATTRS) ? "ambiguous_character_reference" : null,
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
        if (!top.shadow && !top.skip) current = null;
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

function isSensitive(control) {
  if (control.type === "password" || SENSITIVE_AUTOCOMPLETE.test(control.get("autocomplete") ?? "")) return true;
  const name = control.name
    .slice(0, MAX_VALUE)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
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
    if (first.role === "field" && limit && /^[\w.:+-]{1,32}$/.test(limit)) field[key] = limit;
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

function titleOf(form, endpoint) {
  const submit = form.controls.find(c => c.role === "submit" && !c.hidden && !c.disabled);
  return (
    display(form.get("aria-label") ?? "", 120) ||
    display(form.legend?.text ?? "", 120) ||
    display(form.heading?.text ?? "", 120) ||
    display((submit && submitText(submit)) ?? "", 120) ||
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

/**
 * extractActions() for a page that is already tokenized. `tokens` are
 * inspectHtml()'s, of which comments may be left out.
 */
export function extractActionsFromTokens(tokens, options) {
  const actions = [];
  const rejected = [];
  const result = reason => ({ actions, rejected, reason });
  try {
    if (!tokens.some(t => t.kind === "tag" && t.name === "form" && !t.inert)) return result("ok");
    if (tokens.length > MAX_TOKENS && tokens.filter(t => t.kind !== "comment").length > MAX_TOKENS) return result("too_many_tokens");
    const byStyles = cssHiding(tokens);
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
      const title = titleOf(form, endpoint);
      const toolname = toolnameOf(form);
      let reason = refusalOf(form, method, address);
      if (reason === null && actions.length === MAX_ACTIONS) reason = "too_many_actions";
      if (reason === null) {
        try {
          const fields = describeFields(form);
          const description = display(form.get("tooldescription") ?? "", MAX_DESCRIPTION) || null;
          actions.push({ title, toolname, description, method, endpoint, uriTemplate: uriTemplate(endpoint, fields), fields });
          continue;
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
          ({ reason } = error);
        }
      }
      rejected.push({ reason, title, toolname, method, endpoint, visible: !form.hidden });
    }
    return result("ok");
  } catch (error) {
    actions.length = rejected.length = 0;
    return result(error instanceof Limit ? error.reason : "extraction_error");
  }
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
 * @param {string} html
 * @param {{ url?: string | URL | null, allowedOrigins?: string[], maxBytes?: number, isHidden?: (name: string, attrs: Record<string, string>) => boolean | "unclear" }} [options]
 */
export function extractActions(html, options) {
  const fail = reason => ({ actions: [], rejected: [], reason });
  try {
    const tokens = [];
    let overflow = false;
    const { reason } = inspectHtml(html, {
      maxBytes: options?.maxBytes ?? DEFAULT_MAX_BYTES,
      minTextLength: 1,
      onToken(t) {
        if (t.kind === "comment") return;
        if (tokens.length < MAX_TOKENS) tokens.push(t);
        else overflow = true;
      },
    });
    if (UNREADABLE.has(reason)) return fail(reason);
    return overflow ? fail("too_many_tokens") : extractActionsFromTokens(tokens, options);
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
const COLUMNS = ["Parameter", "Label", "Type", "Required", "Default", "Values"];
const TABLE_HEADER = `| ${COLUMNS.join(" | ")} |`;
const TABLE_RULE = `|${" --- |".repeat(COLUMNS.length)}`;
const CHECKBOX_NOTE = "- Leave out unchecked checkboxes.";
const ESCAPED = /[`|\u007f-\u00a0\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const NEEDS_JSON = new RegExp(`^$|^["\\s]|\\s$|[\\u0000-\\u001f\\\\\\p{Surrogate}]|${ESCAPED.source}`, "u");

function code(value) {
  if (!NEEDS_JSON.test(value)) return `\`${value}\``;
  return `\`${JSON.stringify(value).replace(ESCAPED, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\``;
}
const uncode = text => (text[0] === '"' ? JSON.parse(text) : text);

const escapeInline = text => text.replace(/[\\`*_[\]<>|~#]|&(?=#?[a-zA-Z0-9]+;)/g, "\\$&");
const unescapeInline = text => text.replace(/\\([!-/:-@[-`{-~])/g, "$1");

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
  const lines = [`### ${escapeInline(action.title)}${action.toolname ? ` (${code(action.toolname)})` : ""}`, ""];
  if (action.description) lines.push(`- Description: ${escapeInline(action.description)}`);
  lines.push(`- Endpoint: \`${action.method} ${action.endpoint}\``);
  if (action.fields.length === 0) return lines.join("\n");
  lines.push(`- Query template: \`${action.method} ${action.uriTemplate}\``);
  if (action.fields.some(field => field.type === "checkbox")) lines.push(CHECKBOX_NOTE);
  lines.push("", TABLE_HEADER, TABLE_RULE, ...action.fields.map(fieldRow));
  return lines.join("\n");
}

/** Actions as a Markdown section, without a final line break. The same action twice is written once. */
export function renderActions(actions) {
  return [HEADING, ...new Set(actions.map(renderAction))].join("\n\n");
}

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
 * The actions in the last "## Actions" section of a Markdown page, in the shape
 * extractActions() returns. An entry that cannot be read is left out, so a
 * damaged one never passes for the original. `uriTemplate` is null when the entry
 * has fields but no query template, or one for another method. Never throws.
 * @param {string} markdown
 */
export function parseMarkdownActions(markdown) {
  const lines = typeof markdown === "string" ? markdown.split("\n") : [];
  const start = lines.lastIndexOf(HEADING);
  if (start === -1) return [];
  const actions = [];
  const entries = lines.slice(start + 1).join("\n").split(/^### /m).slice(1);
  for (const entry of entries) {
    try {
      const [heading, ...rest] = entry.split("\n");
      const [, title, tool] = /^(.*?)(?: \(`([^`]*)`\))?$/.exec(heading);
      const bullets = new Map();
      const table = [];
      for (const line of rest) {
        const [, name, value] = /^- (Description|Endpoint|Query template): (.*)$/.exec(line) ?? [];
        if (name !== undefined && !bullets.has(name)) bullets.set(name, value);
        else if (line.startsWith("| ")) table.push(line);
        else if (line !== "" && line !== CHECKBOX_NOTE) throw new Error("unexpected line");
      }
      const [, method, endpoint] = /^`([A-Z]+) (\S+)`$/.exec(bullets.get("Endpoint"));
      const template = /^`([A-Z]+) (\S+)`$/.exec(bullets.get("Query template") ?? "");
      const description = bullets.get("Description");
      const [header, rule, ...rows] = table;
      if (header !== undefined && (header !== TABLE_HEADER || rule !== TABLE_RULE)) throw new Error("unexpected table");
      let uriTemplate = null;
      if (template) uriTemplate = template[1] === method ? template[2] : null;
      else if (rows.length === 0 && !bullets.has("Query template")) uriTemplate = endpoint; // nothing to fill in
      actions.push({
        title: unescapeInline(title),
        toolname: tool === undefined ? null : uncode(tool),
        description: description === undefined ? null : unescapeInline(description),
        method,
        endpoint,
        uriTemplate,
        fields: rows.map(readRow),
      });
    } catch {
      // Not an entry renderAction() wrote.
    }
  }
  return actions;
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
