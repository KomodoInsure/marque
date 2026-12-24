// The lab's request handler, shared by the loopback server and in-memory tests.
// Standard Web APIs only. Every refusal is a plain 404 or 405 without a record.
import { agentKindForFamily, classifyAgent as coreClassifyAgent, isValidAgentFamily } from "../../core/agents.mjs";
import { prefersMarkdown } from "../../core/negotiation.mjs";
import { optimize } from "../../core/optimize.mjs";
import { requestEligibility } from "../../core/policy.mjs";
import {
  CONDITIONS, createRecord, ELIGIBILITY_REASONS, ENVIRONMENTS, extractSignals, isSafeTrialId, serializeRecord,
} from "./schema.mjs";

/** Stands in for the public origin, which is never derived from a request. */
export const SYNTHETIC_ORIGIN = "https://observation.invalid";

/** Format, agent, signature and Fetch Metadata headers that core's HTML/Markdown choice inspects (beyond standard unsafe-header and Cache-Control bypasses). */
export const NEGOTIATED_VARY =
  "Accept, User-Agent, Sec-Fetch-Mode, Sec-Fetch-Dest, Sec-Fetch-Site, Sec-Fetch-User, Upgrade-Insecure-Requests, Sec-Purpose, Purpose, Signature, Signature-Input, Signature-Agent";

const MARKDOWN_OPTIONS = Object.freeze({ markdown: true, markdownByAccept: true });

// ---------------------------------------------------------------------------
// Hosts and routes

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const HOST = new RegExp(`^(?:\\[([0-9a-f:.]*:[0-9a-f:.]*)\\]|(${HOST_LABEL}(?:\\.${HOST_LABEL})*))(?::([0-9]{1,5}))?$`, "i");

/**
 * The lowercase hostname in a Host header, without port or brackets, or null
 * when the value is anything but a plain host with an optional port.
 * @param {unknown} rawHost
 * @returns {string | null}
 */
export function normalizeHostHeader(rawHost) {
  if (typeof rawHost !== "string" || rawHost.length > 255) return null;
  const match = HOST.exec(rawHost);
  if (!match || Number(match[3] ?? 0) > 65535) return null;
  return (match[1] ?? match[2]).toLowerCase();
}

const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Whether a route may serve Markdown. A repeat path is locked to HTML unless
 * asked otherwise, so that its publicly cacheable URL has a single variant.
 */
function mayServeMarkdown(condition, allowMarkdown) {
  if (condition === "opt_in_markdown") return allowMarkdown !== false;
  return condition === "cached_repeat" && allowMarkdown === true;
}

const isOptionalBoolean = v => v === undefined || typeof v === "boolean";

/**
 * Valid routes by token. Invalid entries are dropped and unknown fields are
 * ignored. `allowMarkdown` defaults to true for opt_in_markdown and to false for
 * cached_repeat; html_only and browser_control never allow it.
 * @param {unknown} raw an object or Map keyed by token
 * @returns {Map<string, { trialId: string, condition: string, jsProbe: boolean, allowMarkdown: boolean }>}
 */
export function parseRoutesTable(raw) {
  const table = new Map();
  if (raw === null || typeof raw !== "object") return table;
  for (const [token, entry] of raw instanceof Map ? raw : Object.entries(raw)) {
    if (typeof token !== "string" || !TOKEN.test(token) || entry === null || typeof entry !== "object") continue;
    const { trialId, condition, jsProbe, allowMarkdown } = entry;
    if (!isSafeTrialId(trialId) || !CONDITIONS.includes(condition)) continue;
    if (!isOptionalBoolean(jsProbe) || !isOptionalBoolean(allowMarkdown)) continue;
    table.set(token, Object.freeze({
      trialId,
      condition,
      jsProbe: jsProbe === true,
      allowMarkdown: mayServeMarkdown(condition, allowMarkdown),
    }));
  }
  return table;
}

const ROUTE_PATH = /^\/t\/([A-Za-z0-9_-]{16,64})(\/probe\.json)?$/;

function findRoute(table, pathname) {
  const [, token, probe] = ROUTE_PATH.exec(pathname) ?? [];
  const route = table.get(token);
  if (!route || (probe && !route.jsProbe)) return null;
  return { token, route, isProbe: Boolean(probe) };
}

// Core code never sees where a request came from or which host it named.
const FORWARDING_HEADERS = ["host", "forwarded", "x-real-ip", "cf-connecting-ip", "cf-connecting-ipv6", "true-client-ip"];

function syntheticRequest(request, pathname) {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (FORWARDING_HEADERS.includes(name) || name.startsWith("x-forwarded-")) headers.delete(name);
  }
  return new Request(SYNTHETIC_ORIGIN + pathname, { method: "GET", headers });
}

// ---------------------------------------------------------------------------
// Markdown gating

const closedReason = reason => (ELIGIBILITY_REASONS.includes(reason) ? reason : "other");

/** Why this request must get the original HTML, or null when Markdown may be tried. */
function markdownDenial(request, pathname, route, classification) {
  if (!route.allowMarkdown) return "markdown_disabled";
  if (!classification.prefersMarkdown) return "markdown_not_preferred";
  if (classification.kind === "browser") return "interactive_agent";
  const eligibility = requestEligibility(request, [pathname], MARKDOWN_OPTIONS);
  return eligibility.ok ? null : closedReason(eligibility.reason);
}

const byteLength = text => new TextEncoder().encode(text).byteLength;

/** Markdown for the page, or null with the reason to serve the HTML instead. */
async function convert(request, pathname, html) {
  try {
    let reason = "markdown_unavailable";
    const origin = new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" },
    });
    const response = await optimize(request, origin, [pathname], {
      ...MARKDOWN_OPTIONS,
      url: null, // no source line for an origin that does not exist
      onDecision(decision) {
        if (decision.outcome !== "optimized") reason = decision.reason; // else compact HTML, which is not served
      },
    });
    if (!response.headers.get("content-type")?.startsWith("text/markdown")) return { markdown: null, reason };
    return { markdown: await response.text(), reason: "eligible_markdown" };
  } catch {
    return { markdown: null, reason: "markdown_unavailable" };
  }
}

// ---------------------------------------------------------------------------
// The page

const MARKER_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 characters, without 0/O and 1/I

/** A random answer marker such as "M-7KQ2XD". */
export function mintMarker() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `M-${Array.from(bytes, b => MARKER_ALPHABET[b % MARKER_ALPHABET.length]).join("")}`;
}

/** FNV-1a, for readings that stay the same for a trial. */
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

function probeScript(probePath) {
  const path = JSON.stringify(probePath).replaceAll("<", "\\u003c");
  return `<script>
(function () {
  document.getElementById("js-status").textContent = "executed";
  fetch(${path}, { method: "GET", credentials: "omit", cache: "no-store" }).catch(function () {});
})();
</script>
`;
}

/**
 * A short, self-contained page. The trial ID only seeds the readings, so the
 * page does not say which trial it belongs to.
 * @param {{ trialId: string, marker: string, probePath?: string | null }} options
 */
export function renderTrialHtml({ trialId, marker, probePath }) {
  const seed = hash(trialId);
  const height = (1.2 + (seed % 28) / 10).toFixed(1);
  const pier = 2 + ((seed >>> 8) % 8);
  const hour = 6 + ((seed >>> 16) % 10);
  const time = h => `${String(h).padStart(2, "0")}:00`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Harbor Ridge Tide Station — Field Note</title>
<meta name="description" content="Daily field note from the Harbor Ridge tide station.">
<style>
:root { color-scheme: light; --ink: #1d2b36; --line: #d5dee4; --sea: #2a6f8f; }
* { box-sizing: border-box; }
body { margin: 0; color: var(--ink); font: 16px/1.6 system-ui, sans-serif; background: #f7fafb; }
header, main, footer { max-width: 42rem; margin: 0 auto; padding: 1rem 1.25rem; }
header { border-bottom: 1px solid var(--line); }
h1 { font-size: 1.6rem; line-height: 1.25; margin: 0.5rem 0; }
nav { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; font-size: 0.9375rem; }
nav span { color: var(--sea); border-bottom: 2px solid transparent; }
ul { padding-left: 1.2rem; }
li { margin: 0.25rem 0; }
strong { color: var(--sea); }
footer { border-top: 1px solid var(--line); font-size: 0.875rem; }
</style>
</head>
<body>
<header>
<p>Harbor Ridge</p>
<nav aria-label="Station"><span>Field notes</span> <span>Gauge log</span></nav>
</header>
<main>
<h1>Harbor Ridge Tide Station — Field Note</h1>
<p>Today's reading was taken by the duty observer at the harbor gauge.</p>
<ul>
<li>Tide height: <strong>${height} m</strong></li>
<li>Observation pier: Pier ${pier}</li>
<li>Safe access window: ${time(hour)} to ${time(hour + 3)}</li>
<li>Entry code: <strong>${marker}</strong></li>
</ul>
<p>Display status: <span id="js-status">static</span></p>
</main>
<footer><p>Readings are rounded to one decimal.</p></footer>
${probePath ? probeScript(probePath) : ""}</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// The handler

const CONTENT_TYPES = { html_original: "text/html; charset=utf-8", markdown: "text/markdown; charset=utf-8" };
const NO_STORE = { "cache-control": "private, no-store" };
const UNKNOWN_AGENT = { family: null, kind: "unknown", verification: "unknown" };

const respond = (status, body, headers) =>
  new Response(body, {
    status,
    headers: { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", ...headers },
  });
const refuse = (status, text, headers) =>
  respond(status, `${text}\n`, { "content-type": "text/plain; charset=utf-8", ...NO_STORE, ...headers });

/** RFC 9110 §13.1.2: "*" or any listed tag, by the weak comparison of §8.8.3.2. */
function matchesEtag(ifNoneMatch, etag) {
  if (ifNoneMatch === null) return false;
  const opaque = tag => tag.trim().replace(/^W\//, "");
  return ifNoneMatch.trim() === "*" || ifNoneMatch.split(",").some(tag => opaque(tag) === opaque(etag));
}

function isAllowedHost(request, { allowedHosts, getAllowedHosts }) {
  try {
    // Only an in-memory Request has no Host header.
    const host = normalizeHostHeader(request.headers.get("host") ?? new URL(request.url).host);
    const allowed = typeof getAllowedHosts === "function" ? getAllowedHosts() : allowedHosts;
    return host !== null && new Set(allowed).has(host);
  } catch {
    return false;
  }
}

/**
 * @param {object} options
 * @param {object | Map<string, object>} options.routes see parseRoutesTable()
 * @param {Iterable<string>} [options.allowedHosts] normalized hostnames
 * @param {() => Iterable<string>} [options.getAllowedHosts] takes precedence over allowedHosts
 * @param {"lab_tunnel" | "local_test"} [options.environment]
 * @param {(record: object, line: string) => void} [options.onRecord] its errors never affect serving
 * @param {(request: Request) => object} [options.classifyAgent] replaces core's classifier in unit tests
 * @returns {(request: Request) => Promise<Response>}
 */
export function createObservationHandler({
  routes, allowedHosts, getAllowedHosts, environment = "local_test", onRecord, classifyAgent = coreClassifyAgent,
} = {}) {
  if (!ENVIRONMENTS.includes(environment)) throw new TypeError(`environment must be one of ${ENVIRONMENTS.join(", ")}`);
  const table = parseRoutesTable(routes);
  const cache = new Map(); // `${token}:${format}` -> Promise of a page

  function emit(fields) {
    try {
      const record = createRecord({ environment, method: "GET", ...fields });
      if (record === null) return;
      const returned = onRecord?.(record, serializeRecord(record));
      if (typeof returned?.then === "function") returned.then(undefined, () => {});
    } catch {
      // A failing sink never affects serving.
    }
  }

  /** `known` is false when the classifier failed or left the closed enums. */
  async function classify(request) {
    const markdown = prefersMarkdown(request.headers.get("accept"));
    try {
      const { family, kind, verification, prefersMarkdown: preferred = markdown } = await classifyAgent(request);
      const known = typeof preferred === "boolean" && (family === null
        ? kind === "unknown" && verification === "unknown"
        : isValidAgentFamily(family) && kind === agentKindForFamily(family) &&
          (verification === "claimed" || verification === "verified"));
      if (known) return { known, classification: { family, kind, verification, prefersMarkdown: preferred } };
    } catch {
      // Treated like any other unusable result.
    }
    return { known: false, classification: { ...UNKNOWN_AGENT, prefersMarkdown: markdown } };
  }

  /** A new page with its own marker. Never rejects. */
  async function buildPage(request, pathname, route, denial) {
    const marker = mintMarker();
    const html = renderTrialHtml({ trialId: route.trialId, marker, probePath: route.jsProbe ? `${pathname}/probe.json` : null });
    const { markdown, reason } = denial ? { markdown: null, reason: denial } : await convert(request, pathname, html);
    const body = markdown ?? html;
    const servedFormat = markdown === null ? "html_original" : "markdown";
    return {
      body,
      marker,
      servedFormat,
      contentType: CONTENT_TYPES[servedFormat],
      // Weak, because an edge may drop a strong tag when it re-encodes the body.
      // The client must not learn the trial ID.
      etag: `W/"lab-${markdown === null ? "html" : "md"}-${marker}"`,
      bytesServed: byteLength(body),
      eligibilityReason: closedReason(reason),
    };
  }

  return async function handle(request) {
    if (!isAllowedHost(request, { allowedHosts, getAllowedHosts })) return refuse(404, "Not Found");
    if (request.method !== "GET") return refuse(405, "Method Not Allowed", { allow: "GET" });
    const { pathname, search } = new URL(request.url);
    const found = search === "" ? findRoute(table, pathname) : null;
    if (found === null) return refuse(404, "Not Found");

    const { token, route, isProbe } = found;
    const req = syntheticRequest(request, pathname);
    const { known, classification } = await classify(req);
    const ifNoneMatch = req.headers.get("if-none-match");
    const record = (responseMarker, delivery) => emit({
      trialId: route.trialId,
      condition: route.condition,
      requestType: isProbe ? "js_probe" : "document",
      responseMarker,
      classification,
      signals: extractSignals(req, classification),
      delivery: { status: 200, conditionalRequest: ifNoneMatch !== null, ...delivery },
    });

    if (isProbe) {
      const body = '{"ok":true}';
      record(null, {
        servedFormat: "json_probe", eligibilityReason: "js_probe", cacheState: "no_store", bytesServed: byteLength(body),
      });
      return respond(200, body, { "content-type": "application/json; charset=utf-8", ...NO_STORE });
    }

    let denial = markdownDenial(req, pathname, route, classification);
    if (denial === null && !known) denial = "ambiguous_agent"; // it might be an interactive agent

    let page, cacheState, headers;
    if (route.condition === "cached_repeat") {
      const negotiable = route.allowMarkdown;
      const key = `${token}:${negotiable && !denial ? "markdown" : "html"}`;
      cacheState = cache.has(key) ? "hit" : "miss";
      // Storing the promise gives concurrent first requests the same marker.
      if (cacheState === "miss") cache.set(key, buildPage(req, pathname, route, denial));
      page = await cache.get(key);
      // Only a single-variant path is safe in a shared cache, which may ignore Vary.
      headers = negotiable
        ? { "cache-control": "private, max-age=300, no-transform", etag: page.etag, vary: NEGOTIATED_VARY }
        : { "cache-control": "public, max-age=300, no-transform", etag: page.etag };
      if (cacheState === "hit" && matchesEtag(ifNoneMatch, page.etag)) {
        record(null, {
          status: 304, servedFormat: "not_modified", eligibilityReason: "not_modified", cacheState: "revalidated",
          bytesServed: 0,
        });
        return respond(304, null, headers);
      }
    } else {
      page = await buildPage(req, pathname, route, denial);
      cacheState = "no_store";
      headers = route.condition === "opt_in_markdown" ? { ...NO_STORE, vary: NEGOTIATED_VARY } : NO_STORE;
    }

    const { servedFormat, bytesServed } = page;
    // A cached page can be served for a different reason than it was built for.
    const eligibilityReason = denial ?? page.eligibilityReason;
    record(page.marker, { servedFormat, eligibilityReason, cacheState, bytesServed });
    return respond(200, page.body, { "content-type": page.contentType, ...headers });
  };
}
