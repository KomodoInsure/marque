// Deterministic desktop-viewport pruning of unambiguous width-only @media
// `display: none` rules from inline <style> blocks.
//
// Fail-closed by design:
// - Only pure viewport-width @media rules at canonical desktop width (1440px):
//   optional `screen and ` or `all and ` prefix, followed by one or more
//   `(min-width: <num><px|rem|em>)` or `(max-width: <num><px|rem|em>)` terms
//   joined by `and` (1rem = 1em = 16px, finite non-negative numbers).
// - Only simple single selectors (`.class`, `#id`, or `tag`) for hiding rules.
// - Never prunes unconditional (non-@media) `display: none` rules.
// - Never prunes when a later/higher-priority rule, an unclear/complex rule,
//   or an inline `style` attribute could show the element back at 1440px.
// - Never prunes <html>, <head>, <body>, <main>, foreign content, inert
//   <template>, <noscript>, Declarative Shadow DOM, or unbalanced/misnested
//   subtrees.
// - Strict work caps keep hostile 2 MiB CSS linear-time and fail closed.

import { OpenElements, VOID_ELEMENTS, decodeAttribute, hasUnknownReference } from "./html.mjs";

export const DESKTOP_VIEWPORT_PX = 1440;

const MAX_CSS_RULES = 20_000;
const MAX_CSS_SELECTORS = 50_000;
const MAX_CSS_STEPS = 500_000;
const MAX_MEDIA_BRANCHES = 16;
const MAX_MEDIA_TERMS = 16;
const MAX_SELECTOR_DEPTH = 16;

const DISPLAY_SHOWN = new Set(
  ("block inline inline-block flex inline-flex grid inline-grid contents flow flow-root table inline-table table-row table-cell " +
    "table-row-group table-header-group table-footer-group table-column table-column-group table-caption list-item ruby ruby-base " +
    "ruby-text math run-in -webkit-box -webkit-inline-box -webkit-flex -webkit-inline-flex -ms-flexbox initial inherit unset revert").split(" "),
);
const DISPLAY_PAIR =
  /^(?:(?:block|inline|run-in) (?:flow|flow-root|table|flex|grid|ruby|math)|(?:flow|flow-root|table|flex|grid|ruby|math) (?:block|inline|run-in)|(?:(?:block|inline|flow|flow-root) )*list-item(?: (?:block|inline|flow|flow-root))*)$/;

// At-rules whose blocks hold no style rules for the page as it is shown.
const NO_STYLE_RULES =
  /^@(?:[\w-]*keyframes|font-[\w-]+|page|property|counter-style|color-profile|position-try|starting-style|view-transition)(?![\w-])/i;

const asciiLower = s => s.replace(/[A-Z]+/g, c => c.toLowerCase());
const isCssSpace = c => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";
const isScreen = media => /^(?:all|screen)?$/i.test(media.trim());
const isPrintOnly = media => media.split(",").every(query => /^\s*(?:only\s+)?(?:print|speech)(?![\w-])/i.test(query));

// Escaped and quoted characters that would read as CSS syntax move to a private-use range.
const encodeCss = c => (/[^\w\u0080-\uffff-]/.test(c) ? String.fromCharCode(0xe000 + c.charCodeAt(0)) : c);
const decodeCss = s => s.replace(/[\ue000-\ue07f]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xe000));

class Limit extends Error {}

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
  const special = /["'\\]|\/\*|url\(/gi;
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
      if (css[end] === '"' || css[end] === "'") i = end;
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

const WIDTH_PREFIX = /^(?:(?:screen|all)\s+and\s+)?(.+)$/;
const WIDTH_TERM = /^\(\s*(min-width|max-width)\s*:\s*(\d+(?:\.\d+)?|\.\d+)\s*(px|rem|em)?\s*\)$/;

/**
 * Evaluate a pure viewport-width @media condition (the text after `@media`) at
 * `widthPx` (default 1440). Returns:
 * - `true` when it unambiguously matches `widthPx`,
 * - `false` when it unambiguously does NOT match `widthPx`,
 * - `null` for anything unsupported, ambiguous, or malformed (fail closed).
 */
export function evalWidthMedia(media, widthPx = DESKTOP_VIEWPORT_PX) {
  if (typeof media !== "string" || !Number.isFinite(widthPx) || widthPx < 0) return null;
  const trimmed = asciiLower(media.trim());
  if (trimmed === "" || trimmed.length > 1024) return null;
  const branches = trimmed.split(",");
  if (branches.length > MAX_MEDIA_BRANCHES) return null;
  let anyMatch = false;
  for (const rawBranch of branches) {
    const branch = rawBranch.trim();
    if (branch === "") return null;
    const pref = WIDTH_PREFIX.exec(branch);
    if (!pref) return null;
    const terms = pref[1].split(/\s+and\s+/);
    if (terms.length === 0 || terms.length > MAX_MEDIA_TERMS) return null;
    let branchMatch = true;
    for (const rawTerm of terms) {
      const m = WIDTH_TERM.exec(rawTerm.trim());
      if (!m) return null;
      const num = Number(m[2]);
      if (!Number.isFinite(num) || num < 0) return null;
      const unit = m[3];
      if (unit === undefined && num !== 0) return null;
      const px = unit === "rem" || unit === "em" ? num * 16 : num;
      if (!Number.isFinite(px) || px < 0) return null;
      if (m[1] === "min-width" ? !(widthPx >= px) : !(widthPx <= px)) branchMatch = false;
    }
    if (branchMatch) anyMatch = true;
  }
  return anyMatch;
}

/**
 * Parse a `display` or `all` declaration from normalized CSS.
 * Returns { state: "hide" | "show" | "unclear", important } or null.
 */
function readDisplayDeclaration(text) {
  const colon = text.indexOf(":");
  if (colon === -1) return null;
  const property = asciiLower(text.slice(0, colon).trim());
  if (property !== "display" && property !== "all") return null;
  const [raw, priority, ...rest] = asciiLower(text.slice(colon + 1)).split("!");
  if (rest.length > 0 || (priority !== undefined && priority.trim() !== "important")) return null;
  const value = raw.trim().replace(/\s+/g, " ");
  if (value === "") return null;
  const important = priority !== undefined;
  if (property === "all") return { state: "unclear", important };
  if (value === "none") return { state: "hide", important };
  if (value.includes("(")) return { state: "unclear", important };
  if (DISPLAY_SHOWN.has(value) || DISPLAY_PAIR.test(value)) return { state: "show", important };
  return { state: "unclear", important };
}

/**
 * Check whether an element's inline `style` attribute touches `display` (or `all`).
 * Returns null (no display effect) or { state: "hide" | "show" | "unclear", important: boolean }.
 */
function inlineDisplay(rawStyle) {
  if (rawStyle === undefined || rawStyle === "") return null;
  if (hasUnknownReference(rawStyle)) return { state: "unclear", important: true };
  const style = decodeAttribute(rawStyle);
  if (!/display|all|\\|\/\*|[{}]/i.test(style)) return null;
  const norm = normalizeCss(style);
  if (norm.includes("{") || norm.includes("}")) return { state: "unclear", important: true };
  let winner = null;
  for (const part of splitCss(norm, ";")) {
    const decl = readDisplayDeclaration(part);
    if (!decl) continue;
    if (!winner || decl.important || !winner.important) winner = decl;
  }
  return winner;
}

const SINGLE_CLASS = /^\.([\w\u0080-\uffff\ue000-\ue07f-]+)$/;
const SINGLE_ID = /^#([\w\u0080-\uffff\ue000-\ue07f-]+)$/;
const SINGLE_TAG = /^([a-zA-Z][a-zA-Z0-9-]*)$/;

/**
 * Parse a strictly simple single selector (`.class`, `#id`, or `tag`) from
 * normalized CSS. Returns `{ kind, value, lower, specificity, simpleSingle: true }`
 * or null if the selector is anything more complex.
 */
export function parseSingleSelector(rawSelector) {
  const s = rawSelector.trim();
  if (s === "" || s.length > 512) return null;
  let m = SINGLE_CLASS.exec(s);
  if (m) {
    const value = decodeCss(m[1]);
    return value ? { kind: "class", value, lower: value.toLowerCase(), specificity: 1e3, simpleSingle: true } : null;
  }
  m = SINGLE_ID.exec(s);
  if (m) {
    const value = decodeCss(m[1]);
    return value ? { kind: "id", value, lower: value.toLowerCase(), specificity: 1e6, simpleSingle: true } : null;
  }
  m = SINGLE_TAG.exec(s);
  if (m) {
    const lower = asciiLower(m[1]);
    return { kind: "tag", value: lower, lower, specificity: 1, simpleSingle: true };
  }
  return null;
}

/**
 * Parse the last compound of any selector (for conservative override/blocker
 * matching, following core/actions.mjs). Returns null when the selector only
 * targets a pseudo-element (e.g. `::before`, `::after`, `::-webkit-scrollbar`)
 * or is syntactically invalid.
 */
function readSubject(selector, parents, depth) {
  const single = parseSingleSelector(selector);
  if (single) return single;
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
  if (combinator || selector === "" || closers.length > 0) return null;

  const out = { type: null, ids: [], classes: [], attrs: [], any: [], simpleSingle: false };
  const compound = selector.slice(start);
  const NAME = /[\w\u0080-\uffff\ue000-\ue07f-]+/y;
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
      if (c === ".") out.classes.push(name.toLowerCase());
      else out.ids.push(name.toLowerCase());
    } else if (c === "[") {
      const close = compound.indexOf("]", i);
      if (close === -1) return null;
      const inner = compound.slice(i + 1, close);
      i = close + 1;
      const eq = inner.indexOf("=");
      const left = (eq === -1 ? inner : inner.slice(0, eq)).trim();
      const op = eq === -1 ? "" : /[~|^$*]$/.exec(left)?.[0] ?? "=";
      const rawName = (op === "" || op === "=" ? left : left.slice(0, -1)).trim();
      const attrName = asciiLower(decodeCss(rawName.slice(rawName.lastIndexOf("|") + 1)));
      if (attrName) out.attrs.push(attrName);
    } else if (c === "&") {
      i++;
      if (parents && depth < MAX_SELECTOR_DEPTH) out.any.push(parents);
    } else if (c === ":") {
      if (compound[i + 1] === ":") return null;
      i++;
      const name = asciiLower(readName());
      if (name === "") return null;
      if (/^(?:before|after|first-line|first-letter|host|host-context)$/.test(name)) return null;
      if (name === "root") out.type ??= "html";
      if (compound[i] !== "(") continue;
      const argFrom = i + 1;
      let level = 0;
      do {
        if (compound[i] === "(") level++;
        else if (compound[i] === ")") level--;
        i++;
      } while (i < compound.length && level > 0);
      const arg = compound.slice(argFrom, level === 0 ? i - 1 : i);
      if (/^(?:is|where|matches|-webkit-any|-moz-any)$/.test(name) && depth < MAX_SELECTOR_DEPTH) {
        out.any.push(splitCss(arg, ",").map(part => readSubject(part.trim(), parents, depth + 1)).filter(Boolean));
      }
    } else if (c === "|") {
      i++;
    } else {
      const name = readName();
      if (name === "") return null;
      out.type = asciiLower(name);
    }
  }
  return out;
}

function indexKeyOf(sel) {
  if (sel.simpleSingle) {
    return sel.kind === "id" ? `#${sel.lower}` : sel.kind === "class" ? `.${sel.lower}` : sel.lower;
  }
  if (sel.ids.length > 0) return `#${sel.ids[0]}`;
  if (sel.classes.length > 0) return `.${sel.classes[0]}`;
  return sel.type ?? "*";
}

/** Whether a parsed selector may match `element` (exact=2 for simpleSingle exact case, maybe=1, no=0). */
function matchSelector(sel, element) {
  if (++element.budget.steps > MAX_CSS_STEPS) throw new Limit();
  if (sel.simpleSingle) {
    if (sel.kind === "class") {
      if (element.classes.has(sel.value)) return 2;
      return element.lowerClasses.has(sel.lower) ? 1 : 0;
    }
    if (sel.kind === "id") {
      if (element.id === sel.value) return 2;
      return element.lowerId === sel.lower ? 1 : 0;
    }
    return element.name === sel.lower ? 2 : 0;
  }
  if (sel.type !== null && sel.type !== element.name) return 0;
  for (const id of sel.ids) if (element.lowerId !== id) return 0;
  for (const cls of sel.classes) if (!element.lowerClasses.has(cls)) return 0;
  for (const attrName of sel.attrs) {
    if (attrName !== "style" && !element.hasAttr(attrName)) return 0;
  }
  return sel.any.every(list => list.some(inner => matchSelector(inner, element) > 0)) ? 1 : 0;
}

/**
 * Parse one normalized stylesheet into `rules`, recording every rule that sets
 * `display` (or `all`).
 */
function readStylesheet(css, baseSource, rules, count, widthPx) {
  const newBlock = (owner, source, layered, ignored, inAtRule, depth) => ({
    owner,
    source,
    layered,
    ignored,
    inAtRule,
    depth,
    effect: null,
    parentRule: null,
    pending: undefined,
    selectors: null,
    hasInvalidSelector: false,
  });
  const blocks = [newBlock(null, baseSource, false, false, false, 0)];
  const closers = [];
  let start = 0;
  let broken = false;

  const declare = end => {
    const block = blocks[blocks.length - 1];
    if (block.owner === null || block.ignored) return;
    const raw = css.slice(start, end);
    if (!/display|all/i.test(raw)) return;
    const decl = readDisplayDeclaration(raw);
    if (!decl) return;
    if (!block.effect || decl.important || !block.effect.important) block.effect = decl;
  };

  const prepare = rule => {
    const chain = [];
    for (let r = rule; r !== null && r.pending !== undefined; r = r.parentRule) chain.push(r);
    while (chain.length > 0) {
      const r = chain.pop();
      const parents = r.parentRule === null ? null : r.parentRule.selectors;
      const parts = splitCss(r.pending, ",");
      if (parts.length > MAX_CSS_SELECTORS) throw new Limit();
      const list = [];
      for (const part of parts) {
        const trimmed = part.trim();
        const parsed = readSubject(trimmed, parents, r.depth);
        if (parsed === null) {
          if (trimmed === "" || !/::|:(?:before|after|first-line|first-letter|host|host-context)\b/i.test(trimmed)) {
            r.hasInvalidSelector = true;
          }
        } else {
          list.push(parsed);
        }
      }
      r.selectors = list;
      r.parentRule = null;
      r.pending = undefined;
    }
  };

  const open = prelude => {
    const parent = blocks[blocks.length - 1];
    const block = newBlock(parent.owner, parent.source, parent.layered, parent.ignored, parent.inAtRule, parent.depth);
    blocks.push(block);
    if (parent.ignored || prelude.startsWith("--")) {
      block.ignored = true;
      return;
    }
    if (prelude[0] === "@") {
      const media = /^@media(?![\w-])/i.test(prelude) ? prelude.slice(6) : null;
      if (NO_STYLE_RULES.test(prelude) || (media !== null && isPrintOnly(media))) {
        block.ignored = true;
        return;
      }
      if (/^@layer(?![\w-])/i.test(prelude)) block.layered = true;
      if (parent.owner !== null || parent.inAtRule || parent.source !== "unconditional" || media === null) {
        block.source = "unclear";
      } else if (isScreen(media)) {
        block.source = "unconditional";
      } else {
        const matched = evalWidthMedia(media, widthPx);
        if (matched === true) block.source = "width_match";
        else if (matched === false) block.ignored = true;
        else block.source = "unclear";
      }
      block.inAtRule = true;
      return;
    }
    block.owner = block;
    block.depth++;
    if (parent.owner !== null || broken) block.source = "unclear";
    if (block.depth < MAX_SELECTOR_DEPTH && prelude.includes("&")) block.parentRule = parent.owner;
    block.pending = prelude;
    broken = false;
  };

  const close = () => {
    const block = blocks.pop();
    const { owner, effect } = block;
    if (owner === null || effect === null) return;
    prepare(owner);
    const source = block.source === "unclear" || owner.source === "unclear" ? "unclear" : block.source;
    rules.push({
      selectors: owner.selectors,
      source,
      layered: block.layered || owner.layered,
      hasInvalidSelector: owner.hasInvalidSelector,
      effect,
    });
    count.selectors += owner.selectors.length;
    if (rules.length > MAX_CSS_RULES || count.selectors > MAX_CSS_SELECTORS) throw new Limit();
  };

  const delimiter = /[()[\]{};]/g;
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

const PROTECTED_TAGS = new Set([
  "html", "head", "body", "main", "template", "title", "script", "style", "link", "meta", "base", "noscript", "plaintext",
]);

/**
 * Build a desktop responsive pruner from inline `<style>` blocks:
 *   `styleBlocks`: array of `{ content: string, attrs: Record<string, string>, shadow: boolean }`.
 *
 * Returns `{ shouldPrune(name, attrs), limitExceeded: false, hitLimit }`, or `null`
 * when there are no unambiguous width-@media `display: none` rules.
 */
export function createResponsivePruner(styleBlocks, widthPx = DESKTOP_VIEWPORT_PX) {
  if (!styleBlocks || styleBlocks.length === 0) return null;
  if (!styleBlocks.some(s => s.content && /@media/i.test(s.content))) return null;

  const rules = [];
  const count = { selectors: 0 };
  try {
    for (const s of styleBlocks) {
      if (!s.content) continue;
      const attr = name => asciiLower(decodeAttribute(s.attrs?.[name] ?? "")).trim();
      const type = attr("type");
      if (type !== "" && type !== "text/css") continue;
      const media = attr("media");
      if (media !== "" && isPrintOnly(media)) continue;
      const baseSource = s.shadow || (media !== "" && !isScreen(media)) ? "unclear" : "unconditional";
      readStylesheet(normalizeCss(s.content), baseSource, rules, count, widthPx);
    }
  } catch (err) {
    if (err instanceof Limit) return { shouldPrune: () => false, limitExceeded: true, hitLimit: true };
    throw err;
  }

  const hasPruneCandidate = rules.some(
    r =>
      r.source === "width_match" &&
      !r.layered &&
      !r.hasInvalidSelector &&
      r.effect.state === "hide" &&
      r.selectors.some(sel => sel.simpleSingle),
  );
  if (!hasPruneCandidate) return null;

  const index = new Map();
  rules.forEach((rule, order) => {
    for (const selector of rule.selectors) {
      const key = indexKeyOf(selector);
      const entry = { rule, selector, order };
      const list = index.get(key);
      if (list) list.push(entry);
      else index.set(key, [entry]);
    }
  });

  const budget = { steps: 0 };
  let limitHit = false;

  const shouldPrune = (name, attrs) => {
    if (limitHit || PROTECTED_TAGS.has(name)) return false;
    const hasAttr = key => (attrs instanceof Map ? attrs.has(key) : Object.hasOwn(attrs, key));
    const rawAttr = key => (attrs instanceof Map ? attrs.get(key) : attrs[key]);

    if (hasAttr("hidden") && !/^until-found$/i.test(rawAttr("hidden") ?? "")) return false;
    if ((hasAttr("id") && hasUnknownReference(rawAttr("id"))) || (hasAttr("class") && hasUnknownReference(rawAttr("class")))) return false;

    const id = hasAttr("id") ? decodeAttribute(rawAttr("id")) : "";
    const lowerId = id.toLowerCase();
    const classStr = hasAttr("class") ? decodeAttribute(rawAttr("class")) : "";
    const classes = new Set(classStr.split(/[\t\n\f\r ]+/).filter(Boolean));
    const lowerClasses = new Set([...classes].map(c => c.toLowerCase()));

    const keys = [];
    if (lowerId !== "") keys.push(`#${lowerId}`);
    for (const c of lowerClasses) keys.push(`.${c}`);
    keys.push(name, "*");

    const element = { name, id, lowerId, classes, lowerClasses, hasAttr, budget };

    let bestWidthHide = null;
    let bestCertain = null;
    let hasUnconditionalHide = false;
    let unclearShowImportant = false;
    let unclearShowNormal = false;

    const outranks = (a, b) => {
      if (a.important !== b.important) return a.important;
      if (a.specificity !== b.specificity) return a.specificity > b.specificity;
      return a.order >= b.order;
    };

    try {
      for (const key of keys) {
        const list = index.get(key);
        if (!list) continue;
        for (const { rule, selector, order } of list) {
          const match = matchSelector(selector, element);
          if (match === 0) continue;
          const { state, important } = rule.effect;

          const isCertainSimple =
            !rule.layered &&
            !rule.hasInvalidSelector &&
            (rule.source === "unconditional" || rule.source === "width_match") &&
            selector.simpleSingle &&
            match === 2;

          if (isCertainSimple) {
            if (state === "unclear") {
              if (important) unclearShowImportant = true;
              else unclearShowNormal = true;
              continue;
            }
            const cand = { state, source: rule.source, important, specificity: selector.specificity, order };
            if (!bestCertain || outranks(cand, bestCertain)) bestCertain = cand;
            if (rule.source === "width_match" && state === "hide") {
              if (!bestWidthHide || outranks(cand, bestWidthHide)) bestWidthHide = cand;
            }
            if (rule.source === "unconditional" && state === "hide") hasUnconditionalHide = true;
          } else {
            if (state !== "hide") {
              if (important) unclearShowImportant = true;
              else unclearShowNormal = true;
            } else if (rule.source === "unconditional" && !rule.layered) {
              hasUnconditionalHide = true;
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof Limit) {
        limitHit = true;
        return false;
      }
      throw err;
    }

    if (!bestWidthHide || !bestCertain || bestCertain.state !== "hide" || bestCertain.source !== "width_match") return false;
    if (hasUnconditionalHide) return false;
    if (unclearShowImportant) return false;
    if (!bestWidthHide.important && unclearShowNormal) return false;

    const inline = inlineDisplay(hasAttr("style") ? rawAttr("style") : undefined);
    if (inline !== null) {
      if (inline.state === "hide") return false;
      if (inline.important || !bestWidthHide.important) return false;
    }

    return true;
  };

  return { shouldPrune, limitExceeded: false, get hitLimit() { return limitHit; } };
}

const REFERENCE_CHAR = /[#a-zA-Z0-9;]/;
const MARKUP_START = /[a-zA-Z/!?]/;

/** True when removing `html[start, end)` would not join a stray `<` or `&` with what follows. */
function isSafeDropBoundary(html, start, end) {
  let k = start;
  while (k > 0 && html[k - 1] !== ";" && REFERENCE_CHAR.test(html[k - 1])) k--;
  const dangling = k > 0 && (html[k - 1] === "&" || (html[k - 1] === "<" && k === start)) ? html[k - 1] : "";
  if (dangling === "") return true;
  return !(dangling === "<" ? MARKUP_START : REFERENCE_CHAR).test(html[end] ?? "");
}

function isJsonLdAttrs(attrs) {
  const type = attrs instanceof Map ? attrs.get("type") : attrs?.type;
  return typeof type === "string" && type.split(";")[0].trim().toLowerCase() === "application/ld+json";
}

function isCanonicalAttrs(attrs) {
  const rel = attrs instanceof Map ? attrs.get("rel") : attrs?.rel;
  return typeof rel === "string" && rel.toLowerCase().split(/[\t\n\f\r ]+/).includes("canonical");
}

function isRobotsMetaAttrs(attrs) {
  const name = attrs instanceof Map ? attrs.get("name") : attrs?.name;
  return typeof name === "string" && name.trim().toLowerCase() === "robots";
}

/**
 * Find non-overlapping `[start, end)` ranges of elements in `html` that are
 * unambiguously hidden at `widthPx` (default 1440px) by pure width `@media`
 * `display: none` rules in inline `<style>` blocks.
 *
 * Uses WHATWG `OpenElements` nesting rules so malformed or misnested HTML never
 * corrupts surrounding elements (unbalanced/misnested subtrees fail closed).
 *
 * `styles`: array of `{ content, attrs, shadow }` (non-inert `<style>` blocks).
 * `spans`: `inspectHtml`'s `onSpan` sequence in document order.
 */
export function findResponsivePruneRanges(html, styles, spans, widthPx = DESKTOP_VIEWPORT_PX) {
  const pruner = createResponsivePruner(styles, widthPx);
  if (!pruner) return { ranges: [], limitExceeded: false };
  if (pruner.limitExceeded) return { ranges: [], limitExceeded: true };

  const root = { name: "#root", foreign: false, pruneRoot: false, isShadow: false };
  const open = new OpenElements(root);
  const ranges = [];
  let shadow = 0;
  let noscript = 0;
  let pruning = null; // { frame, start, abort }

  const syncShadow = () => {
    let count = 0;
    for (let k = 1; k < open.stack.length; k++) if (open.stack[k].isShadow) count++;
    shadow = count;
  };

  const finishPruning = endOffset => {
    if (!pruning.abort && endOffset > pruning.start && isSafeDropBoundary(html, pruning.start, endOffset)) {
      ranges.push({ start: pruning.start, end: endOffset });
    }
    pruning = null;
  };

  for (const span of spans) {
    if (span.inert) continue;
    if (span.kind === "script") {
      if (pruning !== null && isJsonLdAttrs(span.attrs)) pruning.abort = true;
      continue;
    }
    if (span.kind === "style") continue;
    if (span.kind === "link") {
      if (pruning !== null && isCanonicalAttrs(span.attrs)) pruning.abort = true;
      continue;
    }
    if (span.kind !== "tag") continue;

    const { name, end, selfClosing, attrs, start, next } = span;

    if (end) {
      if (name === "noscript" && noscript > 0) noscript--;
      if (pruning !== null) {
        const pruneIdx = open.stack.indexOf(pruning.frame);
        open.end(name);
        syncShadow();
        const afterIdx = open.stack.indexOf(pruning.frame);
        if (afterIdx !== -1) {
          // A formatting end tag spliced an ancestor before pruning.frame: fail closed.
          if (afterIdx < pruneIdx) pruning.abort = true;
        } else {
          // If open.stack.length === pruneIdx, this end tag closed pruning.frame itself;
          // otherwise an ancestor's end tag implicitly closed it, so preserve the end tag.
          finishPruning(open.stack.length === pruneIdx ? next : start);
        }
      } else {
        open.end(name);
        syncShadow();
      }
      continue;
    }

    if (name === "html" || name === "head" || name === "body") {
      if (pruning !== null) pruning.abort = true;
      continue;
    }

    if (pruning !== null) {
      if (name === "base" || (name === "meta" && isRobotsMetaAttrs(attrs))) pruning.abort = true;
      const beforeLen = open.stack.length;
      open.beforeStart(name);
      if (open.stack.length !== beforeLen) syncShadow();
      if (!open.stack.includes(pruning.frame)) {
        // This start tag implicitly closed the pruned element (e.g. `<p class="md:hidden">x<div>y</div>`).
        finishPruning(start);
      } else {
        const isForeign = open.top.foreign || name === "svg" || name === "math";
        const isShadowTemplate = !isForeign && name === "template";
        if (name === "noscript" && !isForeign) noscript++;
        if (!VOID_ELEMENTS.has(name) && !(isForeign && selfClosing)) {
          open.stack.push({ name, foreign: isForeign, pruneRoot: false, isShadow: isShadowTemplate });
          if (isShadowTemplate) shadow++;
        }
        continue;
      }
    }

    // pruning === null
    const beforeLen = open.stack.length;
    open.beforeStart(name);
    if (open.stack.length !== beforeLen) syncShadow();
    const isForeign = open.top.foreign || name === "svg" || name === "math";
    const isShadowTemplate = !isForeign && name === "template";

    if (!isForeign && shadow === 0 && noscript === 0 && !isShadowTemplate && pruner.shouldPrune(name, attrs)) {
      if (VOID_ELEMENTS.has(name)) {
        if (isSafeDropBoundary(html, start, next)) ranges.push({ start, end: next });
      } else {
        const frame = { name, foreign: false, pruneRoot: true, isShadow: false };
        open.stack.push(frame);
        pruning = { frame, start, abort: false };
      }
      continue;
    }

    if (name === "noscript" && !isForeign) noscript++;
    if (!VOID_ELEMENTS.has(name) && !(isForeign && selfClosing)) {
      open.stack.push({ name, foreign: isForeign, pruneRoot: false, isShadow: isShadowTemplate });
      if (isShadowTemplate) shadow++;
    }
  }

  // Unclosed element at EOF: fail closed (never drop to EOF).
  if (pruner.hitLimit) return { ranges: [], limitExceeded: true };
  return { ranges, limitExceeded: false };
}

/**
 * Check whether an entire inline `@media` block is deterministically evaluated
 * by Marque's width-only `display: none` pruner:
 * - Pure viewport-width @media condition (`evalWidthMedia(media) !== null`),
 * - Every hiding rule in its body uses only simple single selectors (`.class`,
 *   `#id`, `tag`) and hides via `display: none` (not `visibility: hidden`), with
 *   no nested at-rules / nested style rules.
 */
export function isEvaluatedWidthMediaBlock(prelude, body, widthPx = DESKTOP_VIEWPORT_PX, isHarmless = null) {
  if (typeof prelude !== "string" || typeof body !== "string") return false;
  if (!/^@media(?![\w-])/i.test(prelude)) return false;
  const media = prelude.slice(6);
  if (evalWidthMedia(media, widthPx) === null) return false;

  const norm = normalizeCss(body);
  let i = 0;
  while (i < norm.length) {
    const brace = norm.indexOf("{", i);
    if (brace === -1) break;
    const selText = norm.slice(i, brace).replace(/^[\s}]+/, "").trim();
    let depth = 1;
    let j = brace + 1;
    while (j < norm.length && depth > 0) {
      if (norm[j] === "{") depth++;
      else if (norm[j] === "}") depth--;
      j++;
    }
    const inner = norm.slice(brace + 1, j - 1);
    i = j;
    if (selText.startsWith("@") || inner.includes("{")) {
      if (/\b(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\b/i.test(inner)) return false;
      continue;
    }
    let displayEffect = null;
    let visEffect = null;
    for (const part of splitCss(inner, ";")) {
      const colon = part.indexOf(":");
      if (colon === -1) continue;
      const prop = asciiLower(part.slice(0, colon).trim());
      if (prop === "display") {
        const decl = readDisplayDeclaration(part);
        if (decl && (!displayEffect || decl.important || !displayEffect.important)) displayEffect = decl;
      } else if (prop === "visibility") {
        const [raw, priority, ...rest] = asciiLower(part.slice(colon + 1)).split("!");
        if (rest.length > 0 || (priority !== undefined && priority.trim() !== "important")) continue;
        const val = raw.trim();
        const important = priority !== undefined;
        const state = val === "hidden" || val === "collapse" ? "hide" : val === "visible" ? "show" : null;
        if (state && (!visEffect || important || !visEffect.important)) visEffect = { state, important };
      }
    }
    if (visEffect?.state === "hide") {
      if (!isHarmless || !splitCss(selText, ",").every(s => isHarmless(s))) return false;
      continue;
    }
    if (displayEffect?.state !== "hide") continue;
    const sels = splitCss(selText, ",");
    for (const s of sels) {
      if (parseSingleSelector(s) === null && (!isHarmless || !isHarmless(s))) return false;
    }
  }
  return true;
}
