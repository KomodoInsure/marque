// Vercel / Next.js routing rules for Marque. Pure data plus a tiny offline
// matcher; no node:* imports, no dependencies beyond core (Web-standard only).
//
// One exact `beforeFiles` rewrite per enrolled path. Browsers never match the
// user-agent clause, so they never reach Marque code. The rule is only a
// prefilter: core's shouldOptimize/optimize make the final decision.
import { UNSAFE_REQUEST_HEADERS } from "../../core/index.mjs";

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

/** Rewrite destination segment for the enrolled homepage "/" (a catch-all route needs one segment). */
export const ROOT_SEGMENT = "/__root";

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
export const READER_UA_VALUE = `.*(?:^|[\\s(;])(${READER_TOKENS.map(caseless).join("|")})(?:[/\\s;)]|$).*`;

export function assertExactPath(path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new TypeError(`marque: enrolled path must start with a single "/": ${JSON.stringify(path)}`);
  }
  // Exact paths only: no path-to-regexp params, wildcards, groups, queries or traversal.
  if (/[:*?+()[\]{}#\\%\s]/.test(path) || /(^|\/)\.\.?(\/|$)/.test(path) || path.includes("//")) {
    throw new TypeError(`marque: enrolled path must be an exact literal path: ${JSON.stringify(path)}`);
  }
  if (path === ROOT_SEGMENT) {
    throw new TypeError(`marque: ${ROOT_SEGMENT} is reserved for the homepage rewrite; enroll "/" instead`);
  }
}

function assertPrefix(prefix) {
  if (typeof prefix !== "string" || !/^\/[A-Za-z0-9._~\-/]*[A-Za-z0-9._~-]$/.test(prefix) || prefix.includes("//")) {
    throw new TypeError(`marque: prefix must look like "/api/marque": ${JSON.stringify(prefix)}`);
  }
}

/**
 * One `beforeFiles` rewrite per enrolled path. No wildcards.
 * @param {string[]} paths exact URL paths, e.g. ["/pricing"]
 * @param {{ prefix?: string }} [options]
 */
export function marqueRewrites(paths, { prefix = "/api/marque" } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError("marque: paths must be a non-empty array");
  assertPrefix(prefix);
  const seen = new Set();
  return paths.map((path) => {
    assertExactPath(path);
    if (seen.has(path)) throw new TypeError(`marque: duplicate enrolled path ${path}`);
    seen.add(path);
    return {
      source: path,
      // "/" -> "/api/marque/__root": "/api/marque/" would not reach a required
      // catch-all route and is folded by trailing-slash handling.
      destination: prefix + (path === "/" ? ROOT_SEGMENT : path),
      has: [{ type: "header", key: "user-agent", value: READER_UA_VALUE }],
      missing: MISSING_HEADERS.map((key) => ({ type: "header", key })),
    };
  });
}

/**
 * Guard for a site that ALREADY has `headers()` rules (next.config.mjs, or
 * `headers` in vercel.json) on enrolled paths. Not needed for a default install.
 *
 * Next applies `headers()` by *source* path after the rewrite, on top of what
 * the Marque handler returned (seen live on Next 16.5.3: a plain rule replaced
 * the handler's `private, no-store` on the optimized body). These rules match
 * exactly the requests the rewrite does NOT match: one rule with the reader
 * user-agent `missing`, plus one rule per MISSING_HEADERS entry (1 + 16 = 17
 * rules per path, each counting toward Vercel's route limit).
 *
 * Never use `headers()` to force `Cache-Control: public` onto an enrolled path:
 * the rule applies to every method and response, so it also turns a dynamic,
 * cookie/session or POST response's `private, no-store` into `public`. Use
 * createHandler's `loadPage` for static pages instead.
 * @param {string[]} paths the same enrolled paths given to marqueRewrites
 * @param {Array<{key: string, value: string}>} headers
 */
export function marqueHeaders(paths, headers) {
  if (!Array.isArray(headers) || headers.length === 0 ||
    !headers.every((h) => h && typeof h.key === "string" && typeof h.value === "string")) {
    throw new TypeError("marque: headers must be a non-empty array of { key, value }");
  }
  return marqueRewrites(paths).flatMap(({ source, has }) => [
    { source, missing: has, headers },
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
