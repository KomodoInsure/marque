// Vercel / Next.js routing rules for Marque, and what a page's HTML says about its
// own Markdown version. Pure data plus a tiny offline matcher; no node:* imports,
// no dependencies beyond core (Web-standard only).
//
// One exact `beforeFiles` rewrite per enrolled path, and up to three more when agent
// observation or Markdown by Accept is on. Browsers never match any of them, so
// they never reach Marque code. The rules are only a prefilter: core's
// shouldOptimize/optimize make the final decision.
import { AGENT_FAMILIES, AGENT_PATTERN_SOURCE } from "../../core/agents.mjs";
import { inspectHtml } from "../../core/html.mjs";
import { UNSAFE_REQUEST_HEADERS } from "../../core/index.mjs";
import {
  CACHE_STATUS_HEADERS, ROOT_SEGMENT, assertExactPath, assertObservationOptions, assertSiteOrigin, formatCanonicalLink, hasCanonicalLinkHeader,
  mergeRobotsTag,
} from "./contracts.mjs";

export { CACHE_STATUS_HEADERS, ROOT_SEGMENT, assertExactPath };

/** Header the handler sets on its own self-fetch; a request carrying it never matches. */
export const BYPASS_HEADER = "x-marque-bypass";

/**
 * Vercel's own schema cap on `has`/`missing` (`@vercel/routing-utils` hasSchema
 * `maxItems: 16`), enforced for `vercel.json` `rewrites` and for Build Output API
 * `config.json` routes (which is what Next's `beforeFiles` compiles to on Vercel).
 * A 17th item fails the deploy, so the rule can carry at most 16 headers.
 */
export const VERCEL_MAX_MISSING = 16;

// Core-unsafe headers that must keep a request on the normal route without ever
// reaching the handler: credentials and session state, Vercel protection bypass
// and preview/draft state, and the Next.js RSC / router / server-action headers.
// Each entry is checked against core's UNSAFE_REQUEST_HEADERS at module load.
const ROUTED_UNSAFE_HEADERS = [
  "cookie",
  "authorization",
  "proxy-authorization",
  "poppy-session",
  "x-vercel-protection-bypass",
  "x-vercel-set-bypass-cookie",
  "x-prerender-revalidate",
  "x-draft-mode",
  "x-preview",
  "x-preview-token",
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-action",
];

/**
 * The headers whose presence keeps a request on the normal (non-Marque) route:
 * the handler's own loop-guard marker first, then the 15 highest-priority
 * entries of core's UNSAFE_REQUEST_HEADERS. Exactly VERCEL_MAX_MISSING items.
 */
export const MISSING_HEADERS = Object.freeze([BYPASS_HEADER, ...ROUTED_UNSAFE_HEADERS]);

/**
 * Core-unsafe headers that do not fit in the rule (Vercel's 16-item cap): `range`,
 * `if-range`, `x-prerender-revalidate-if-generated`, the three `cf-access-*`
 * credentials, `x-nextjs-data` and `x-middleware-subrequest`. A reader request
 * carrying one of them IS rewritten to the handler, which never optimizes it
 * (core.shouldOptimize rejects every UNSAFE_REQUEST_HEADERS entry) and never
 * forwards the credential ones: it answers with the app's own page, unchanged.
 */
export const HANDLER_ONLY_HEADERS = Object.freeze(
  UNSAFE_REQUEST_HEADERS.map((h) => h.toLowerCase()).filter((h) => !MISSING_HEADERS.includes(h)),
);

for (const h of ROUTED_UNSAFE_HEADERS) {
  if (!UNSAFE_REQUEST_HEADERS.includes(h)) throw new Error(`marque: ${h} is not in core's UNSAFE_REQUEST_HEADERS`);
}
if (MISSING_HEADERS.length > VERCEL_MAX_MISSING || new Set(MISSING_HEADERS).size !== MISSING_HEADERS.length) {
  throw new Error(`marque: MISSING_HEADERS must be at most ${VERCEL_MAX_MISSING} distinct headers`);
}

/** Next.js client-navigation / RSC / server-action / middleware headers, as listed in core. */
export const FRAMEWORK_HEADERS = Object.freeze(
  UNSAFE_REQUEST_HEADERS.filter((h) => /^(?:rsc$|next-|x-nextjs-|x-middleware-)/.test(h)),
);

/** Reader product tokens, matched case-insensitively (same list as core's isReader). */
export const READER_TOKENS = Object.freeze(["ChatGPT-User", "Claude-User", "Perplexity-User"]);

// "Claude-User" -> "[Cc][Ll][Aa][Uu][Dd][Ee]-[Uu][Ss][Ee][Rr]".
function caseless(token) {
  return [...token].map((c) => (c.toLowerCase() === c.toUpperCase() ? c : `[${c.toUpperCase()}${c.toLowerCase()}]`)).join("");
}

// Same token boundaries as core's isReader (READER_PATTERN_SOURCE), written
// without lookahead and wrapped in .* because Vercel/Next match `has` values
// against the whole header value.
//
// No inline flags. Next.js (`next start`, and Next on Vercel) compiles a `has`
// value as `new RegExp("^" + value + "$")` with no flags, so a `(?i)` prefix is
// a JavaScript SyntaxError thrown on EVERY request to the enrolled path: browsers
// get a 500 too (seen live on Next 16.5.3). Case-insensitivity is therefore
// spelled with character classes, which every regex engine accepts.
const UA_VALUE_START = ".*(?:^|[\\s(;])(";
const UA_VALUE_END = ")(?:[/\\s;)]|$).*";

/**
 * A user-agent `has` value that matches any of these product tokens, in any letter case.
 * @param {readonly string[]} tokens
 * @returns {string}
 */
export function buildUaValue(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0 || !tokens.every((token) => typeof token === "string" && /^[A-Za-z0-9._-]+$/.test(token))) {
    throw new TypeError("marque: user-agent tokens must be a non-empty array of plain product tokens");
  }
  return UA_VALUE_START + tokens.map((token) => caseless(token).replaceAll(".", "\\.")).join("|") + UA_VALUE_END;
}

export const READER_UA_VALUE = buildUaValue(READER_TOKENS);

/** Every product token core knows an agent by: its families, and the retired names some of them still send. */
export const OBSERVABLE_AGENT_TOKENS = Object.freeze(/\(\?:([A-Za-z0-9._|-]+)\)/.exec(AGENT_PATTERN_SOURCE)?.[1].split("|") ?? []);
for (const token of [...AGENT_FAMILIES, "Google-NotebookLM"]) {
  if (!OBSERVABLE_AGENT_TOKENS.includes(token)) throw new Error(`marque: core's AGENT_PATTERN_SOURCE does not have ${token} where it is read`);
}

/** The user-agent value for every agent core knows, the readers included. */
export const OBSERVABLE_UA_VALUE = buildUaValue(OBSERVABLE_AGENT_TOKENS);

/**
 * An Accept value that may name text/markdown as a media range. A prefilter: it does not weigh q values, and a
 * list inside a quoted parameter can still match. core/negotiation.mjs reads the header properly.
 */
export const ACCEPT_MARKDOWN_VALUE = `.*(?:^|[ \\t,])${caseless("text")}/${caseless("markdown")}(?:[ \\t;,]|$).*`;

/** Where an agent that signs its requests names itself. Anyone can send it, so it only brings a request to Marque. */
export const SIGNATURE_AGENT_HEADER = "signature-agent";
/** The authorities core/agents.mjs knows as exactly one agent's. An authority that agents share is not one of them. */
export const SIGNATURE_AGENT_AUTHORITIES = Object.freeze([
  "https://chatgpt.com", "https://agent.bot.goog", "https://api.firecrawl.dev", "https://shap-user.parallel.ai", "https://shapbot.parallel.ai",
]);
/**
 * A Signature-Agent value that names one of them, alone or as a dictionary member (`sig1="https://..."`). Some of
 * these agents send a plain browser's User-Agent. A prefilter: core parses the header properly.
 */
export const SIGNATURE_AGENT_VALUE = `.*(?:^|[ \\t,=])"${caseless("https")}://(?:${
  SIGNATURE_AGENT_AUTHORITIES.map((authority) => caseless(authority.slice("https://".length)).replaceAll(".", "\\.")).join("|")
})(?::443)?/?"(?:[ \\t;,]|$).*`;

/** What Vercel sets on a request from a bot it has verified. */
export const VERIFIED_BOT_HEADER = "x-vercel-verified-bot";
export const VERIFIED_BOT_VALUE = "true";

/**
 * The conditions that bring a request to Marque, one for each branch of its routes. Any one is enough.
 * @param {{ observeAgents?: boolean, markdownByAccept?: boolean, trustVercelVerifiedBot?: boolean, observableUaValue?: string }} [options]
 *   as marqueRewrites() takes them
 * @returns {Array<{ type: "header", key: string, value: string }>} one to four, the user-agent first
 * @throws {TypeError}
 */
export function marqueSignalConditions({
  observeAgents = false, markdownByAccept = false, trustVercelVerifiedBot = false, observableUaValue,
} = {}) {
  // Routes have no `markdown` option of their own. The builders and the handler work that one out.
  const isActive = assertObservationOptions({ markdown: true, markdownByAccept, observeAgents, trustVercelVerifiedBot });
  if (observableUaValue !== undefined) assertObservableUaValue(observableUaValue);
  return [
    { type: "header", key: "user-agent", value: observeAgents ? observableUaValue ?? OBSERVABLE_UA_VALUE : READER_UA_VALUE },
    ...(observeAgents || markdownByAccept ? [{ type: "header", key: "accept", value: ACCEPT_MARKDOWN_VALUE }] : []),
    ...(observeAgents ? [{ type: "header", key: SIGNATURE_AGENT_HEADER, value: SIGNATURE_AGENT_VALUE }] : []),
    ...(isActive.trustVercelVerifiedBot ? [{ type: "header", key: VERIFIED_BOT_HEADER, value: VERIFIED_BOT_VALUE }] : []),
  ];
}

/** Throws unless a caller's own user-agent value still brings every reader to Marque. */
function assertObservableUaValue(value) {
  if (typeof value !== "string" || value === "") throw new TypeError("marque: observableUaValue must be a non-empty string");
  let pattern;
  try {
    pattern = compileHasValue(value);
  } catch {
    throw new TypeError("marque: observableUaValue must be a regular expression without inline flags");
  }
  const missed = READER_TOKENS.find((token) => !pattern.test(token) || !pattern.test(`Mozilla/5.0 (compatible; ${token}/1.0)`));
  if (missed !== undefined) throw new TypeError(`marque: observableUaValue must be a regular expression that also matches the readers: it misses ${missed}`);
}

/**
 * Whether a `has` condition is one that marqueSignalConditions() gives, with any options. A user-agent value
 * counts when buildUaValue() could have made it, whatever its tokens.
 * @param {unknown} condition
 * @returns {boolean}
 */
export function isMarqueSignalCondition(condition) {
  if (condition === null || typeof condition !== "object" || condition.type !== "header" || typeof condition.value !== "string") return false;
  const { value } = condition;
  switch (String(condition.key).toLowerCase()) {
    case "user-agent": return value.startsWith(UA_VALUE_START) && value.endsWith(UA_VALUE_END);
    case "accept": return value === ACCEPT_MARKDOWN_VALUE;
    case SIGNATURE_AGENT_HEADER: return value === SIGNATURE_AGENT_VALUE;
    case VERIFIED_BOT_HEADER: return value === VERIFIED_BOT_VALUE;
    default: return false;
  }
}

function assertPrefix(prefix) {
  if (typeof prefix !== "string" || !/^\/[A-Za-z0-9._~\-/]*[A-Za-z0-9._~-]$/.test(prefix) || prefix.includes("//")) {
    throw new TypeError(`marque: prefix must look like "/api/marque": ${JSON.stringify(prefix)}`);
  }
}

/**
 * One `beforeFiles` rewrite per enrolled path, or with the options below up to four. No wildcards.
 * @param {string[]} paths exact URL paths, e.g. ["/pricing"]
 * @param {object} [options]
 * @param {string} [options.prefix]
 * @param {boolean} [options.observeAgents] also rewrite requests from other known agents, by
 *   User-Agent or Signature-Agent, and any that ask for Markdown
 * @param {boolean} [options.markdownByAccept] also rewrite requests whose Accept header names text/markdown
 * @param {boolean} [options.trustVercelVerifiedBot] with `observeAgents`, also rewrite requests from a bot Vercel verified
 * @param {string} [options.observableUaValue] with `observeAgents`, the user-agent value to match, as buildUaValue()
 *   gives it, instead of OBSERVABLE_UA_VALUE. It must match the readers too
 */
export function marqueRewrites(paths, { prefix = "/api/marque", ...signalOptions } = {}) {
  const signals = marqueSignalConditions(signalOptions);
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError("marque: paths must be a non-empty array");
  assertPrefix(prefix);
  const seen = new Set();
  return paths.flatMap((path) => {
    assertExactPath(path);
    if (seen.has(path)) throw new TypeError(`marque: duplicate enrolled path ${path}`);
    seen.add(path);
    return signals.map((signal) => ({
      source: path,
      // "/" -> "/api/marque/__root": "/api/marque/" would not reach a required
      // catch-all route and is folded by trailing-slash handling.
      destination: prefix + (path === "/" ? ROOT_SEGMENT : path),
      has: [{ ...signal }],
      missing: MISSING_HEADERS.map((key) => ({ type: "header", key })),
    }));
  });
}

/**
 * Guard for a site that ALREADY has `headers()` rules (next.config.mjs, or
 * `headers` in vercel.json) on enrolled paths. Not needed for a default install.
 *
 * Next applies `headers()` by *source* path after the rewrite, on top of what
 * the Marque handler returned (seen live on Next 16.5.3: a plain rule replaced
 * the handler's `private, no-store` on the optimized body). These rules match
 * exactly the requests the rewrites do NOT match: one rule with the reader
 * user-agent `missing`, and every other signal the options add, plus one rule
 * per MISSING_HEADERS entry (1 + 16 = 17 rules per path whatever the options,
 * each counting toward Vercel's route limit).
 *
 * Never use `headers()` to force `Cache-Control: public` onto an enrolled path:
 * the rule applies to every method and response, so it also turns a dynamic,
 * cookie/session or POST response's `private, no-store` into `public`. Use
 * createHandler's `loadPage` for static pages instead.
 * @param {string[]} paths the same enrolled paths given to marqueRewrites
 * @param {Array<{key: string, value: string}>} headers
 * @param {object} [options] the same options given to marqueRewrites
 */
export function marqueHeaders(paths, headers, options = {}) {
  if (!Array.isArray(headers) || headers.length === 0 ||
    !headers.every((h) => h && typeof h.key === "string" && typeof h.value === "string")) {
    throw new TypeError("marque: headers must be a non-empty array of { key, value }");
  }
  marqueRewrites(paths, options); // for its checks
  return paths.flatMap((source) => [
    { source, missing: marqueSignalConditions(options), headers },
    ...MISSING_HEADERS.map((key) => ({ source, has: [{ type: "header", key }], headers })),
  ]);
}

/**
 * Compile a `has`/`missing` value exactly as Next.js does at request time
 * (next/dist/shared/lib/router/utils/prepare-destination.js `matchHas`):
 * `new RegExp("^" + value + "$")`, no flags. A value Next cannot compile
 * (for example one with a PCRE-style `(?i)` prefix) throws here too.
 */
export function compileHasValue(value) {
  return new RegExp(`^${value}$`);
}

function conditionHolds(condition, request) {
  if (condition.type !== "header") throw new TypeError(`marque: matchRewrite supports header conditions only, got ${condition.type}`);
  const actual = request.headers.get(condition.key);
  // Next treats an empty header value as absent (its check is `if (value)`), so
  // `Cookie:` with nothing after it does not block the rewrite. The handler
  // still sees the header and never optimizes such a request.
  if (actual === null || actual === "") return false;
  if (condition.value === undefined) return true;
  return compileHasValue(condition.value).test(actual);
}

/**
 * True when one `has`/`missing` rule (rewrite or header rule) applies to the
 * request's headers. Path matching is left to the caller.
 * @param {{has?: object[], missing?: object[]}} rule
 * @param {Request} request
 */
export function conditionsMatch(rule, request) {
  return (rule.has || []).every((c) => conditionHolds(c, request)) &&
    !(rule.missing || []).some((c) => conditionHolds(c, request));
}

/**
 * Offline model of the subset of Vercel `beforeFiles` routing these rules use:
 * exact `source` pathname (query ignored, case-sensitive, no trailing-slash
 * folding: Next 308-redirects `/pricing/` before rewrites run), every `has`
 * header present, non-empty and matching, every `missing` header absent or empty.
 * @param {Array<{source: string, destination: string, has?: object[], missing?: object[]}>} rules
 * @param {Request} request
 * @returns {{ rule: object, url: string } | null} the rewritten URL (query preserved) or null
 */
export function matchRewrite(rules, request) {
  const url = new URL(request.url);
  for (const rule of rules) {
    if (rule.source !== url.pathname) continue;
    if (!conditionsMatch(rule, request)) continue;
    const target = new URL(rule.destination, url);
    target.search = url.search;
    return { rule, url: target.href };
  }
  return null;
}

// ---------------------------------------------------------------- a page's own metadata

/** Elements whose content is markup, but not the page's own metadata. */
const INERT_ELEMENTS = new Set(["template", "noscript", "svg", "math"]);
const FOREIGN_ELEMENTS = new Set(["svg", "math"]);

/**
 * Every `<link>`, `<meta>` and `<base>` that is really part of a page: nothing in a comment, in raw text, or
 * in an inert element. Core's tokenizer decides what is a tag, so a page's headers and its compact version
 * read the same markup. Ends at markup that never closes.
 * @param {string} html
 * @returns {Array<{ name: string, attrs: Record<string, string> }>}
 */
function metadataTags(html) {
  const tags = [];
  if (typeof html !== "string" || html.length === 0) return tags;
  const open = []; // the inert elements around this point
  const onToken = (token) => {
    if (token.kind === "link") {
      if (open.length === 0) tags.push({ name: "link", attrs: token.attrs });
      return;
    }
    if (token.kind !== "tag") return;
    const { name, attrs } = token;
    if (token.end) {
      const at = INERT_ELEMENTS.has(name) ? open.lastIndexOf(name) : -1;
      if (at !== -1) open.length = at;
      return;
    }
    const isForeign = FOREIGN_ELEMENTS.has(name) || open.some((outer) => FOREIGN_ELEMENTS.has(outer));
    if (isForeign && token.selfClosing) return;
    if (INERT_ELEMENTS.has(name)) open.push(name);
    else if (open.length === 0 && (name === "meta" || name === "base")) tags.push({ name, attrs });
  };
  // Only the tokens matter here: whether the page can be made compact is not this function's question.
  inspectHtml(html, { maxBytes: Number.MAX_SAFE_INTEGER, minTextLength: 1, onToken });
  return tags;
}

const NAMED_ENTITIES = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

/** An attribute's value with its numeric and basic named character references decoded, once. */
const decodeAttribute = (value) => value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|quot|apos|lt|gt));/gi, (reference, decimal, hex, name) => {
  if (name) return NAMED_ENTITIES[name.toLowerCase()];
  const code = decimal ? Number(decimal) : parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : reference;
});

const attributeOf = (tag, name) => (Object.hasOwn(tag.attrs, name) ? decodeAttribute(tag.attrs[name]).trim() : "");

/** A URL reference resolved against `base`, or null. */
function resolveUrl(reference, base) {
  try {
    return new URL(reference, base).href;
  } catch {
    return null;
  }
}

/** The robots rules a page may state. Anything else in the tag is left out of the header. */
const ROBOTS_RULE_RE = new RegExp(`^(?:${[
  "noindex", "nofollow", "none", "noarchive", "nosnippet", "noimageindex", "notranslate", "nositelinkssearchbox", "indexifembedded", "noai", "noimageai",
  "index", "follow", "all", "max-(?:snippet|video-preview):(?:-1|\\d{1,10})", "max-image-preview:(?:none|standard|large)",
  "unavailable_after: ?(?=[^ ]*\\d)[a-z0-9:+. -]{4,40}",
].join("|")})$`);
/** Rules that change nothing on their own: a page that has only these is an ordinary indexable page. */
const PERMISSIVE_ROBOTS_RULES = new Set(["index", "follow", "all", "indexifembedded"]);

/** The rules in one robots `content` value, in lowercase and without the ones that are not valid. */
function robotsRules(content) {
  return content.toLowerCase().replace(/\s+/g, " ")
    // "Wed, 03 Dec 2025 ..." would be cut in two at its comma, and says no more than the date does.
    .replace(/\b(unavailable_after ?: ?)(?:mon|tue|wed|thu|fri|sat|sun)[a-z]* ?, ?/g, "$1")
    .split(",")
    .map((rule) => rule.trim().replace(/^(max-[a-z-]+) ?: ?/, "$1:").replace(/^unavailable_after ?:/, "unavailable_after:"))
    .filter((rule) => ROBOTS_RULE_RE.test(rule));
}

/** All of a page's robots rules, or none when they do not restrict anything. */
function restrictiveRobotsRules(rules) {
  if (rules.every((rule) => PERMISSIVE_ROBOTS_RULES.has(rule))) return [];
  const overruled = new Set();
  const isNone = rules.includes("none");
  if (isNone || rules.includes("noindex")) overruled.add("index").add("all");
  if (isNone || rules.includes("nofollow")) overruled.add("follow").add("all"); // "all" is "index, follow"
  return [...new Set(rules)].filter((rule) => !overruled.has(rule));
}

/**
 * What a page's `<head>` says that its Markdown version can only say in response headers: its canonical
 * URL, and its robots rules when they restrict something.
 * @param {string} html the original page
 * @param {{ enrolledPath?: string, siteOrigin?: string | null }} [options] the page's own URL. Without a
 *   valid `siteOrigin` a relative canonical is unknown, and a page that names none gets none
 * @returns {{ canonicalUrl: string | null, ambiguousCanonical: boolean, metaRobotsDirectives: string[] }}
 *   `ambiguousCanonical` when the page names several different URLs, so none of them is used
 */
export function extractHtmlMarkdownMetadata(html, { enrolledPath, siteOrigin } = {}) {
  let origin = null;
  try {
    origin = assertSiteOrigin(siteOrigin);
  } catch {
    // Not a usable origin: the same as none.
  }
  const hrefs = [];
  const rules = [];
  let base = null;
  for (const tag of metadataTags(html)) {
    if (tag.name === "link") {
      const href = attributeOf(tag, "href");
      if (href !== "" && attributeOf(tag, "rel").toLowerCase().split(/\s+/).includes("canonical")) hrefs.push(href);
    } else if (tag.name === "meta") {
      if (attributeOf(tag, "name").toLowerCase() === "robots") rules.push(...robotsRules(attributeOf(tag, "content")));
    } else if (tag.name === "base" && Object.hasOwn(tag.attrs, "href")) base ??= attributeOf(tag, "href");
  }

  const pageUrl = origin && resolveUrl(enrolledPath || "/", origin);
  const baseUrl = pageUrl && ((base && resolveUrl(base, pageUrl)) ?? pageUrl);
  const resolveCanonical = (href) => {
    if (/^https?:\/\//i.test(href)) return resolveUrl(href);
    return baseUrl && !/^[a-z][a-z0-9+.-]*:/i.test(href) ? resolveUrl(href, baseUrl) : null;
  };
  const canonicals = new Set(hrefs.map(resolveCanonical).filter((url) => formatCanonicalLink(url) !== null));
  const ambiguousCanonical = canonicals.size > 1;
  let canonicalUrl = null;
  if (canonicals.size === 1) [canonicalUrl] = canonicals;
  else if (hrefs.length === 0 && enrolledPath) canonicalUrl = pageUrl;
  return { canonicalUrl, ambiguousCanonical, metaRobotsDirectives: restrictiveRobotsRules(rules) };
}

/**
 * The response headers of a page's Markdown version: the site's own for that path, plus what the page's
 * HTML says in its `<head>`. A page that search engines may index stays that way. X-Content-Type-Options is
 * always nosniff, whatever the site sets: Markdown can quote markup, and must never be read as HTML.
 * @param {Record<string, string> | null | undefined} baseHeaders the site's headers for the path, lowercase names
 * @param {{ canonicalUrl?: string | null, ambiguousCanonical?: boolean, metaRobotsDirectives?: string[] }} [metadata]
 *   from extractHtmlMarkdownMetadata()
 * @returns {Record<string, string>} a new object with lowercase names
 */
export function buildMarkdownResponseHeaders(baseHeaders, metadata) {
  const { canonicalUrl = null, ambiguousCanonical = false, metaRobotsDirectives = [] } = metadata ?? {};
  const headers = { ...baseHeaders };
  headers["x-content-type-options"] = "nosniff";
  const robots = mergeRobotsTag(headers["x-robots-tag"], metaRobotsDirectives);
  if (robots !== null) headers["x-robots-tag"] = robots;
  const canonical = ambiguousCanonical || hasCanonicalLinkHeader(headers.link) ? null : formatCanonicalLink(canonicalUrl);
  if (canonical !== null) headers.link = headers.link ? `${headers.link}, ${canonical}` : canonical;
  return headers;
}
