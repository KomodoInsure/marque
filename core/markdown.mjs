import {
  admitDeclaredActions, declaredStatus, extractActionsFromTokens, extractActionsWithTimer, hidesElement, renderActions, renderDeclaredActionsHtml,
  renderFormNotice, renderLeadingActions, renderOwnActions, selectDeclaredActions, withoutProjectedActions,
} from "./actions.mjs";
import {
  BLOCK, DEFAULT_MIN_TEXT_LENGTH, FOREIGN_HTML, HEADINGS, NO_METADATA, OpenElements, SCOPE, SKIPPED, VOID_ELEMENTS as VOID, cleanText,
  countVisible as countLetters, decodeAttribute, decodeEntities, inspectHtml,
} from "./html.mjs";
import { DEFAULT_MAX_BYTES } from "./policy.mjs";

// Deterministic HTML to Markdown (CommonMark plus GFM tables, strikethrough
// and footnotes) for public pages. html.mjs is the only tokenizer: this module
// buffers its token stream, builds a small element tree with the WHATWG implied
// end tags, then renders the tree. Nothing is executed or fetched, and nothing
// is inferred that the page does not state.
//
// Every limit and every doubt fails closed: the result is null and the caller
// keeps serving HTML.

const MAX_TOKENS = 200_000;
const MAX_DEPTH = 128;
const MAX_COLSPAN = 32;
const MAX_PADDED_COLUMNS = 64; // wider tables are not padded, and ignore rowspan
const MAX_EMPHASIS_ROUNDS = 8;
const MAX_INLINE_WORK = 4_000_000; // segments moved and nodes visited for inline content, nested elements included
const MAX_TOP_TITLE = 300; // characters with its "# "; a longer one comes after declared actions

const words = list => new Set(list.split(" "));

// ---------------------------------------------------------------------------
// Element categories

const LISTS = words("ul ol menu dir");
const PREFORMATTED = words("pre listing");
const CODE = words("code kbd samp tt");

const ROW_GROUPS = words("tbody tfoot thead");
const STRUCK = words("del s strike");
const PRICE_PARTS = words("span b strong"); // what usually holds the current price beside a struck one
const CELLS = words("td th");
const TABLE = words("table");

// Skipped elements that role="img" can turn into a labelled picture.
const GRAPHICS = words("svg math canvas object");
const canHaveQualifier = node => node.name === "li" || Boolean(node.attrs["data-callout-type"]);
const iconWrapper = node => (node.name === "div" || node.name === "span") && node.attrs.role === undefined;
const inQualifier = parent => canHaveQualifier(parent) || (iconWrapper(parent) && canHaveQualifier(parent.parent));
// Form controls take up space on the page, so the text around them is not glued together.
const CONTROLS = words("input textarea select button");
const LIVE_ROLES = words("alert log marquee status timer");

// The robots rules a page may state; anything else in the tag is ignored.
const ROBOTS_RULE = new RegExp(
  "^(?:noindex|nofollow|none|noarchive|nosnippet|noimageindex|notranslate|nositelinkssearchbox|indexifembedded|noai|noimageai|" +
    "index|follow|all|max-(?:snippet|video-preview):(?:-1|\\d{1,10})|max-image-preview:(?:none|standard|large)|" +
    "unavailable_after: ?(?=[^ ]*\\d)[a-z0-9:+. -]{4,40})$",
);
// Rules that change nothing on their own: a page with only these is an ordinary indexable page.
const PERMISSIVE_ROBOTS = words("index follow all indexifembedded");

/** A deliberate fallback, with the reason code that is reported. */
class Bail extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Character references and text

// Whitespace that collapses in prose. NBSP becomes an ordinary space.
const SPACES = /[\t\n\f\r \u00a0\u2028\u2029]+/g;
const isSpace = c => c !== "" && "\t\n\f\r \u00a0\u2028\u2029".includes(c);
const collapse = s => s.replace(SPACES, " ");
const isBlank = s => !/\S/.test(s);
const ZERO_WIDTH = /[\u200b\u2060\ufeff]/g;

const isPunct = c => /[\p{P}\p{S}]/u.test(c);
const isSurrogate = c => c >= "\ud800" && c <= "\udfff";
const isWordChar = c => /[\p{L}\p{N}]/u.test(c);

/** Letters, digits and currency signs, as html.mjs counts them. */
const countVisible = s => countLetters(s, false);

function utf8Exceeds(s, limit) {
  if (s.length > limit) return true;
  return s.length * 3 > limit && new TextEncoder().encode(s).length > limit;
}

const utf8Bytes = s => new TextEncoder().encode(s).length;

const positiveInt = (value, fallback) => (Number.isSafeInteger(value) && value > 0 ? value : fallback);

/** Decoded attribute value, or undefined when the attribute is absent. */
function attr(node, name) {
  const raw = node.attrs[name];
  return raw === undefined ? undefined : decodeEntities(raw);
}
const token = (node, name) => (attr(node, name) ?? "").trim().toLowerCase();
const classes = node => token(node, "class").split(/\s+/);

// ---------------------------------------------------------------------------
// URLs

const PLAIN_HTTP_URL = /^https?:\/\/[A-Za-z0-9.\-[\]:]+(?:[/?#][A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*)?$/i;

function httpUrl(href, base) {
  let url;
  try {
    url = base === null ? new URL(href) : new URL(href, base);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") return null;
  // An ordinary absolute URL stays exactly as the page declares it.
  return PLAIN_HTTP_URL.test(href) ? href : url.href;
}

/** Percent-encode everything outside printable ASCII. Null for a lone surrogate. */
function encodeNonAscii(s) {
  try {
    return s.replace(/[^\x21-\x7e]+/g, encodeURIComponent);
  } catch {
    return null;
  }
}

/**
 * The URL an href or src (raw attribute value) may be rendered with, or null
 * when it is unsafe or cannot be resolved. Without a base URL only absolute and
 * root-relative URLs are known; anything else would be a guess. A fragment is
 * resolved too, as Markdown is read away from its page; without a base URL it
 * stays as it is. An image may not use mailto:, tel: or a fragment.
 */
function resolveUrl(raw, base, image) {
  if (raw === undefined) return null;
  const href = decodeEntities(raw).replace(/[\t\n\r]/g, "").trim();
  if (href === "" || /[\u0000-\u001f\u007f]/.test(href)) return null;
  if (href[0] === "#") {
    if (image || /\s/.test(href)) return null;
    return base === null ? encodeNonAscii(href) : httpUrl(href, base);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1].toLowerCase();
  if (scheme === "http" || scheme === "https") return httpUrl(href, base);
  if (scheme === "mailto" || scheme === "tel") {
    return image || /\s/.test(href) || href.length === scheme.length + 1 ? null : encodeNonAscii(href);
  }
  if (scheme !== undefined) return null; // javascript:, data:, file: and every other scheme
  if (base !== null) return httpUrl(href, base);
  // "//host" and "/\host" would leave the site.
  return href[0] === "/" && href[1] !== "/" && !href.includes("\\") ? encodeNonAscii(href) : null;
}

/** Encode what could end or restructure a Markdown link destination or a table cell. */
const linkDestination = url => url.replace(/[()<>\\`|"\s]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);

function destination(url, ctx) {
  const encoded = linkDestination(url);
  ctx.env.destinationChars += countVisible(encoded);
  return encoded;
}

/** The page URL without its fragment, or null unless it is a plain http(s) URL. */
function sourceUrlOf(value) {
  if (value === undefined || value === null) return null;
  try {
    const url = new URL(String(value));
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

/** An absolute URL in normal form, for comparison; a root-relative one as it is. */
function httpHref(url) {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}
const sameUrl = (a, b) => httpHref(a) === httpHref(b);

// ---------------------------------------------------------------------------
// Page metadata

/** The valid rules in one robots `content` value, in lowercase. */
function robotsRules(content) {
  return content
    .toLowerCase()
    .replace(/\s+/g, " ")
    // "Wed, 03 Dec 2025 ..." would be cut in two at its comma, and says no more than the date does.
    .replace(/\b(unavailable_after ?: ?)(?:mon|tue|wed|thu|fri|sat|sun)[a-z]* ?, ?/g, "$1")
    .split(",")
    .map(rule => rule.trim().replace(/^(max-[a-z-]+) ?: ?/, "$1:").replace(/^unavailable_after ?:/, "unavailable_after:"))
    .filter(rule => ROBOTS_RULE.test(rule));
}

/** What a page's robots rules come down to: nothing at all unless one of them says more than "index, follow". */
function effectiveRobots(rules) {
  if (rules.every(rule => PERMISSIVE_ROBOTS.has(rule))) return [];
  const stated = new Set(rules);
  const none = stated.has("none");
  const overruled = []; // "all" means "index, follow", so either restriction overrules it
  if (none || stated.has("noindex")) overruled.push("index", "all");
  if (none || stated.has("nofollow")) overruled.push("follow", "all");
  for (const rule of overruled) stated.delete(rule);
  return [...stated];
}

/** The different URLs among a page's declared canonicals, each as it was first declared. */
function distinctCanonicals(hrefs, base) {
  const unique = new Map();
  for (const href of hrefs) {
    const url = resolveUrl(href, base, true);
    if (url === null) continue;
    const key = httpHref(url);
    if (!unique.has(key)) unique.set(key, url);
  }
  return [...unique.values()];
}

// ---------------------------------------------------------------------------
// Tree

/** Whether an element hides its subtree, see hidesElement(). */
const selfHidden = node => hidesElement(node.name, name => (node.attrs[name] === undefined ? undefined : decodeAttribute(node.attrs[name])));

/** Whether an element announces changes: its label describes a state, not the page. */
const isLive = node => node.attrs["aria-live"] !== undefined || node.name === "output" || LIVE_ROLES.has(token(node, "role"));

function makeNode(name, attrs, parent) {
  return {
    name,
    attrs,
    parent,
    children: [], // strings (decoded text) and nodes
    skip: parent !== null && parent.skip, // never rendered; such nodes are not attached to the tree
    foreign: parent !== null && parent.foreign, // <svg>, <math> or inside one
    metadata: parent === null || parent.metadata, // whether a <meta>, <link> or <base> in it is the page's own
    inertBase: parent !== null && parent.inertBase, // <template>, <noscript> or inside one
    ambiguousBase: parent !== null && parent.ambiguousBase, // where parsers disagree on whether a <base> counts
    live: parent !== null && parent.live, // a live region or inside one
    title: null, // the first <title> of an <svg>
    labelled: false, // its only content is its accessible name
    hasBlock: false, // an inline element that contains a block element
    drop: false, // rendered elsewhere (a footnote definition) or not at all (its backlinks)
    ref: null, // the footnote an <a> refers to
    id: null, // its decoded id, once isPermalink() has asked for it
  };
}

/** Stands for a form control between other content. `drop` hides it from everything but inlineAll(). */
const GAP = { ...makeNode("#gap", {}, null), drop: true };

/**
 * Build the element tree of the rendered page from html.mjs tokens. This is a
 * small part of WHATWG tree construction: enough for hidden subtrees, lists and
 * tables to end where a browser ends them.
 */
function buildTree(tokens, stats) {
  const root = makeNode("#root", {}, null);
  const doc = { root, buttons: [], title: "", canonicals: [], robots: [], baseHref: undefined, ambiguousBase: false };
  const open = new OpenElements(root);
  const { stack } = open;
  let titleNode = null;

  const top = () => open.top;
  const attach = (parent, child) => {
    parent.children.push(child);
    if (!BLOCK.has(child.name) && !child.hasBlock) return;
    for (let up = parent; up !== null && !up.hasBlock; up = up.parent) {
      up.hasBlock = true;
      if (BLOCK.has(up.name)) break;
    }
  };

  /** A second <a> ends the first one, as nested links do not exist. */
  const endOpenLink = () => {
    let blockBetween = false;
    for (let k = stack.length - 1; k > 0; k--) {
      const element = stack[k];
      if (element.name === "a") {
        if (blockBetween) delete element.attrs.href; // it swallowed whole blocks: keep the text, lose that link
        else open.closeFrom(k);
        return;
      }
      if (SCOPE.has(element.name)) return;
      if (BLOCK.has(element.name)) blockBetween = true;
    }
  };

  const onStartTag = t => {
    const { name, attrs } = t;
    if (name === "html" || name === "body") {
      if (selfHidden({ name, attrs })) root.skip = true;
      return;
    }
    if (name === "head") return;

    open.beforeStart(name);
    const parentIsForeign = top().foreign;
    if (!parentIsForeign && name === "a") endOpenLink();

    const parent = top();
    const node = makeNode(name, attrs, parent);
    if (isLive(node)) node.live = true;
    const hidden = parent.skip || selfHidden(node);
    if (!hidden && CONTROLS.has(name) && token(node, "type") !== "hidden") parent.children.push(GAP);
    if (VOID.has(name)) {
      if (name === "meta") {
        // Crawlers obey it anywhere in the page: outside <head>, and in hidden elements.
        if (parent.metadata && token(node, "name") === "robots") append(doc.robots, robotsRules(attr(node, "content") ?? ""));
      } else if (name === "base") {
        if (attrs.href !== undefined && doc.baseHref === undefined) {
          if (!parent.inertBase && parent.ambiguousBase) doc.ambiguousBase = true; // for declared actions only
          if (parent.metadata) doc.baseHref = attrs.href;
        }
      } else if ((name === "br" || name === "hr" || name === "img") && !hidden) {
        attach(parent, node);
        if (name === "img") stats.visibleCharsBefore += countVisible(cleanText(attrs.alt ?? ""));
      }
      return;
    }
    // Only its accessible name can be rendered, see nameLabelled().
    if (!hidden && GRAPHICS.has(name) && token(node, "role") === "img") attach(parent, node);
    else if (!hidden && name === "svg" && !parentIsForeign && attrs.role === undefined && (inQualifier(parent) || open.findOpen(CELLS, TABLE) !== -1)) {
      attach(parent, node);
    }
    if (name === "svg" || name === "math") {
      node.foreign = true;
      node.ambiguousBase = false;
    } else if (node.foreign ? FOREIGN_HTML.has(name) : name === "select") node.ambiguousBase = true;
    if (!node.foreign && (name === "template" || name === "noscript")) node.inertBase = true;
    if (NO_METADATA.has(name)) node.metadata = false;
    if (node.foreign && t.selfClosing) return;
    if (name === "title" && !parentIsForeign && !parent.skip) titleNode ??= node;
    if (name === "title" && parent.name === "svg" && !selfHidden(node)) parent.title ??= node;
    // Declarative Shadow DOM renders without script; any other <template> is inert.
    const inertTemplate = name === "template" && !/^(?:open|closed)$/i.test(attrs.shadowrootmode ?? "");
    // A button can hold the only price, FAQ question or column label. Render
    // its visible children as prose, never its value, handler or form target.
    const skipped = SKIPPED.has(name) && name !== "button";
    if (name === "button" && !hidden) {
      // Nested controls are ambiguous. Never measure their same text once per
      // level of nesting or let one control stand in for the other.
      if (stack.some(ancestor => ancestor.name === "button")) throw new Bail("poor_conversion");
      doc.buttons.push(node);
    }
    if (skipped || name === "title" || inertTemplate || hidden) node.skip = true;
    if (!node.skip) attach(parent, node);
    stack.push(node);
    if (stack.length > MAX_DEPTH) throw new Bail("too_deep");
  };

  const onEndTag = name => {
    if (name === "br" && !top().skip) attach(top(), makeNode("br", {}, top())); // </br> is a <br>
    open.end(name);
  };

  for (const t of tokens) {
    if (t.inert) continue; // everything in or on an inert <template>
    if (t.kind === "script" || t.kind === "style") continue; // read for the page's forms only
    if (t.kind === "link") {
      const link = makeNode("link", t.attrs, top());
      if (link.metadata && token(link, "rel").split(/\s+/).includes("canonical")) doc.canonicals.push(t.attrs.href);
    } else if (t.kind === "tag") {
      if (t.end) onEndTag(t.name);
      else onStartTag(t);
    } else if (titleNode !== null && top() === titleNode) {
      doc.title += cleanText(t.text);
    } else if (top().name === "title" && top().parent.title === top()) {
      top().children.push(cleanText(t.text));
    } else if (!top().skip) {
      const value = cleanText(t.text);
      const { children } = top();
      if (isText(children[children.length - 1])) children[children.length - 1] += value;
      else children.push(value);
      stats.visibleCharsBefore += countVisible(value);
    }
  }
  return doc;
}

const isText = child => typeof child === "string";
const contentOf = node => node.children.filter(child => !(isText(child) ? isBlank(child) : child.drop));

/** All text below a node, without dropped subtrees. */
function textOf(node) {
  let out = "";
  for (const child of node.children) {
    if (isText(child)) out += child;
    else if (child.name === "br") out += "\n";
    else if (!child.drop) out += BLOCK.has(child.name) ? `\n${textOf(child)}\n` : textOf(child);
  }
  return out;
}

/** Whether there is text other than whitespace below a node, without dropped subtrees and those `except` matches. */
const hasText = (node, except = () => false) =>
  node.children.some(child => (isText(child) ? !isBlank(child) : !child.drop && !except(child) && hasText(child, except)));

const showsPicture = node =>
  node.children.some(child => !isText(child) && !child.drop && (child.name === "img" || token(child, "role") === "img" || showsPicture(child)));

/**
 * Whether an <a> is the link sign of the section around it, which documentation
 * generators add to every heading: it leads to an element that contains it, and
 * shows nothing, a zero-width space or one of "#", "\u00b6" and "\u00a7".
 */
function isPermalink(node) {
  if (node.name !== "a" || node.ref !== null) return false;
  const target = fragmentOf(node);
  if (target === "" || !/^[#\u00b6\u00a7]?$/.test(textOf(node).replace(ZERO_WIDTH, "").trim()) || showsPicture(node)) return false;
  for (let up = node.parent; up !== null; up = up.parent) if ((up.id ??= attr(up, "id") ?? "") === target) return true;
  return false;
}

// A single missing price can be far less than 1% of a page. Check these labels
// separately, before adding any generated text. Search in order so duplicates
// each need a match and a long page is never rescanned once per button.
const buttonText = text => text.replace(/[\s\\*_`~[\]()|#\u200b\u2060\ufeff]/gu, "");
function keptButtons(body, labels, notes) {
  if (labels.size === 0) return true;
  const moved = new Set(notes.map(note => note.definition));
  const rendered = buttonText(body);
  let from = 0;
  for (const [button, label] of labels) {
    // A price elsewhere (even in an href) cannot replace a button hidden by
    // a footnote reference or other dropped subtree. Definitions move intact.
    for (let node = button; node && !moved.has(node); node = node.parent) {
      if (node.drop || node.ref !== null) return false;
    }
    const start = rendered.indexOf(label, from);
    if (start < 0) return false;
    from = start + label.length;
  }
  return true;
}

/**
 * Give elements that show only a picture their explicit accessible name as text:
 * links (an icon in a call to action) and role="img" (a check mark in a table).
 * Visible content always wins, and the label of a live region is never used.
 * A self-named <svg> without a role can also fill an empty cell or qualify
 * the text of a list item or a callout.
 * Returns whether the node has any content.
 */
function nameLabelled(node, base, stats) {
  if (CODE.has(node.name) || PREFORMATTED.has(node.name)) return hasText(node); // a label is not code
  if (isPermalink(node)) {
    node.drop = true;
    return false;
  }
  const icon = canHaveQualifier(node) ? leadingIcon(node) : null;
  let visible = node.ref !== null || (node.name === "img" && !isBlank(cleanText(node.attrs.alt ?? "")));
  for (const child of node.children) {
    if (isText(child)) visible ||= !isBlank(child.replace(ZERO_WIDTH, ""));
    else if (!child.drop && nameLabelled(child, base, stats)) visible = true;
  }
  if (visible) {
    if (icon) {
      const prose = collapse(textOf(node).replace(ZERO_WIDTH, "")).trim().toLowerCase();
      const label = labelOf(icon).toLowerCase();
      // A leading "No" icon is meaningful even on a feature called "Notifications".
      const repeated = prose.startsWith(label) && !/^[\p{L}\p{N}\p{M}_]/u.test(prose.slice(label.length));
      if (prose && !repeated && showLabel(icon, stats)) icon.drop = false;
    }
    return true;
  }
  const isImage = token(node, "role") === "img";
  if ((isImage || (node.name === "a" && resolveUrl(node.attrs.href, base, false) !== null)) && showLabel(node, stats)) return true;
  if (CELLS.has(node.name) && showUnmarkedGraphics(node, stats)) return true;
  if (GRAPHICS.has(node.name)) node.drop = true;
  return false;
}

/** The accessible name of a node, or "" when it has none or announces changes. */
const labelOf = node =>
  node.live ? "" : collapse(cleanText(node.attrs["aria-label"] ?? "")).trim() || (node.title === null ? "" : collapse(textOf(node.title)).trim());

/** Give a node its accessible name as its only content. Returns whether it has one that may be used. */
function showLabel(node, stats) {
  const label = labelOf(node);
  if (label === "") return false;
  node.children = [label];
  node.labelled = true;
  stats.visibleCharsBefore += countVisible(label);
  return true;
}

/**
 * A leading check or cross can be the only distinction between included and
 * excluded features. Read the publisher's own name, never the drawing or the
 * callout type. Accept a single plain wrapper around the icon. When competing
 * icons disagree (often CSS selects one), leave the whole page in HTML.
 */
function leadingIcon(node) {
  let icon = null;
  const names = new Set();
  prefix: for (const child of contentOf(node)) {
    const group = iconWrapper(child) ? contentOf(child) : [child];
    for (const part of group) {
      if (part.name !== "svg") break prefix;
      const label = labelOf(part);
      if (!label || part.attrs["aria-labelledby"] !== undefined) continue;
      names.add(label.toLowerCase());
      if (part.attrs.role === undefined) icon ??= part;
    }
  }
  if (names.size > 1) throw new Bail("poor_conversion");
  return icon;
}

/**
 * Name every <svg> below a table cell that shows nothing else. Not when the names
 * differ: of a check and a cross, CSS probably shows one. Returns whether any has a name.
 */
function showUnmarkedGraphics(cell, stats) {
  const named = [];
  const collect = node => {
    for (const child of node.children) {
      if (isText(child) || child.name === "table") continue;
      if (child.name === "svg") {
        if (labelOf(child) !== "") named.push(child);
      } else if (!child.drop) collect(child);
    }
  };
  collect(cell);
  if (named.length === 0 || new Set(named.map(labelOf)).size > 1) return false;
  for (const node of named) {
    showLabel(node, stats);
    node.drop = false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Footnotes

const NOTE_ID = /^(?:user-content-)?fn|^cite_note/i;
const NOTE_REF_ID = /^(?:user-content-)?fnref|^cite_ref/i;

function fragmentOf(node) {
  const href = (attr(node, "href") ?? "").trim();
  if (href[0] !== "#") return "";
  try {
    return decodeURIComponent(href.slice(1));
  } catch {
    return href.slice(1);
  }
}

/** Whether an <a> inside a definition only leads back to its reference. */
function isBacklink(node) {
  const target = fragmentOf(node);
  if (target === "") return false;
  if (token(node, "role") === "doc-backlink" || node.attrs["data-footnote-backref"] !== undefined) return true;
  if (classes(node).some(name => name === "footnote-backref" || name === "footnote-back")) return true;
  return NOTE_REF_ID.test(target) && (textOf(node).match(/\p{L}/gu)?.length ?? 0) <= 2;
}

/**
 * Pair footnote references with their definitions. Matched definitions leave
 * the page flow (`drop`) and are returned in order of first reference.
 */
function linkFootnotes(root) {
  const definitions = new Map(); // id -> node
  const refs = [];
  const boxes = [];
  const scan = (node, inNotes, inSup) => {
    for (const child of node.children) {
      if (isText(child)) continue;
      const role = token(child, "role");
      const isBox = role === "doc-endnotes" || child.attrs["data-footnotes"] !== undefined || classes(child).includes("footnotes");
      if (isBox) boxes.push(child);
      const id = attr(child, "id") ?? "";
      if (id !== "" && !definitions.has(id)) {
        const isNote = role === "doc-endnote" || role === "doc-footnote" || (child.name === "li" && (inNotes || NOTE_ID.test(id)));
        if (isNote) definitions.set(id, child);
      }
      if (child.name === "a" && (inSup || role === "doc-noteref" || child.attrs["data-footnote-ref"] !== undefined)) refs.push(child);
      scan(child, inNotes || isBox, inSup || child.name === "sup");
    }
  };
  scan(root, false, false);

  const dropBacklinks = node => {
    for (const child of node.children) {
      if (isText(child)) continue;
      if (child.name === "a" && isBacklink(child)) child.drop = true;
      else dropBacklinks(child);
    }
  };
  const notes = new Map(); // definition -> note, or null when it has no content
  const labels = new Map(); // label -> number of times it was wanted
  for (const ref of refs) {
    const definition = definitions.get(fragmentOf(ref));
    if (definition === undefined) continue;
    if (!notes.has(definition)) {
      dropBacklinks(definition);
      if (!hasText(definition)) {
        notes.set(definition, null);
        continue;
      }
      const shown = textOf(ref).trim().replace(/^[[(]/, "").replace(/[\])]$/, "");
      const base = /^[\p{L}\p{N}_.-]{1,32}$/u.test(shown) ? shown : String(notes.size + 1);
      let label = base;
      while (labels.has(label)) {
        const n = labels.get(base) + 1; // articles on one page may each count from 1
        labels.set(base, n);
        label = `${base}-${n}`;
      }
      labels.set(label, 1);
      notes.set(definition, { label, definition });
      definition.drop = true;
    }
    ref.ref = notes.get(definition);
  }
  // A notes section left with only its heading has nothing more to say.
  for (const box of boxes) if (notes.size > 0 && !hasText(box, child => HEADINGS.has(child.name))) box.drop = true;
  return [...notes.values()].filter(note => note !== null);
}

// ---------------------------------------------------------------------------
// Inline content
//
// Inline rendering produces a flat list of segments; serialize() then collapses
// whitespace, places spaces and escapes text once the neighbours are known:
//   { k: "t", v, b }    text; `b` is set in link text, where brackets are escaped
//   { k: "x", v }       finished visible Markdown: a code span, image or footnote reference
//   { k: "m", v }       link punctuation
//   { k: "o"|"c", v, pair }  an emphasis delimiter that opens or closes
//   { k: "sup", v, b }  a numeric superscript
//   { k: "raised" }     the start of any superscript, which must not run into a price
//   { k: "gap", after } a space, if two words would otherwise be glued together. After struck text
//                       (`after` is set) not before a superscript, and with "price" only before a currency sign
//   { k: "br" }         a line break
//
// `ctx` carries `env` (base URL, stats, output limit) and what encloses the
// content: `link`, `cell` (of a table), `flat` (everything stays on one line) and
// the open emphasis.

const text = (v, ctx) => ({ k: "t", v, b: ctx.link });
const append = (to, segs) => {
  for (const seg of segs) to.push(seg);
  return to;
};

/** Split off leading and trailing whitespace, which must stay outside delimiters. */
function hoist(segs) {
  const lead = [];
  const trail = [];
  let from = 0;
  let to = segs.length;
  for (; from < to; from++) {
    const seg = segs[from];
    if (seg.k === "gap" || seg.k === "raised") {
      lead.push(seg);
      continue;
    }
    if (seg.k === "t") {
      let n = 0;
      while (n < seg.v.length && isSpace(seg.v[n])) n++;
      if (n > 0) lead.push({ ...seg, v: " " });
      if (n === seg.v.length) continue;
      if (n > 0) segs[from] = { ...seg, v: seg.v.slice(n) };
    } else if (seg.k === "br") {
      lead.push(seg);
      continue;
    }
    break;
  }
  for (; to > from; to--) {
    const seg = segs[to - 1];
    if (seg.k === "raised") continue;
    if (seg.k === "gap") {
      trail.push(seg);
      continue;
    }
    if (seg.k === "t") {
      let n = seg.v.length;
      while (n > 0 && isSpace(seg.v[n - 1])) n--;
      if (n < seg.v.length) trail.push({ ...seg, v: " " });
      if (n === 0) continue;
      if (n < seg.v.length) segs[to - 1] = { ...seg, v: seg.v.slice(0, n) };
    } else if (seg.k === "br") {
      trail.push(seg);
      continue;
    }
    break;
  }
  return { lead, core: segs.slice(from, to), trail: trail.reverse() };
}

function wrap(mark, segs) {
  const { lead, core, trail } = hoist(segs);
  if (core.length === 0) return append(lead, trail);
  const pair = { dropped: false };
  lead.push({ k: "o", v: mark, pair });
  append(lead, core);
  lead.push({ k: "c", v: mark, pair });
  return append(lead, trail);
}

/**
 * Keep a struck price apart from its neighbours where its "~~" would have no effect,
 * so that an old price never reads as a current one: delimiters between a word and
 * the "$" of "$29" stay literal. Between digits and letters they work, and a change
 * inside a number or word stays in one piece: "$1<del>5</del><ins>9</ins>,000".
 */
function struck(node, segs) {
  const shown = textOf(node).trim();
  if (shown === "") return segs;
  return [...(isPunct(shown[0]) ? [{ k: "gap" }] : []), ...segs, { k: "gap", after: isPunct(lastChar(shown)) ? "any" : "price" }];
}

/** Elements that look separate on the page even with no whitespace between their tags. */
function mayNeedGap(left, right) {
  if (left === "sup" || right === "sup" || left === "sub" || right === "sub") return false;
  if (left === "a" || right === "a" || left === "label" || right === "label") return true;
  if ((STRUCK.has(left) && PRICE_PARTS.has(right)) || (PRICE_PARTS.has(left) && STRUCK.has(right))) return true;
  return (left === "span" && right === "span") || (CODE.has(left) && CODE.has(right));
}

/** Count work that nesting multiplies, up to a limit. */
function spend(ctx, amount) {
  if ((ctx.env.work += amount) > MAX_INLINE_WORK) throw new Bail("too_deep");
}

function inlineAll(children, ctx) {
  const out = [];
  let previous = null; // the element directly before, with no text between
  for (const child of children) {
    if (isText(child)) {
      out.push(text(child, ctx));
      previous = null;
      continue;
    }
    if (child === GAP) out.push({ k: "gap" });
    if (child.drop) continue;
    const segs = inlineNode(child, ctx);
    spend(ctx, segs.length);
    if (segs.length === 0) continue;
    if (child.labelled || (previous !== null && mayNeedGap(previous, child.name))) out.push({ k: "gap" });
    append(out, segs);
    if (child.labelled || child.name === "button") out.push({ k: "gap" });
    previous = child.name;
  }
  return out;
}

/** Whether an <a> becomes a link or a footnote reference here. */
const rendersLink = (node, ctx) =>
  node.name === "a" && (node.ref !== null || (!ctx.link && resolveUrl(node.attrs.href, ctx.env.base, false) !== null));

/** Whether a node renders as nothing but text. */
const isTextOnly = (node, ctx) => {
  spend(ctx, node.children.length);
  return node.children.every(child => isText(child) || child.drop || (child.name !== "img" && !rendersLink(child, ctx) && isTextOnly(child, ctx)));
};

function inlineNode(node, ctx) {
  const { name } = node;
  if (node.labelled && name !== "a") return inlineAll(node.children, ctx); // <i role="img"> is no emphasis
  switch (name) {
    case "br":
      return [ctx.flat ? text(" ", ctx) : { k: "br" }];
    case "hr":
      return [text(" ", ctx)];
    case "img":
      return imageSegments(node, ctx);
    case "a":
      return linkSegments(node, node.children, ctx);
    case "strong":
    case "b":
      return ctx.strong ? inlineAll(node.children, ctx) : wrap("**", inlineAll(node.children, { ...ctx, strong: true, flat: true }));
    case "em":
    case "i":
      return ctx.em ? inlineAll(node.children, ctx) : wrap("*", inlineAll(node.children, { ...ctx, em: true, flat: true }));
    case "del":
    case "s":
    case "strike":
      return ctx.del ? inlineAll(node.children, ctx) : struck(node, wrap("~~", inlineAll(node.children, { ...ctx, del: true, flat: true })));
    case "q":
      return [text('"', ctx), ...inlineAll(node.children, ctx), text('"', ctx)]; // browsers draw these quotes
    case "sup": {
      // "10<sup>2</sup>" is not 102. Ordinals and marks (1st, TM) read fine as plain text.
      const value = textOf(node).trim();
      if (/^(?:[-+\u2212]?\d[\d.,]*|[-+\u2212]?[knxy])$/.test(value) && isTextOnly(node, ctx)) {
        return [{ k: "raised", note: ctx.env.notes.has(value) ? value : null }, { k: "sup", v: value, b: ctx.link }];
      }
      const segs = inlineAll(node.children, ctx);
      return value === "" ? segs : append([{ k: "raised" }], segs);
    }
  }
  if (CODE.has(name) || PREFORMATTED.has(name)) return codeSegments(node, ctx);
  const segs = inlineAll(node.children, ctx);
  return BLOCK.has(name) ? [text(" ", ctx), ...segs, text(" ", ctx)] : segs;
}

/** An <a> around `children`: a link, a footnote reference, or plain content when the target is unusable. */
function linkSegments(node, children, ctx) {
  if (node.ref !== null) return [{ k: "x", v: `[^${node.ref.label}]` }];
  const url = ctx.link ? null : resolveUrl(node.attrs.href, ctx.env.base, false);
  if (url === null) return inlineAll(children, ctx);
  const { lead, core, trail } = hoist(inlineAll(children, { ...ctx, link: true, flat: true }));
  if (core.length > 0) {
    ctx.env.stats.links++;
    lead.push({ k: "m", v: "[" });
    append(lead, core);
    lead.push({ k: "m", v: `](${destination(url, ctx)})` });
  }
  return append(lead, trail);
}

function imageSegments(node, ctx) {
  const alt = collapse(cleanText(node.attrs.alt ?? "")).trim();
  if (alt === "") return []; // decorative
  const url = resolveUrl(node.attrs.src, ctx.env.base, true);
  const image = url === null ? text(alt, ctx) : { k: "x", v: `![${escapeText(alt, "[", "]", true)}](${destination(url, ctx)})` };
  return [{ k: "gap" }, image, { k: "gap" }];
}

function longestBacktickRun(s) {
  let longest = 0;
  for (const run of s.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

function codeSegments(node, ctx) {
  // <code><a href>name()</a></code>: the link can only be kept around the code span.
  const content = contentOf(node);
  if (!ctx.link && content.length === 1 && content[0].name === "a" && content[0].ref === null) {
    const link = content[0];
    if (resolveUrl(link.attrs.href, ctx.env.base, false) !== null) return linkSegments(link, [{ ...node, children: link.children }], ctx);
  }
  const code = collapse(textOf(node));
  if (code === "") return [];
  if (ctx.cell && code.includes("\\|")) return [text(code, ctx)]; // a GFM cell cannot hold this as a code span
  const value = code.trim();
  const fence = "`".repeat(longestBacktickRun(value) + 1);
  const pad = value[0] === "`" || value[value.length - 1] === "`" ? " " : "";
  const span = { k: "x", v: `${fence}${pad}${value === "" ? " " : value}${pad}${fence}` };
  if (value === "") return [span];
  const segs = [span];
  if (code[0] === " ") segs.unshift(text(" ", ctx));
  if (code[code.length - 1] === " ") segs.push(text(" ", ctx));
  return segs;
}

/**
 * A function that returns the first visible character at or after a position: "x"
 * for finished Markdown, "" at a line break or the end. The positions must not
 * decrease, so that a long run of gaps is read only once. Its `raised` tells
 * whether that character is a raised number.
 */
function lookAhead(segs) {
  let at = -1;
  let found = "";
  const next = from => {
    if (from <= at) return found;
    found = "";
    next.raised = false;
    for (at = from; at < segs.length; at++) {
      const { k, v } = segs[at];
      if (k === "br") break;
      next.raised = k === "sup";
      if (k === "x") found = "x";
      else if ((k === "t" || k === "sup") && v !== "") found = v[0];
      if (found !== "") break;
    }
    return found;
  };
  next.raised = false;
  return next;
}

// The end of a price: "$23", "$1,200.", "\u20ac19", "$3m", "$4.5 billion", "$10-20", "USD 100", "100 USD", "19\u20ac",
// "$19/mo". A rate such as "$5/m" is left out, since "m\u00b2" is a unit.
const CURRENCY_CODE =
  "(?:USD|EUR|GBP|CAD|AUD|NZD|JPY|CNY|RMB|INR|CHF|SEK|NOK|DKK|PLN|CZK|HUF|RON|TRY|ILS|AED|SAR|ZAR|BRL|MXN|ARS|CLP|COP|KRW|SGD|" +
  "HKD|TWD|THB|IDR|MYR|PHP|VND|UAH|NGN|KES|EGP)";
const AMOUNT =
  "\\d(?:[\\d.,'\u2019]| (?=\\d{3}))*(?: ?(?:[kKmMbBtT]|[mM][mMnN]|[bB]n|[tT]n|[mM]ln|[bB]ln|[tT]rn|[tT]housand|[mM]illion|[bB]illion|[tT]rillion|[cC]rore|[lL]akh))?";
const PRICE_END = new RegExp(
  `(?:\\p{Sc}|\\b${CURRENCY_CODE} ?${AMOUNT}|\\p{Sc} ?[-\u2212]?${AMOUNT}(?: ?[-\u2010-\u2015] ?${AMOUNT})?|${AMOUNT} ?${CURRENCY_CODE})` +
    "\\+?(?: ?/ ?(?!(?:[mck]?m|ft|in|yd|mi)$)[a-zA-Z]+)*\\+? ?$",
  "u",
);

const MAY_BE_PRICE = /\p{Sc}|[A-Z]{3}/u; // much cheaper than PRICE_END, which needs one of these

/** Whether the superscript that starts at `from` begins with a digit outside any link. */
function startsWithDigit(segs, from) {
  for (let i = from; i < segs.length; i++) {
    const { k, v } = segs[i];
    if (k === "m" || k === "x" || k === "br") return false;
    if ((k === "t" || k === "sup") && !isBlank(v)) return /^[-+\u2212]?\d/.test(v.trimStart());
  }
  return false;
}

/**
 * The notes a page writes out itself, such as "<p><sup>1</sup> Billed annually.</p>":
 * the digits of superscripts that start a block or follow a <br>, before words. Only
 * an unbroken run from 1 counts, so a stray "2" proves nothing. Text such as "/mo"
 * belongs to a price.
 */
function writtenNotes(root) {
  const found = new Set();
  let lineStart = true;
  let marker = null; // the superscript that started this line
  const visit = node => {
    for (const child of node.children) {
      if (isText(child)) {
        if (isBlank(child)) continue;
        if (marker !== null && /\p{L}/u.test(child) && !/^\s*[/\u2044]/.test(child)) found.add(marker);
        lineStart = false;
        marker = null;
        continue;
      }
      if (child.drop) continue;
      if (child.name === "sup") {
        const value = textOf(child).trim();
        marker = lineStart && /^[1-9]$/.test(value) ? value : null;
        lineStart = false;
        continue;
      }
      const isBlock = BLOCK.has(child.name);
      if (isBlock || child.name === "br") [lineStart, marker] = [true, null];
      visit(child);
      if (isBlock) [lineStart, marker] = [false, null]; // what follows a block does not start its own
    }
  };
  visit(root);
  const notes = new Set();
  for (let n = 1; found.has(String(n)); n++) notes.add(String(n));
  return notes;
}

// What a price can be for that has no square or cube, unlike "$12/meter\u00b2".
const BILLED_PER = words(
  "mo mos mth month months monthly yr yrs year years yearly annually annum wk week weeks weekly day days daily night hr hrs hour hours min minute " +
    "user users seat seats member members agent agents editor editors person people pax guest guests student child adult employee employees contact contacts " +
    "customer customers lead leads license licence team workspace org organization organisation company account site domain device project room vehicle " +
    "call calls message messages email emails event events request requests token tokens transaction transactions order invoice ticket session kb mb gb tb " +
    "item unit piece each ea",
);

/**
 * Whether the digit raised after this price, which the page has a note for, could still
 * be something else: a power ("$10<sup>6</sup>", "$12/meter<sup>2</sup>"), the tenth of
 * a cent in a fuel price ("$3.45<sup>9</sup>"), or part of a longer number or fraction.
 * `next` is the text that follows, see textAfter().
 */
function mayNotBeNote(price, digit, next) {
  if (next === null || /^(?:[.,]?\d|\s*\u2044|\s*\/(?!\s*\p{L}))/u.test(next)) return true;
  if (digit === "1") return false;
  if (digit === "9" && /\d[.,]\d+ ?$/.test(price)) return true;
  if (/(?:^|[^\d.,])10 ?$/.test(price)) return true;
  const unit = /\/ ?([a-zA-Z]+)\+? ?$/.exec(price);
  return unit === null ? /m ?$/i.test(price) : (digit === "2" || digit === "3") && !BILLED_PER.has(unit[1].toLowerCase());
}

/** The first characters after the superscript at `at`, or null when another one follows with no words between. */
function textAfter(segs, at) {
  let out = "";
  for (let i = at + 1; i < segs.length && out.trim().length < 4; i++) {
    const { k, v } = segs[i];
    if (k === "br") break;
    if (k === "raised" || k === "sup") return /[\p{L}\p{N}]/u.test(out) ? out : null;
    if (k === "t" || k === "x") out = collapse(out + v.slice(0, 64));
  }
  return out;
}

const NO_GAP_AFTER = /[([{\u201c\u2018"'/\u2014\u2013\p{Sc}-]/u;
const NO_GAP_BEFORE = /[.,;:!?)\]}\u201d\u2019"'/%\u2026\u00b0\u2122\u00ae]/;
const needsGap = (left, right) =>
  left !== "" && right !== "" && !isSpace(right) && !NO_GAP_AFTER.test(left) && !NO_GAP_BEFORE.test(right) && !(right === "+" && /\d/.test(left));

/**
 * Render inline segments. The result has no leading, trailing or repeated
 * spaces. With `block`, it starts a block of its own, so text that would read as
 * a heading, list, quote, rule, fence or table is escaped at line starts.
 *
 * Throws when a number is raised right after a price: "$23<sup>99</sup>" may be
 * cents or a footnote, and neither "$2399" nor "$23^99" is what the page says. A
 * single digit that the page explains in a note of its own is that note: "$23[1]".
 */
function serialize(segs, block) {
  // Collapse whitespace across segments; `space` also holds at a line start.
  const pieces = [];
  let space = true;
  let last = "";
  let recent = ""; // the end of the text on this line
  let opened = false; // directly after the "[" of a link
  const nextVisible = lookAhead(segs);
  let noted = false; // the next superscript refers to a note
  const pushText = (v, b) => {
    pieces.push({ k: "t", v, b });
    last = v[v.length - 1];
    space = last === " ";
    recent = (recent + v.slice(-64)).slice(-64);
    opened = false;
  };
  const trimEnd = () => {
    const piece = pieces[pieces.length - 1];
    if (piece?.k === "t" && piece.v.endsWith(" ")) piece.v = piece.v.slice(0, -1);
  };
  segs.forEach((seg, i) => {
    switch (seg.k) {
      case "t": {
        const v = collapse(seg.v);
        const kept = space && v[0] === " " ? v.slice(1) : v;
        if (kept !== "") pushText(kept, seg.b);
        break;
      }
      case "gap":
        if (space) break;
        if (seg.after === undefined) {
          if (needsGap(last, nextVisible(i + 1))) pushText(" ", false);
        } else {
          const next = nextVisible(i + 1);
          if (nextVisible.raised || next === "" || (seg.after === "price" && !/\p{Sc}/u.test(next))) break;
          if (!isSpace(next) && !NO_GAP_BEFORE.test(next)) pushText(" ", false);
        }
        break;
      case "raised":
        if (MAY_BE_PRICE.test(recent) && PRICE_END.test(recent) && startsWithDigit(segs, i + 1)) {
          noted = seg.note !== null && seg.note !== undefined && !mayNotBeNote(recent, seg.note, textAfter(segs, i + 1));
          if (!noted) throw new Bail("ambiguous_price_superscript");
        }
        break;
      case "sup": {
        if (noted) {
          noted = false;
          pushText(`[${seg.v}]`, seg.b);
          break;
        }
        const starts = space || opened;
        pushText(starts ? seg.v : `^${seg.v}`, seg.b);
        if (starts && isWordChar(nextVisible(i + 1))) pushText(" ", seg.b);
        break;
      }
      case "br":
        trimEnd();
        pieces.push(seg);
        space = true;
        last = recent = "";
        break;
      case "x":
        pieces.push(seg);
        space = opened = false;
        last = "x";
        recent = seg.v.replace(/^`+|`+$/g, "").slice(-64); // a price may be set as code
        break;
      default:
        pieces.push(seg);
        if (seg.k === "m") opened = seg.v === "[";
    }
  });
  trimEnd();

  const lines = []; // { line, startsWithText }
  let line = "";
  let before = ""; // last character of `line`
  let startsWithText = false;
  const endLine = () => {
    lines.push({ line, startsWithText });
    line = before = "";
  };
  const kept = settleEmphasis(pieces);
  for (let i = 0; i < kept.length; i++) {
    const piece = kept[i];
    if (piece.k === "br") {
      endLine();
      continue;
    }
    if (line === "") startsWithText = piece.k === "t";
    let { v } = piece;
    // Two code spans that touch would read as one with a longer fence.
    if (piece.k === "x" && v[0] === "`" && kept[i - 1]?.k === "x" && before === "`") line += " ";
    if (piece.k === "t") {
      while (kept[i + 1]?.k === "t" && kept[i + 1].b === piece.b) v += kept[++i].v;
      v = escapeText(v, before, firstChar(kept[i + 1]), piece.b);
    }
    line += v;
    before = lastChar(v);
  }
  endLine();

  const mayDefine = lines.some(entry => entry.line.includes("]:"));
  const out = [];
  for (const entry of lines) {
    const escaped = block ? escapeLineStart(entry.line, entry.startsWithText, mayDefine) : entry.line;
    // Several breaks in a row are at most one blank line.
    if (escaped !== "" || (out.length > 0 && out[out.length - 1] !== "")) out.push(escaped);
  }
  if (out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

const lastChar = s => s[s.length - 1] ?? "";
const firstChar = piece => (piece === undefined || piece.k === "br" ? "" : (piece.v[0] ?? ""));

/**
 * Remove emphasis that CommonMark would print as literal asterisks, e.g.
 * `<b>Note:</b>text`: a delimiter next to punctuation needs whitespace or
 * punctuation on its other side. The text itself is never changed.
 */
function settleEmphasis(pieces) {
  if (!pieces.some(piece => piece.k === "o")) return pieces;
  const merged = [];
  for (const piece of pieces) {
    const before = merged[merged.length - 1];
    if (piece.k === "o" && before?.k === "c" && before.v === piece.v) {
      // <b>a</b><b>b</b> is one bold run.
      merged.pop();
      piece.pair.joined = before.pair;
    } else if (piece.k === "c" && piece.pair.joined) {
      let { pair } = piece;
      while (pair.joined) pair = pair.joined;
      merged.push({ ...piece, pair });
    } else {
      merged.push(piece);
    }
  }
  // Dropping a pair changes what its neighbours touch, so repeat until it settles.
  let current = merged;
  for (let round = 0; ; round++) {
    if (round === MAX_EMPHASIS_ROUNDS) return current.filter(piece => !isDelimiter(piece));
    const before = current.length;
    current.forEach((piece, i) => {
      if (isDelimiter(piece) && !isEffective(current, i)) piece.pair.dropped = true;
    });
    current = current.filter(piece => !isDelimiter(piece) || !piece.pair.dropped);
    if (current.length === before) return current;
  }
}
const isDelimiter = piece => piece !== undefined && (piece.k === "o" || piece.k === "c");
const isStar = piece => isDelimiter(piece) && piece.v !== "~~";

/** Whether the delimiter at `i` can open or close emphasis (CommonMark's flanking rules). */
function isEffective(pieces, i) {
  const { k } = pieces[i];
  const opens = k === "o";
  // Adjacent star delimiters of the same kind form one run.
  const beyondRun = step => {
    let j = i + step;
    while (isStar(pieces[i]) && isStar(pieces[j]) && pieces[j].k === k) j += step;
    return pieces[j];
  };
  const left = beyondRun(-1);
  const right = beyondRun(1);
  // `*a***b**`: two different runs that touch cannot be told apart.
  if (opens && isStar(pieces[i]) && isStar(left)) return false;
  const leftChar = left === undefined || left.k === "br" ? "" : lastChar(left.v);
  const inner = opens ? firstChar(right) : leftChar;
  const outer = opens ? leftChar : firstChar(right);
  if (inner === "" || isSpace(inner)) return false;
  // Parsers disagree on whether an emoji counts as punctuation: assume the worse.
  return (!isPunct(inner) && !isSurrogate(inner)) || outer === "" || isSpace(outer) || isPunct(outer);
}

/**
 * Escape characters that would become Markdown or raw HTML. `before` and
 * `after` are the characters around `s`. Only what could take effect is escaped:
 * "$19", "D&O", "snake_case", "5 * 3" and bare URLs stay readable.
 */
function escapeText(s, before, after, brackets) {
  return s.replace(/\bhttps?:\/\/[^\s<>[\]\\`*|"&]+|[\\`<[\]&!]|\*+|_+|~+/gi, (match, at) => {
    const prev = at > 0 ? s[at - 1] : before;
    const next = s[at + match.length] ?? after;
    const escaped = () => match.replace(/./g, "\\$&");
    switch (match[0]) {
      case "h":
      case "H":
        return match;
      case "`":
        return "\\`";
      case "\\":
        return next === "" || /[!-/:-@[-`{-~]/.test(next) ? "\\\\" : match;
      case "<":
        return /[a-zA-Z/!?]/.test(next) ? "\\<" : match;
      case "!":
        return next === "[" ? "\\!" : match; // would turn a link into an image
      case "[":
        return brackets || next === "^" ? "\\[" : match;
      case "]":
        return brackets || next === "(" ? "\\]" : match;
      case "&":
        // Text that spells a character reference; Markdown would decode it again.
        return /^&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/.test(s.slice(at, at + 34)) ? "\\&" : match;
      case "~":
        // "~5" is no delimiter, but "a~b" may close one.
        return match.length > 1 || next === "~" || (prev !== "" && !isSpace(prev) && (prev === "~" || !isPunct(prev))) ? escaped() : match;
      case "_":
        if (isWordChar(prev) && isWordChar(next)) return match;
    }
    const open = prev === "" || isSpace(prev);
    const close = next === "" || isSpace(next);
    return open && close ? match : escaped(); // "*" or "_" on its own is no delimiter
  });
}

/**
 * Escape text at the start of a line that would open a block. `mayDefine`: the
 * paragraph contains "]:", so a leading "[" could start a link definition, which
 * renders as nothing.
 */
function escapeLineStart(line, startsWithText, mayDefine) {
  // A footnote reference before a colon would become a definition.
  if (!startsWithText) return line.replace(/^(\[\^[^\]]+\]):/, "$1\\:");
  if (/^(?:>|#{1,6}(?: |$)|[-+*](?: |$)|\|)/.test(line) || (mayDefine && line[0] === "[")) return `\\${line}`;
  // Rules, heading underlines and table delimiter rows.
  if (/^(?:=+|(?:_ ?){3,}|(?:\* ?){3,}|[-:| ]+)$/.test(line)) return `\\${line}`;
  return line.replace(/^(\d{1,9})([.)])(?= |$)/, "$1\\$2");
}

// ---------------------------------------------------------------------------
// Blocks
//
// Block rendering returns a list of { type, text } without surrounding blank
// lines. Containers indent or prefix the lines of their content.

const isBlock = node => BLOCK.has(node.name) || (node.hasBlock && !CODE.has(node.name));
const joinBlocks = blocks => blocks.map(block => block.text).join("\n\n");

function renderBlocks(children, ctx) {
  const blocks = [];
  let run = [];
  const flush = () => {
    if (run.length === 0) return;
    const line = serialize(inlineAll(run, ctx), true);
    run = [];
    if (line !== "") blocks.push({ type: "p", text: line });
  };
  for (const child of children) {
    if (isText(child) || !isBlock(child)) {
      run.push(child);
    } else if (!child.drop) {
      flush();
      append(blocks, renderBlock(child, ctx));
    }
  }
  flush();
  return blocks;
}

function renderBlock(node, ctx) {
  const { name } = node;
  if (node.labelled && name !== "a" && !HEADINGS.has(name)) return renderBlocks(node.children, ctx);
  if (HEADINGS.has(name)) return renderHeading(node, inlineAll(node.children, { ...ctx, flat: true }), ctx);
  if (LISTS.has(name)) return renderList(node, ctx);
  if (PREFORMATTED.has(name)) return renderCode(node);
  switch (name) {
    case "hr":
      return [{ type: "hr", text: "---" }];
    case "li": // outside any list
      return renderList({ ...node, name: "ul", children: [node] }, ctx);
    case "dl":
      return renderDefinitions(node, ctx);
    case "table":
      return renderTable(node, ctx);
    case "blockquote": {
      const quoted = joinBlocks(renderBlocks(node.children, ctx));
      return quoted === "" ? [] : [{ type: "quote", text: prefixLines(quoted, "> ", "> ", ">", ctx) }];
    }
    case "summary": {
      if (hasHeading(node)) break; // already stands out, and stays a heading
      const label = serialize(wrap("**", inlineAll(node.children, { ...ctx, flat: true, strong: true })), true);
      return label === "" ? [] : [{ type: "p", text: label }];
    }
    case "a": {
      // A link around blocks is one line of link text, except that a lone heading stays a heading.
      if (node.ref === null && resolveUrl(node.attrs.href, ctx.env.base, false) === null) break;
      const heading = loneHeading(node);
      if (heading !== null) return renderHeading(heading, linkSegments(node, heading.children, { ...ctx, flat: true }), ctx);
      const line = serialize(inlineNode(node, ctx), true);
      return line === "" ? [] : [{ type: "p", text: line }];
    }
  }
  return renderBlocks(node.children, ctx);
}

const hasHeading = node => node.children.some(child => !isText(child) && (HEADINGS.has(child.name) || hasHeading(child)));

function loneHeading(node) {
  const content = contentOf(node);
  if (content.length !== 1 || isText(content[0])) return null;
  return HEADINGS.has(content[0].name) ? content[0] : loneHeading(content[0]);
}

function headingBlock(level, segs, stats) {
  // Trailing "#"s would be read as a closing sequence.
  const title = serialize(segs, false).replace(/(^| )(#+)$/, "$1\\$2");
  if (title === "") return [];
  stats.headings++;
  return [{ type: "h", text: `${"#".repeat(level)} ${title}` }];
}

function renderHeading(node, segs, ctx) {
  const blocks = headingBlock(Number(node.name[1]), segs, ctx.env.stats);
  if (node.name === "h1" && blocks.length > 0) ctx.env.hasH1 = true;
  return blocks;
}

function prefixLines(s, first, rest, blank, ctx) {
  const out = s
    .split("\n")
    .map((line, i) => (i === 0 ? first + line : line === "" ? blank : rest + line))
    .join("\n");
  if (out.length > ctx.env.maxBytes) throw new Bail("output_too_large");
  return out;
}

function renderCode(node) {
  const parts = [];
  const endLine = () => {
    if (parts.length > 0 && !parts[parts.length - 1].endsWith("\n")) parts.push("\n");
  };
  const collect = children => {
    for (const child of children) {
      if (isText(child)) {
        if (child !== "") parts.push(child);
      } else if (child.name === "br") {
        parts.push("\n");
      } else if (!child.drop) {
        // Highlighters may put every line in a block of its own.
        const ownLine = BLOCK.has(child.name);
        if (ownLine) endLine();
        collect(child.children);
        if (ownLine) endLine();
      }
    }
  };
  collect(node.children);
  let code = parts.join("").replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\f/g, "").replace(/\u00a0/g, " ");
  // The parser ignores a newline right after <pre>; the last one ends the last line.
  if (isText(node.children[0]) && code[0] === "\n") code = code.slice(1);
  if (code.endsWith("\n")) code = code.slice(0, -1);
  if (isBlank(code)) return [];
  const fence = "`".repeat(Math.max(3, longestBacktickRun(code) + 1));
  return [{ type: "code", text: `${fence}${codeLanguage(node)}\n${code}\n${fence}` }];
}

function codeLanguage(pre) {
  const code = pre.children.find(child => child.name === "code");
  for (const node of [code, pre]) {
    if (node === undefined) continue;
    const named = /(?:^|\s)lang(?:uage)?-(\S+)/.exec(attr(node, "class") ?? "")?.[1] ?? attr(node, "data-language");
    if (named !== undefined && /^[a-zA-Z0-9_+-]{1,32}$/.test(named)) return named;
  }
  return "";
}

/**
 * Join list items. A nested list follows its item's text directly; an item with
 * several blocks makes the whole list loose. `items` are { marker, blocks }.
 */
function listBlock(items, ctx) {
  const rendered = [];
  for (const { marker, blocks } of items) {
    if (blocks[0]?.type === "hr") blocks.shift(); // "- ---" is a rule, not an item
    if (blocks.length === 0) continue;
    let body = blocks[0].text;
    for (let i = 1; i < blocks.length; i++) {
      // Only a bullet or "1." may directly follow a paragraph.
      const nested = blocks[i].type === "list" && blocks[i - 1].type === "p" && /^(?:- |1\. )(?!\d+\. )/.test(blocks[i].text);
      body += (nested ? "\n" : "\n\n") + blocks[i].text;
    }
    rendered.push(prefixLines(body, marker, " ".repeat(marker.length), "", ctx));
  }
  if (rendered.length === 0) return [];
  const loose = rendered.some(item => item.includes("\n\n"));
  return [{ type: "list", text: rendered.join(loose ? "\n\n" : "\n") }];
}

const hasItem = node => node.children.some(child => !isText(child) && (child.name === "li" || (!LISTS.has(child.name) && hasItem(child))));

function renderList(node, ctx) {
  const items = []; // { li, content }
  const collect = parent => {
    for (const child of parent.children) {
      if (isText(child) ? isBlank(child) : child.drop && child.name !== "li") continue;
      const previous = items[items.length - 1];
      if (child.name === "li") items.push({ li: child, content: child.drop ? [] : [...child.children] });
      else if (LISTS.has(child.name) && previous) previous.content.push(child); // <ul> directly in <ul>
      else if (!isText(child) && !LISTS.has(child.name) && hasItem(child)) collect(child);
      else if (previous && previous.li === null) previous.content.push(child);
      else items.push({ li: null, content: [child] });
    }
  };
  collect(node);

  const integer = value => (/^\s*\d{1,9}\s*$/.test(value ?? "") ? Number(value) : null);
  const reversed = node.attrs.reversed !== undefined;
  let n = integer(node.attrs.start) ?? (reversed ? items.length : 1);
  return listBlock(
    items.map(({ li, content }) => {
      n = integer(li?.attrs.value) ?? n;
      const marker = node.name === "ol" ? `${Math.max(0, n)}. ` : "- ";
      n += reversed ? -1 : 1;
      return { marker, blocks: renderBlocks(content, ctx) };
    }),
    ctx,
  );
}

/** <dl>: "- **Term:** definition", also with each group wrapped in a <div>. */
function renderDefinitions(node, ctx) {
  const groups = []; // { terms: [node], definitions: [children] }
  const collect = parent => {
    for (const child of parent.children) {
      if (isText(child) ? isBlank(child) : child.drop) continue;
      let group = groups[groups.length - 1];
      if (child.name === "dt") {
        if (!group || group.definitions.length > 0) groups.push((group = { terms: [], definitions: [] }));
        group.terms.push(child);
      } else if (child.name === "dd") {
        if (!group) groups.push((group = { terms: [], definitions: [] }));
        group.definitions.push(child.children);
      } else if (!isText(child) && child.children.some(inner => inner.name === "dt" || inner.name === "dd")) {
        collect(child);
      } else {
        groups.push({ terms: [], definitions: [[child]] });
      }
    }
  };
  collect(node);

  const items = groups.map(({ terms, definitions }) => {
    const label = [];
    for (const term of terms) {
      const { core } = hoist(inlineAll(term.children, { ...ctx, flat: true, strong: true }));
      if (core.length > 0) append(label.length > 0 ? append(label, [text(", ", ctx)]) : label, core);
    }
    const bodies = definitions.map(children => renderBlocks(children, ctx)).filter(blocks => blocks.length > 0);
    // Several definitions of one term are a nested list.
    const blocks = bodies.length > 1 ? listBlock(bodies.map(body => ({ marker: "- ", blocks: body })), ctx) : (bodies[0] ?? []);
    if (label.length === 0) return { marker: "- ", blocks };
    if (blocks.length > 0 && !/[:?!]$/.test(serialize(label, false))) label.push(text(":", ctx));
    const heading = serialize(wrap("**", label), true);
    if (blocks[0]?.type !== "p") return { marker: "- ", blocks: [{ type: "p", text: heading }, ...blocks] };
    return { marker: "- ", blocks: [{ type: "p", text: `${heading} ${blocks[0].text}` }, ...blocks.slice(1)] };
  });
  return listBlock(items, ctx);
}

/** The text of the only thing in a node when that is a <pre>, or null. */
function lonePre(node) {
  const content = contentOf(node);
  if (content.length !== 1 || isText(content[0])) return null;
  return PREFORMATTED.has(content[0].name) ? textOf(content[0]) : lonePre(content[0]);
}
const GUTTER_CLASS = /gutter|lineno|line-num|lntd/i;

/** Whether a cell holds the numbers of the lines of `code`, one for each. */
function isGutter(cell, numbers, code) {
  if (!/^\d+(?:\s+\d+)+$/.test(numbers)) return false;
  const all = numbers.split(/\s+/).map(Number);
  if (all[0] !== 1 && !GUTTER_CLASS.test(cell.attrs.class ?? "")) return false;
  const lines = code.replace(/\n$/, "").split("\n");
  // Browsers ignore a line break right after <pre>, so that one may not be numbered.
  return (all.length === lines.length || (lines[0] === "" && all.length === lines.length - 1)) && all.every((n, i) => n === all[0] + i);
}

/**
 * The cells to show when a table only sets code beside its line numbers, as Chroma,
 * Rouge and Pygments do, or null. In a table cell the code would be one line. The
 * numbers are left out only right before code with as many lines: any others may be
 * its output.
 */
function listingCells(rows, stats) {
  if (rows.length !== 1 || rows[0].some(cell => cell.name === "th")) return null;
  const codes = rows[0].map(lonePre);
  if (codes.includes(null) || !codes.some(code => code.trim().includes("\n"))) return null;
  return rows[0].filter((cell, i) => {
    if (i + 1 === codes.length || !isGutter(cell, codes[i].trim(), codes[i + 1])) return true;
    stats.visibleCharsBefore -= countVisible(codes[i]);
    return false;
  });
}

const span = (node, name, max) => {
  const value = Number.parseInt(node.attrs[name] ?? "", 10);
  return value > 0 ? Math.min(value, max) : 1;
};

function cellAlign(node) {
  const align = token(node, "align") || (/(?:^|;)\s*text-align\s*:\s*(left|center|right)\b/i.exec(attr(node, "style") ?? "")?.[1].toLowerCase() ?? "");
  return align === "left" ? ":---" : align === "center" ? ":---:" : align === "right" ? "---:" : "";
}

function renderTable(node, ctx) {
  const captions = [];
  const strays = []; // content outside any cell, which browsers move before the table
  const groups = { thead: [], tbody: [], tfoot: [] }; // lists of row groups
  const collectRow = (parent, row) => {
    for (const child of parent.children) {
      if (isText(child) ? isBlank(child) : child.drop) continue;
      if (child.name === "td" || child.name === "th") row.push(child);
      else strays.push(child);
    }
  };
  const collectRows = (parent, rows) => {
    let loose = null; // cells without a <tr>
    for (const child of parent.children) {
      if (isText(child) ? isBlank(child) : child.drop) continue;
      if (child.name === "td" || child.name === "th") {
        if (loose === null) rows.push((loose = []));
        loose.push(child);
        continue;
      }
      loose = null;
      if (child.name === "tr") {
        const row = [];
        collectRow(child, row);
        rows.push(row);
      } else if (parent === node && child.name === "caption") captions.push(child);
      else if (parent === node && ROW_GROUPS.has(child.name)) {
        const inner = [];
        groups[child.name].push(inner);
        collectRows(child, inner);
      } else if (child.name !== "colgroup") strays.push(child);
    }
  };
  const direct = [];
  groups.tbody.push(direct);
  collectRows(node, direct);

  const blocks = renderBlocks(strays, ctx);
  for (const caption of captions) append(blocks, renderBlocks(caption.children, ctx));

  const sections = [...groups.thead, ...groups.tbody, ...groups.tfoot];
  const allRows = sections.flat();
  // Tables used for layout: marked as such, or a single column without a header.
  const role = token(node, "role");
  if (role === "presentation" || role === "none" || allRows.every(row => row.length <= 1 && row[0]?.name !== "th")) {
    for (const row of allRows) for (const cell of row) append(blocks, renderBlocks(cell.children, ctx));
    return blocks;
  }

  const listing = listingCells(allRows.filter(row => row.length > 0), ctx.env.stats);
  if (listing !== null) {
    for (const cell of listing) append(blocks, renderBlocks(cell.children, ctx));
    return blocks;
  }

  const firstHead = groups.thead.flat().find(row => row.length > 0);
  const first = firstHead ?? allRows.find(row => row.length > 0);
  const hasHeader = firstHead !== undefined || first.every(cell => cell.name === "th" && token(cell, "scope") !== "row");
  const alignments = [];
  const lines = []; // arrays of rendered cells; the header is lines[0] when hasHeader
  let width = 0;
  for (const rows of sections) {
    const carried = []; // column -> further rows covered by a rowspan
    for (const row of rows) {
      if (row.length === 0) continue;
      const line = [];
      const skipCarried = () => {
        while (carried[line.length] > 0) {
          carried[line.length]--;
          line.push("");
        }
      };
      for (const cell of row) {
        skipCarried();
        const column = line.length;
        const isLabel = cell.name === "th" && !(hasHeader && row === first);
        const segs = inlineAll(cell.children, { ...ctx, cell: true, flat: true, strong: isLabel });
        line.push(serialize(isLabel ? wrap("**", segs) : segs, false).replace(/\|/g, "\\|"));
        const columns = span(cell, "colspan", MAX_COLSPAN);
        if (columns === 1) alignments[column] ||= cellAlign(cell);
        while (line.length < column + columns) line.push("");
        // rowspan="0" runs to the end of the row group.
        const further = cell.attrs.rowspan?.trim() === "0" ? rows.length : span(cell, "rowspan", 65_534) - 1;
        if (further > 0) for (let c = column; c < line.length && c < MAX_PADDED_COLUMNS; c++) carried[c] = further;
      }
      skipCarried();
      if (line.every(cell => cell === "") && !(hasHeader && row === first)) continue;
      width = Math.max(width, line.length);
      lines.push(line);
    }
  }
  if (lines.every(line => line.every(cell => cell === ""))) return blocks;

  const pad = line => {
    while (line.length < width && width <= MAX_PADDED_COLUMNS) line.push("");
    return line;
  };
  const header = hasHeader ? lines.shift() : [];
  while (header.length < width) header.push(""); // GFM drops cells beyond the header's width
  const toLine = line => `| ${line.join(" | ")} |`;
  const rule = Array.from(header, (_, column) => alignments[column] || "---");
  const table = [toLine(header), toLine(rule), ...lines.map(line => toLine(pad(line)))].join("\n");
  ctx.env.stats.tables++;
  blocks.push({ type: "table", text: table });
  return blocks;
}

// ---------------------------------------------------------------------------
// Document

function documentBase(doc, sourceUrl) {
  if (doc.baseHref === undefined) return sourceUrl;
  // <base href> changes what every relative link on the page means.
  const declared = httpUrl(decodeEntities(doc.baseHref).trim(), sourceUrl);
  return declared ?? sourceUrl;
}

function provenance(sourceUrl, canonical) {
  if (canonical === null) return sourceUrl === null ? "" : `Source: ${sourceUrl}`;
  if (sourceUrl === null || sameUrl(canonical, sourceUrl)) return `Canonical: ${canonical}`;
  return `Source: ${sourceUrl}\nCanonical: ${canonical}`;
}

/**
 * Convert a page to Markdown and report how it went. Never throws.
 *
 * `reason` is "ok", or why markdown is null: a fallback of inspectHtml()
 * ("empty_body", "too_large", "nul_byte", "malformed_html", "html_shell",
 * "streamed_suspense"), "too_many_tokens", "too_deep", "output_too_large",
 * "poor_conversion" (too much of the visible text went missing),
 * "ambiguous_price_superscript" (cents or a footnote?) or "conversion_error".
 *
 * `robotsDirectives` are the rules of every <meta name="robots"> in the page, in
 * lowercase, and `robots` is the same list as one string, e.g. "noindex, noai".
 * Markdown has no place for them, so a caller must send them as a header. They
 * are [] and null when the page only says "index, follow" or was not read.
 *
 * `canonical` is the page's declared canonical URL, or null. A page that names
 * several different ones gets none, and `ambiguousCanonical` is true.
 *
 * `stats` is complete for "ok", "output_too_large" and "poor_conversion".
 * visibleCharsAfter excludes provenance lines, a title taken from <title>, link
 * destinations, form notices and any generated "## Actions" sections.
 *
 * `actions` and `rejectedActions` are extractActions()'s two lists for the page's
 * forms. Each is present only when it is not empty and the reason is "ok". The
 * actions match the generated "## Actions" sections in reading order.
 * `omittedForms` is the number of visible forms named in an omission notice,
 * present only when such a notice was included.
 *
 * `options.originalHtml` is the page `compactHtml` was made from. Its forms are the
 * ones that are read, because optimizeHtml() removes <style> elements that hide a
 * form and other elements that share its id. Leave it out only for a page that is
 * itself the original.
 *
 * `options.actions`, when not undefined or null, are declared actions: a list or
 * prepareActions()'s result. Those for `options.path`, by default the path of
 * `options.url`, are listed first, in a section of their own before the page's text and
 * below its title and address. Only when that would make the Markdown too large, and one
 * section would not, are they in the section at the end. The result then also has
 * `declaredActions`, `{ status, reason, configured, applied, skippedDuplicate,
 * bytesAdded }`. Whatever is wrong with them, the Markdown is what it is without
 * them. A section that projectHtmlActions() added to `compactHtml` is not read as
 * part of the page.
 * @param {string} compactHtml
 * @param {{ url?: string | URL, maxBytes?: number, minTextLength?: number, allowedOrigins?: string[], originalHtml?: string, actions?: object[] | object | null, path?: string }} [options]
 */
export function inspectMarkdown(compactHtml, options) {
  const { appliedEndpoints, ...report } = convertPage(compactHtml, options);
  return report;
}

/**
 * inspectMarkdown() for optimize() alone, which may read the original's forms itself:
 * see projectHtmlActions(). The result also has `appliedEndpoints`, the endpoints of
 * the declared actions in the Markdown, as configured. `timer` is optimize()'s stage
 * timer, and measures the work on actions apart from the conversion.
 */
export function convertPage(compactHtml, options, readNative, timer = null) {
  const stats = { visibleCharsBefore: 0, visibleCharsAfter: 0, headings: 0, links: 0, tables: 0, hasCanonical: false };
  let robotsDirectives = [];
  let canonical = null;
  let ambiguousCanonical = false;
  let declaredActions = null;
  let appliedEndpoints = [];
  const result = (markdown, reason) => ({
    markdown,
    reason,
    robots: robotsDirectives.join(", ") || null,
    robotsDirectives,
    canonical,
    ambiguousCanonical,
    stats,
    ...(declaredActions && { declaredActions }),
    appliedEndpoints,
  });
  try {
    const maxBytes = positiveInt(options?.maxBytes, DEFAULT_MAX_BYTES);
    const minText = positiveInt(options?.minTextLength, DEFAULT_MIN_TEXT_LENGTH);
    const sourceUrl = sourceUrlOf(options?.url);

    let page = compactHtml;
    let selection = null;
    if (options?.actions !== undefined && options.actions !== null) {
      const selectActions = () => {
        selection = selectDeclaredActions({ actions: options.actions, path: options.path, url: options.url });
        const configured = selection.declared.length;
        declaredActions = declaredStatus(selection.reason ?? "page_fallback", { configured });
        if (selection.reason === null) page = withoutProjectedActions(compactHtml, selection, options.originalHtml, maxBytes);
      };
      if (timer === null) selectActions();
      else timer.run("actions", selectActions);
    }

    // Observer errors are swallowed by inspectHtml, so the callback only buffers.
    const tokens = [];
    let overflow = false;
    const res = inspectHtml(page, {
      maxBytes,
      minTextLength: minText,
      onToken(t) {
        if (t.kind === "comment") return;
        if (tokens.length < MAX_TOKENS) tokens.push(t);
        else overflow = true;
      },
    });
    if (res.html === null) return result(null, res.reason);
    if (overflow) return result(null, "too_many_tokens");

    const doc = buildTree(tokens, stats);
    const labels = new Map();
    for (const button of doc.buttons) {
      const label = textOf(button);
      if (/[\p{N}\p{Sc}?？؟]/u.test(label)) labels.set(button, buttonText(label));
    }
    robotsDirectives = effectiveRobots(doc.robots);
    const base = documentBase(doc, sourceUrl);
    const canonicals = distinctCanonicals(doc.canonicals, base);
    if (canonicals.length === 1) canonical = canonicals[0];
    ambiguousCanonical = canonicals.length > 1;
    stats.hasCanonical = canonical !== null;

    const env = { base, stats, maxBytes, hasH1: false, destinationChars: 0, work: 0, notes: new Set() };
    const ctx = { env, link: false, flat: false, cell: false, strong: false, em: false, del: false };
    const notes = linkFootnotes(doc.root);
    env.notes = writtenNotes(doc.root);
    nameLabelled(doc.root, base, stats);
    for (const { definition } of notes) nameLabelled(definition, base, stats);
    const rendered = renderBlocks(doc.root.children, ctx);
    const first = rendered.findIndex(block => block.type !== "hr"); // a leading "---" would open front matter
    const blocks = first === -1 ? [] : rendered.slice(first);
    for (const { label, definition } of notes) {
      const body = joinBlocks(renderBlocks(definition.children, ctx));
      blocks.push({ type: "note", text: prefixLines(body, `[^${label}]: `, "    ", "", ctx) });
    }
    const body = joinBlocks(blocks);
    stats.visibleCharsAfter = countVisible(body) - env.destinationChars;
    if (stats.visibleCharsAfter < minText || stats.visibleCharsAfter < stats.visibleCharsBefore * 0.7 || !keptButtons(body, labels, notes)) {
      return result(null, "poor_conversion");
    }

    const title = env.hasH1 ? undefined : headingBlock(1, [text(doc.title, ctx)], stats)[0];
    const address = provenance(sourceUrl, canonical);
    const document = parts => parts.filter(Boolean).join("\n\n") + "\n";
    const plain = notice => document([title?.text, address, notice, body]);
    // Visible button text stays in place. Plain GET contracts go after the
    // article. Announce other forms early so the reader needn't guess a target.
    const actionOptions = { url: sourceUrl, allowedOrigins: options?.allowedOrigins, maxBytes };
    const hasForm = tokens.some(t => t.kind === "tag" && t.name === "form");
    if (!hasForm && selection?.reason !== null) {
      const markdown = plain();
      return utf8Exceeds(markdown, maxBytes) ? result(null, "output_too_large") : result(markdown, "ok");
    }

    /**
     * The Markdown with the declared actions before the page's text, below its address and
     * title, and its own forms at the end. The title is <title>'s, or a heading that starts
     * the text. A long one would push the actions down, so it comes after them.
     * If only the extra section markers prevent delivery, keep a single section at the end.
     */
    const withDeclared = (contracts, own, declared, notice, markdown) => {
      const isTop = block => block?.type === "h" && block.text.startsWith("# ") && block.text.length <= MAX_TOP_TITLE;
      const section = renderLeadingActions(contracts);
      const ownSection = own.length > 0 ? renderOwnActions(own) : "";
      let leading;
      if (isTop(title)) leading = document([title.text, address, section, notice, body, ownSection]);
      else if (!title && isTop(blocks[0])) {
        const heading = blocks[0].text;
        leading = document([address, heading, section, notice, body.slice(heading.length + 2), ownSection]);
      } else leading = document([address, section, notice, title?.text, body, ownSection]);

      // A string's UTF-16 length is a lower bound on its UTF-8 bytes. On a typical
      // page the early version already fits, so avoid serializing the other layouts.
      const leadingBytes = utf8Bytes(leading);
      const original = typeof options.originalHtml === "string" ? options.originalHtml : null;
      if (leadingBytes <= maxBytes && leadingBytes < page.length && (original === null || leadingBytes < original.length)) return leading;
      const trailing = `${markdown}\n${renderActions([...contracts, ...own])}\n`;
      const trailingBytes = utf8Bytes(trailing);
      const limits = [maxBytes + 1];
      if (original !== null) limits.push(utf8Bytes(original));
      const pageBytes = utf8Bytes(page);
      for (const asciiOnly of [false, true]) limits.push(pageBytes + utf8Bytes(renderDeclaredActionsHtml(declared, { asciiOnly })));
      return limits.some(limit => trailingBytes < limit && leadingBytes >= limit) ? trailing : leading;
    };

    const addActions = () => {
      const native =
        hasForm && typeof options?.originalHtml === "string"
          ? (readNative ? readNative() : extractActionsWithTimer(options.originalHtml, actionOptions, timer))
          : extractActionsFromTokens(tokens, actionOptions);
      // An incomplete inventory cannot certify that no form was silently lost.
      if (hasForm && native.reason !== "ok") return result(null, "poor_conversion");
      const { rejected } = native;
      const omitted = rejected.filter(form => form.visible);
      const notice = renderFormNotice(omitted, sourceUrl && linkDestination(sourceUrl));
      const markdown = plain(notice);
      let { actions } = native;
      const withActions = list => markdown + (list.length > 0 ? `\n${renderActions(list)}\n` : "");
      let complete = withActions(actions);
      if (utf8Exceeds(complete, maxBytes)) return result(null, "output_too_large");
      if (selection?.reason === null) {
        const { reason, declared, contracts, skippedDuplicate } = admitDeclaredActions(selection, native, doc.baseHref, doc.ambiguousBase);
        const extended = reason === null ? withDeclared(contracts, actions, declared, notice, markdown) : "";
        const problem = reason ?? (utf8Exceeds(extended, maxBytes) ? "over_budget" : null);
        const counts = { configured: selection.declared.length, skippedDuplicate };
        if (problem !== null) declaredActions = declaredStatus(problem, counts);
        else {
          const bytesAdded = utf8Bytes(extended) - utf8Bytes(complete);
          declaredActions = declaredStatus(skippedDuplicate > 0 ? "applied_partial" : "applied", { ...counts, applied: contracts.length, bytesAdded });
          appliedEndpoints = declared.map(action => action.endpoint);
          actions = [...contracts, ...actions];
          complete = extended;
        }
      }
      return {
        ...result(complete, "ok"),
        ...(actions.length > 0 && { actions }),
        ...(rejected.length > 0 && { rejectedActions: rejected }),
        ...(omitted.length > 0 && { omittedForms: omitted.length }),
      };
    };
    return timer === null ? addActions() : timer.run("actions", addActions);
  } catch (error) {
    return result(null, error instanceof Bail ? error.reason : "conversion_error");
  }
}

/**
 * Markdown for a public HTML page, or null when it cannot be converted without
 * losing content. Never throws. `options.url` is the page's own URL: it resolves
 * relative links and is named as the source.
 *
 * Forms a reader can submit are listed in a final "## Actions" section. Their
 * endpoint must be on the page's own origin or on an https: origin named in
 * `options.allowedOrigins`, such as "https://api.example.com". Other entries in
 * that list are ignored, and it has no effect on ordinary links. When `compactHtml`
 * is output of optimizeHtml(), pass the page it was made from as
 * `options.originalHtml`: only that page's <style> elements say which forms are hidden.
 *
 * `options.actions` adds actions declared for `options.path`, before the page's text.
 * The path is by default that of `options.url`, which must then be the page's public URL. When they cannot be
 * added, the Markdown is what it is without them; inspectMarkdown() says why.
 * @param {string} compactHtml output of optimizeHtml(), or the original page
 * @param {{ url?: string | URL, maxBytes?: number, minTextLength?: number, allowedOrigins?: string[], originalHtml?: string, actions?: object[] | object | null, path?: string }} [options]
 * @returns {string | null}
 */
export function htmlToMarkdown(compactHtml, options) {
  return inspectMarkdown(compactHtml, options).markdown;
}
