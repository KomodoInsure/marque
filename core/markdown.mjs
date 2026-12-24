import { DEFAULT_MIN_TEXT_LENGTH, inspectHtml } from "./html.mjs";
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

const words = list => new Set(list.split(" "));

// ---------------------------------------------------------------------------
// Element categories

const VOID = words("area base br col embed hr img input keygen link meta param source track wbr");
const HEADINGS = words("h1 h2 h3 h4 h5 h6");
const LISTS = words("ul ol menu dir");
const PREFORMATTED = words("pre listing");
const CODE = words("code kbd samp tt");

// Never page prose: raw text, foreign content, embedded media and form widgets.
const SKIPPED = words(
  "script style noscript svg math iframe noembed noframes xmp object embed canvas audio video source track map area param " +
    "input textarea select option optgroup datalist button",
);

// Skipped elements that role="img" can turn into a labelled picture.
const GRAPHICS = words("svg math canvas object");
// Form controls take up space on the page, so the text around them is not glued together.
const CONTROLS = words("input textarea select button");
const LIVE_ROLES = words("alert log marquee status timer");

const BLOCK = words(
  "address article aside blockquote caption center dd details dialog dir div dl dt fieldset figcaption figure footer form " +
    "h1 h2 h3 h4 h5 h6 header hgroup hr legend li listing main menu nav ol p plaintext pre search section summary table " +
    "tbody td tfoot th thead tr ul",
);

// WHATWG tree construction: the "special" category, the formatting elements,
// scope boundaries and the start tags that close an open <p>.
const SPECIAL = words(
  "address applet article aside blockquote button caption center dd details dir div dl dt fieldset figcaption figure footer " +
    "form frameset h1 h2 h3 h4 h5 h6 header hgroup iframe li listing main marquee menu nav noembed noframes noscript object " +
    "ol p plaintext pre search section select summary table tbody td template textarea tfoot th thead title tr ul xmp",
);
const FORMATTING = words("a b big code em font i nobr s small strike strong tt u");
const SCOPE = words("applet caption marquee object table td template th");
const LIST_SCOPE = new Set([...SCOPE, "ol", "ul"]);
const BUTTON_SCOPE = new Set([...SCOPE, "button"]);
const TABLE_SCOPE = words("table template");
const TABLE_PARTS = words("caption tbody td tfoot th thead tr");
const ROW_GROUPS = words("tbody tfoot thead");
const P_ONLY = words("p");
const TEMPLATE_ONLY = words("template");
const NOTHING = new Set();
const P_CLOSERS = words(
  "address article aside blockquote center dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 " +
    "h4 h5 h6 header hgroup hr li listing main menu nav ol p plaintext pre search section summary table ul xmp",
);

// Implied end tags in tables and selects: start tag -> [elements it closes, elements that stop the search].
const ROW_GROUP_RULE = [words("caption colgroup tbody thead tfoot tr td th"), TABLE_SCOPE];
const CELL_RULE = [words("td th"), words("tr table template")];
const IMPLIED = new Map([
  ["tbody", ROW_GROUP_RULE],
  ["thead", ROW_GROUP_RULE],
  ["tfoot", ROW_GROUP_RULE],
  ["tr", [words("caption tr td th"), words("table tbody thead tfoot template")]],
  ["td", CELL_RULE],
  ["th", CELL_RULE],
  ["option", [words("option"), words("select datalist optgroup template")]],
  ["optgroup", [words("optgroup option"), words("select template")]],
]);

// Elements whose <meta>, <link> and <base> say nothing about the page. Hidden elements are not among them.
const NO_METADATA = words("template noscript svg math");

// HTML start tags that end an unclosed <svg> or <math>, and the foreign
// elements inside which they do not. <meta> is left out, so that one in an
// image is not taken for the page's own.
const FOREIGN_BREAKOUT = words(
  "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu nobr ol p " +
    "pre ruby s small span strong strike sub sup table tt u ul var",
);
const FOREIGN_HTML = words("foreignobject desc title annotation-xml mi mo mn ms mtext");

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

const NAMED = new Map();
const nameRun = (first, names) =>
  names.split(" ").forEach((name, k) => {
    if (name !== "-") NAMED.set(name, String.fromCharCode(first + k));
  });
nameRun(
  0xa0,
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para " +
    "middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave " +
    "Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute " +
    "Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave " +
    "iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml",
);
nameRun(
  0x391,
  "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega",
);
nameRun(
  0x3b1,
  "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega",
);
for (const entry of (
  "amp:26 AMP:26 lt:3c LT:3c gt:3e GT:3e quot:22 QUOT:22 apos:27 COPY:a9 REG:ae trade:2122 TRADE:2122 Tab:9 NewLine:a excl:21 " +
  "num:23 dollar:24 percnt:25 lpar:28 rpar:29 ast:2a plus:2b comma:2c period:2e sol:2f colon:3a semi:3b equals:3d quest:3f " +
  "commat:40 lsqb:5b lbrack:5b bsol:5c rsqb:5d rbrack:5d Hat:5e lowbar:5f grave:60 lcub:7b lbrace:7b verbar:7c vert:7c " +
  "rcub:7d rbrace:7d half:bd OElig:152 oelig:153 Scaron:160 scaron:161 Yuml:178 fnof:192 circ:2c6 tilde:2dc thetasym:3d1 " +
  "upsih:3d2 piv:3d6 ensp:2002 emsp:2003 numsp:2007 puncsp:2008 thinsp:2009 hairsp:200a zwnj:200c zwj:200d lrm:200e rlm:200f " +
  "hyphen:2010 dash:2010 ndash:2013 mdash:2014 horbar:2015 lsquo:2018 rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e " +
  "dagger:2020 Dagger:2021 bull:2022 hellip:2026 permil:2030 prime:2032 Prime:2033 lsaquo:2039 rsaquo:203a oline:203e " +
  "frasl:2044 euro:20ac incare:2105 image:2111 numero:2116 copysr:2117 weierp:2118 real:211c ohm:3a9 alefsym:2135 larr:2190 " +
  "uarr:2191 rarr:2192 darr:2193 harr:2194 varr:2195 crarr:21b5 lArr:21d0 uArr:21d1 rArr:21d2 dArr:21d3 hArr:21d4 forall:2200 " +
  "part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220b prod:220f sum:2211 minus:2212 lowast:2217 " +
  "radic:221a prop:221d infin:221e ang:2220 and:2227 or:2228 cap:2229 cup:222a int:222b there4:2234 sim:223c cong:2245 " +
  "asymp:2248 approx:2248 ne:2260 equiv:2261 le:2264 ge:2265 sub:2282 sup:2283 nsub:2284 sube:2286 supe:2287 oplus:2295 " +
  "otimes:2297 perp:22a5 sdot:22c5 lceil:2308 rceil:2309 lfloor:230a rfloor:230b lang:27e8 rang:27e9 loz:25ca starf:2605 " +
  "star:2606 phone:260e spades:2660 clubs:2663 hearts:2665 diams:2666 check:2713 checkmark:2713 cross:2717"
).split(" ")) {
  const [name, hex] = entry.split(":");
  NAMED.set(name, String.fromCharCode(parseInt(hex, 16)));
}
// Numeric references 0x80-0x9f mean windows-1252, e.g. "&#151;" is an em dash.
const WINDOWS_1252 =
  "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f" +
  "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";

/**
 * Decode character references exactly once. The closing ";" is required, so
 * "&sectionNum=" and "&part=" in legal URLs, and "D&O", stay as written.
 */
function decodeEntities(s) {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]{1,31}));/g, (match, dec, hex, name) => {
    if (name !== undefined) return NAMED.get(name) ?? match;
    const cp = dec !== undefined ? parseInt(dec, 10) : parseInt(hex, 16);
    if (cp >= 0x80 && cp <= 0x9f) return WINDOWS_1252[cp - 0x80];
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\ufffd";
    return String.fromCodePoint(cp);
  });
}

// C0 and C1 controls (except tab, LF, FF and CR), DEL and the bidi embedding,
// override and isolate characters, which can make text read as something else.
const UNSAFE_CHARS = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const cleanText = s => decodeEntities(s).replace(UNSAFE_CHARS, "");

// Whitespace that collapses in prose. NBSP becomes an ordinary space.
const SPACES = /[\t\n\f\r \u00a0\u2028\u2029]+/g;
const isSpace = c => c !== "" && "\t\n\f\r \u00a0\u2028\u2029".includes(c);
const collapse = s => s.replace(SPACES, " ");
const isBlank = s => collapse(s).trim() === "";

const isPunct = c => /[\p{P}\p{S}]/u.test(c);
const isSurrogate = c => c >= "\ud800" && c <= "\udfff";
const isWordChar = c => /[\p{L}\p{N}]/u.test(c);

/** Letters, digits and currency signs, as html.mjs counts them. */
function countVisible(s) {
  return s.match(/[\p{L}\p{N}\p{Sc}]/gu)?.length ?? 0;
}

function utf8Exceeds(s, limit) {
  if (s.length > limit) return true;
  return s.length * 3 > limit && new TextEncoder().encode(s).length > limit;
}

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

/**
 * Whether an element hides its subtree. This is the rule cli/analyze.mjs uses:
 * core's `hidden` token flag is not enough, because without implied end tags an
 * unclosed `<p hidden>` would hide every later sibling.
 */
function selfHidden(node) {
  const { attrs } = node;
  if (attrs.hidden !== undefined && !/^until-found$/i.test(attrs.hidden)) return true;
  if (node.name === "dialog" && attrs.open === undefined) return true;
  if (attrs.inert !== undefined || token(node, "aria-hidden") === "true") return true;
  const style = attr(node, "style");
  return Boolean(style && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\b/i.test(style));
}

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
    live: parent !== null && parent.live, // a live region or inside one
    title: null, // the first <title> of an <svg>
    labelled: false, // its only content is its accessible name
    hasBlock: false, // an inline element that contains a block element
    drop: false, // rendered elsewhere (a footnote definition) or not at all (its backlinks)
    ref: null, // the footnote an <a> refers to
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
  const doc = { root, title: "", canonicals: [], robots: [], baseHref: undefined };
  const stack = [root];
  let titleNode = null;

  const top = () => stack[stack.length - 1];
  const attach = (parent, child) => {
    parent.children.push(child);
    if (!BLOCK.has(child.name) && !child.hasBlock) return;
    for (let up = parent; up !== null && !up.hasBlock; up = up.parent) {
      up.hasBlock = true;
      if (BLOCK.has(up.name)) break;
    }
  };
  /** Index of the innermost open element in `names`, or -1 when one in `stops` comes first. */
  const findOpen = (names, stops) => {
    for (let k = stack.length - 1; k > 0; k--) {
      if (names.has(stack[k].name)) return k;
      if (stops.has(stack[k].name)) return -1;
    }
    return -1;
  };
  const closeFrom = k => {
    if (k > 0) stack.length = k;
  };

  const closeImplied = name => {
    if (P_CLOSERS.has(name)) closeFrom(findOpen(P_ONLY, BUTTON_SCOPE));
    if (HEADINGS.has(name) && HEADINGS.has(top().name)) stack.pop();
    if (name === "li" || name === "dt" || name === "dd") {
      for (let k = stack.length - 1; k > 0; k--) {
        const open = stack[k].name;
        if (name === "li" ? open === "li" : open === "dt" || open === "dd") return closeFrom(k);
        if (SPECIAL.has(open) && open !== "address" && open !== "div" && open !== "p") return;
      }
      return;
    }
    const rule = IMPLIED.get(name);
    if (!rule) return;
    let from = -1;
    for (let k = stack.length - 1; k > 0 && !rule[1].has(stack[k].name); k--) if (rule[0].has(stack[k].name)) from = k;
    closeFrom(from);
  };

  /** A second <a> ends the first one, as nested links do not exist. */
  const endOpenLink = () => {
    let blockBetween = false;
    for (let k = stack.length - 1; k > 0; k--) {
      const open = stack[k];
      if (open.name === "a") {
        if (blockBetween) delete open.attrs.href; // it swallowed whole blocks: keep the text, lose that link
        else closeFrom(k);
        return;
      }
      if (SCOPE.has(open.name)) return;
      if (BLOCK.has(open.name)) blockBetween = true;
    }
  };

  const onStartTag = t => {
    const { name, attrs } = t;
    if (name === "html" || name === "body") {
      if (selfHidden({ name, attrs })) root.skip = true;
      return;
    }
    if (name === "head") return;

    if (top().foreign && FOREIGN_BREAKOUT.has(name)) {
      let k = stack.length - 1;
      while (stack[k].foreign && !FOREIGN_HTML.has(stack[k].name)) k--;
      if (!stack[k].foreign) closeFrom(k + 1);
    }
    const parentIsForeign = top().foreign;
    if (!parentIsForeign) {
      closeImplied(name);
      if (name === "a") endOpenLink();
    }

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
        if (parent.metadata && attrs.href !== undefined) doc.baseHref ??= attrs.href;
      } else if ((name === "br" || name === "hr" || name === "img") && !hidden) {
        attach(parent, node);
        if (name === "img") stats.visibleCharsBefore += countVisible(cleanText(attrs.alt ?? ""));
      }
      return;
    }
    // Only its accessible name can be rendered, see nameLabelled().
    if (!hidden && GRAPHICS.has(name) && token(node, "role") === "img") attach(parent, node);
    if (name === "svg" || name === "math") node.foreign = true;
    if (NO_METADATA.has(name)) node.metadata = false;
    if (node.foreign && t.selfClosing) return;
    if (name === "title" && !parentIsForeign && !parent.skip) titleNode ??= node;
    if (name === "title" && parent.name === "svg" && !selfHidden(node)) parent.title ??= node;
    // Declarative Shadow DOM renders without script; any other <template> is inert.
    const inertTemplate = name === "template" && !/^(?:open|closed)$/i.test(attrs.shadowrootmode ?? "");
    if (SKIPPED.has(name) || name === "title" || inertTemplate || hidden) node.skip = true;
    if (!node.skip) attach(parent, node);
    stack.push(node);
    if (stack.length > MAX_DEPTH) throw new Bail("too_deep");
  };

  const onEndTag = name => {
    if (name === "br" && !top().skip) attach(top(), makeNode("br", {}, top())); // </br> is a <br>
    if (name === "template") return closeFrom(findOpen(new Set([name]), NOTHING));
    if (HEADINGS.has(name)) return closeFrom(findOpen(HEADINGS, SCOPE));
    if (TABLE_PARTS.has(name)) return closeFrom(findOpen(new Set([name]), TABLE_SCOPE));
    if (name === "table") return closeFrom(findOpen(new Set([name]), TEMPLATE_ONLY));
    if (name === "p") return closeFrom(findOpen(P_ONLY, BUTTON_SCOPE));
    if (name === "li") return closeFrom(findOpen(new Set([name]), LIST_SCOPE));
    if (FORMATTING.has(name)) {
      let blockBetween = false;
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          // Like the adoption agency: blocks opened inside stay open, so a stray
          // </b> never ends a hidden <div> early.
          if (blockBetween) stack.splice(k, 1);
          else closeFrom(k);
          return;
        }
        if (SCOPE.has(stack[k].name)) return;
        if (SPECIAL.has(stack[k].name)) blockBetween = true;
      }
      return;
    }
    const scoped = SPECIAL.has(name) || BLOCK.has(name) || SKIPPED.has(name) || name === "label";
    closeFrom(findOpen(new Set([name]), scoped ? SCOPE : SPECIAL));
  };

  for (const t of tokens) {
    if (t.inert) continue; // everything in or on an inert <template>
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

/** All text below a node, without dropped subtrees and those `except` matches. */
function textOf(node, except = () => false) {
  let out = "";
  for (const child of node.children) {
    if (isText(child)) out += child;
    else if (child.name === "br") out += "\n";
    else if (!child.drop && !except(child)) out += BLOCK.has(child.name) ? `\n${textOf(child, except)}\n` : textOf(child, except);
  }
  return out;
}

/**
 * Give elements that show only a picture their explicit accessible name as text:
 * links (an icon in a call to action) and role="img" (a check mark in a table).
 * Visible content always wins, and the label of a live region is never used.
 * Returns whether the node has any content.
 */
function nameLabelled(node, base, stats) {
  if (CODE.has(node.name) || PREFORMATTED.has(node.name)) return !isBlank(textOf(node)); // a label is not code
  let visible = node.ref !== null || (node.name === "img" && !isBlank(cleanText(node.attrs.alt ?? "")));
  for (const child of node.children) {
    if (isText(child)) visible ||= !isBlank(child);
    else if (!child.drop && nameLabelled(child, base, stats)) visible = true;
  }
  if (visible) return true;
  const isImage = token(node, "role") === "img";
  if (!node.live && (isImage || (node.name === "a" && resolveUrl(node.attrs.href, base, false) !== null))) {
    const label = collapse(cleanText(node.attrs["aria-label"] ?? "")).trim() || (node.title === null ? "" : collapse(textOf(node.title)).trim());
    if (label !== "") {
      node.children = [label];
      node.labelled = true;
      stats.visibleCharsBefore += countVisible(label);
      return true;
    }
  }
  if (GRAPHICS.has(node.name)) node.drop = true;
  return false;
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
      if (isBlank(textOf(definition))) {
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
  for (const box of boxes) if (notes.size > 0 && isBlank(textOf(box, child => HEADINGS.has(child.name)))) box.drop = true;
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
//   { k: "gap" }        a space, if two words would otherwise be glued together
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
    if (seg.k === "gap") continue;
    if (seg.k === "raised") {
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
    if (seg.k === "gap" || seg.k === "raised") continue;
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

/** Elements that look separate on the page even with no whitespace between their tags. */
function mayNeedGap(left, right) {
  if (left === "sup" || right === "sup" || left === "sub" || right === "sub") return false;
  if (left === "a" || right === "a" || left === "label" || right === "label") return true;
  return (left === "span" && right === "span") || (CODE.has(left) && CODE.has(right));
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
    if (segs.length === 0) continue;
    if (child.labelled || (previous !== null && mayNeedGap(previous, child.name))) out.push({ k: "gap" });
    append(out, segs);
    if (child.labelled) out.push({ k: "gap" });
    previous = child.name;
  }
  return out;
}

/** Whether an <a> becomes a link or a footnote reference here. */
const rendersLink = (node, ctx) =>
  node.name === "a" && (node.ref !== null || (!ctx.link && resolveUrl(node.attrs.href, ctx.env.base, false) !== null));

/** Whether a node renders as nothing but text. */
const isTextOnly = (node, ctx) =>
  node.children.every(child => isText(child) || child.drop || (child.name !== "img" && !rendersLink(child, ctx) && isTextOnly(child, ctx)));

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
      return ctx.del ? inlineAll(node.children, ctx) : wrap("~~", inlineAll(node.children, { ...ctx, del: true, flat: true }));
    case "q":
      return [text('"', ctx), ...inlineAll(node.children, ctx), text('"', ctx)]; // browsers draw these quotes
    case "sup": {
      // "10<sup>2</sup>" is not 102. Ordinals and marks (1st, TM) read fine as plain text.
      const value = textOf(node).trim();
      if (/^(?:[-+\u2212]?\d[\d.,]*|[-+\u2212]?[knxy])$/.test(value) && isTextOnly(node, ctx)) {
        return [{ k: "raised" }, { k: "sup", v: value, b: ctx.link }];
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

/** First visible character at or after `from`: "x" for finished Markdown, "" at a line break or the end. */
function nextVisible(segs, from) {
  for (let i = from; i < segs.length; i++) {
    const { k, v } = segs[i];
    if (k === "br") return "";
    if (k === "x") return "x";
    if ((k === "t" || k === "sup") && v !== "") return v[0];
  }
  return "";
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

/** Whether the superscript that starts at `from` begins with a digit outside any link. */
function startsWithDigit(segs, from) {
  for (let i = from; i < segs.length; i++) {
    const { k, v } = segs[i];
    if (k === "m" || k === "x" || k === "br") return false;
    if ((k === "t" || k === "sup") && !isBlank(v)) return /^[-+\u2212]?\d/.test(v.trimStart());
  }
  return false;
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
 * cents or a footnote, and neither "$2399" nor "$23^99" is what the page says.
 */
function serialize(segs, block) {
  // Collapse whitespace across segments; `space` also holds at a line start.
  const pieces = [];
  let space = true;
  let last = "";
  let recent = ""; // the end of the text on this line
  let opened = false; // directly after the "[" of a link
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
        if (!space && needsGap(last, nextVisible(segs, i + 1))) pushText(" ", false);
        break;
      case "raised":
        if (PRICE_END.test(recent) && startsWithDigit(segs, i + 1)) throw new Bail("ambiguous_price_superscript");
        break;
      case "sup": {
        const starts = space || opened;
        pushText(starts ? seg.v : `^${seg.v}`, seg.b);
        if (starts && isWordChar(nextVisible(segs, i + 1))) pushText(" ", seg.b);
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
 * visibleCharsAfter excludes provenance lines, a title taken from <title> and
 * link destinations.
 * @param {string} compactHtml
 * @param {{ url?: string | URL, maxBytes?: number, minTextLength?: number }} [options]
 */
export function inspectMarkdown(compactHtml, options) {
  const stats = { visibleCharsBefore: 0, visibleCharsAfter: 0, headings: 0, links: 0, tables: 0, hasCanonical: false };
  let robotsDirectives = [];
  let canonical = null;
  let ambiguousCanonical = false;
  const result = (markdown, reason) => ({
    markdown,
    reason,
    robots: robotsDirectives.join(", ") || null,
    robotsDirectives,
    canonical,
    ambiguousCanonical,
    stats,
  });
  try {
    const maxBytes = positiveInt(options?.maxBytes, DEFAULT_MAX_BYTES);
    const minText = positiveInt(options?.minTextLength, DEFAULT_MIN_TEXT_LENGTH);
    const sourceUrl = sourceUrlOf(options?.url);

    // Observer errors are swallowed by inspectHtml, so the callback only buffers.
    const tokens = [];
    let overflow = false;
    const res = inspectHtml(compactHtml, {
      maxBytes,
      minTextLength: minText,
      onToken(t) {
        if (t.kind !== "tag" && t.kind !== "text" && t.kind !== "link") return; // scripts, styles and comments
        if (tokens.length < MAX_TOKENS) tokens.push(t);
        else overflow = true;
      },
    });
    if (res.html === null) return result(null, res.reason);
    if (overflow) return result(null, "too_many_tokens");

    const doc = buildTree(tokens, stats);
    robotsDirectives = effectiveRobots(doc.robots);
    const base = documentBase(doc, sourceUrl);
    const canonicals = distinctCanonicals(doc.canonicals, base);
    if (canonicals.length === 1) canonical = canonicals[0];
    ambiguousCanonical = canonicals.length > 1;
    stats.hasCanonical = canonical !== null;

    const env = { base, stats, maxBytes, hasH1: false, destinationChars: 0 };
    const ctx = { env, link: false, flat: false, cell: false, strong: false, em: false, del: false };
    const notes = linkFootnotes(doc.root);
    nameLabelled(doc.root, base, stats);
    for (const { definition } of notes) nameLabelled(definition, base, stats);
    const blocks = renderBlocks(doc.root.children, ctx);
    while (blocks[0]?.type === "hr") blocks.shift(); // a leading "---" would open front matter
    for (const { label, definition } of notes) {
      const body = joinBlocks(renderBlocks(definition.children, ctx));
      blocks.push({ type: "note", text: prefixLines(body, `[^${label}]: `, "    ", "", ctx) });
    }
    const body = joinBlocks(blocks);
    stats.visibleCharsAfter = countVisible(body) - env.destinationChars;
    if (stats.visibleCharsAfter < minText || stats.visibleCharsAfter < stats.visibleCharsBefore * 0.7) {
      return result(null, "poor_conversion");
    }

    const title = env.hasH1 ? [] : headingBlock(1, [text(doc.title, ctx)], stats);
    const markdown = [title[0]?.text, provenance(sourceUrl, canonical), body].filter(Boolean).join("\n\n") + "\n";
    if (utf8Exceeds(markdown, maxBytes)) return result(null, "output_too_large");
    return result(markdown, "ok");
  } catch (error) {
    return result(null, error instanceof Bail ? error.reason : "conversion_error");
  }
}

/**
 * Markdown for a public HTML page, or null when it cannot be converted without
 * losing content. Never throws. `options.url` is the page's own URL: it resolves
 * relative links and is named as the source.
 * @param {string} compactHtml output of optimizeHtml(), or the original page
 * @param {{ url?: string | URL, maxBytes?: number, minTextLength?: number }} [options]
 * @returns {string | null}
 */
export function htmlToMarkdown(compactHtml, options) {
  return inspectMarkdown(compactHtml, options).markdown;
}
