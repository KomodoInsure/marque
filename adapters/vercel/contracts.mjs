// Constants and checks every Vercel entry point must agree on. No imports, so the prebuilt Edge
// function can carry this file without the routing rules or the HTML optimizer.

/** Next/Vercel cache-status response headers. They describe the original page, never a compact response. */
export const CACHE_STATUS_HEADERS = Object.freeze([
  "x-nextjs-cache", "x-nextjs-prerender", "x-nextjs-stale-time", "x-vercel-cache",
]);

/** Rewrite destination segment for the enrolled homepage "/" (a catch-all route needs one segment). */
export const ROOT_SEGMENT = "/__root";

/**
 * Throws unless `path` is one exact, literal URL path that can be enrolled.
 * @param {unknown} path
 * @throws {TypeError}
 */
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

// ---------------------------------------------------------------- conditional requests

/** Request headers that ask about one exact version of a page (lowercase). */
export const CONDITIONAL_REQUEST_HEADERS = Object.freeze(["if-match", "if-none-match", "if-modified-since", "if-unmodified-since"]);

/**
 * A conditional request, even one with an empty value. Only the site itself has the validators to answer
 * it properly: with 304, 412 or the whole page.
 * @param {Request} request
 * @returns {boolean}
 */
export const hasConditionalHeader = (request) => CONDITIONAL_REQUEST_HEADERS.some((name) => request.headers.has(name));

// ---------------------------------------------------------------- agent observation

/**
 * The options that decide which requests reach Marque, checked, and what each one comes to. All are off by
 * default. `markdownByAccept` without `markdown`, and `trustVercelVerifiedBot` without `observeAgents`, have
 * nothing to act on: they are off in the result, and that is not an error.
 * @param {object} [options]
 * @param {boolean} [options.markdown]
 * @param {boolean} [options.markdownByAccept]
 * @param {boolean} [options.observeAgents]
 * @param {boolean} [options.trustVercelVerifiedBot]
 * @returns {Readonly<{ markdown: boolean, markdownByAccept: boolean, observeAgents: boolean, trustVercelVerifiedBot: boolean }>}
 * @throws {TypeError} on anything but a boolean, whether or not the option would do something
 */
export function assertObservationOptions({
  markdown = false, markdownByAccept = false, observeAgents = false, trustVercelVerifiedBot = false,
} = {}) {
  for (const [name, value] of Object.entries({ markdown, markdownByAccept, observeAgents, trustVercelVerifiedBot })) {
    if (typeof value !== "boolean") throw new TypeError(`marque: ${name} must be true or false`);
  }
  return Object.freeze({
    markdown, markdownByAccept: markdown && markdownByAccept, observeAgents, trustVercelVerifiedBot: observeAgents && trustVercelVerifiedBot,
  });
}

/**
 * Vercel's bot headers. Only the first three are ever read. A claimed name is what the client says of itself.
 * None may go on to another request, where it would look like Vercel's word about that request.
 */
export const VERCEL_BOT_HEADERS = Object.freeze([
  "x-vercel-verified-bot", "x-vercel-bot-status", "x-vercel-bot-name", "x-vercel-bot-category", "x-vercel-claimed-bot-name",
]);

const VERCEL_BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The bot that Vercel says it verified for this request, or null. Never throws. Only for a deployment whose
 * owner has set `trustVercelVerifiedBot`: these are ordinary headers wherever Vercel does not set them itself.
 *
 * Both the header and the status are required, each with exactly one value: Vercel also reports bots whose
 * status is something else, such as an impersonation. Repeated headers arrive as one value with a comma in it,
 * so none of the three exact checks accepts them.
 * @param {Request} request
 * @returns {Readonly<{ verified: true, botName: string }> | null} the name in lowercase
 */
export function readVercelVerifiedBotMetadata(request) {
  try {
    const { headers } = request;
    if (headers.get("x-vercel-verified-bot") !== "true") return null;
    if (headers.get("x-vercel-bot-status") !== "verified") return null;
    const name = headers.get("x-vercel-bot-name");
    if (typeof name !== "string" || !VERCEL_BOT_NAME_RE.test(name)) return null;
    return Object.freeze({ verified: true, botName: name.toLowerCase() });
  } catch {
    return null;
  }
}

/**
 * The names Vercel gives verified bots, in lowercase, and the family of core/agents.mjs each one is evidence
 * of. A name that is not here is evidence of nothing.
 */
export const VERCEL_VERIFIED_BOT_ALLOWLIST = Object.freeze({
  // readers
  "chatgpt-user": "ChatGPT-User",
  "claude-user": "Claude-User",
  "perplexity-user": "Perplexity-User",
  // fetchers
  "google-gemininotebook": "Google-GeminiNotebook",
  "google-notebooklm": "Google-GeminiNotebook",
  "mistralai-user": "MistralAI-User",
  "exauser": "ExaUser",
  "shap-user": "Shap-User",
  "firecrawlagent": "FirecrawlAgent",
  "duckassistbot": "DuckAssistBot",
  "meta-externalfetcher": "Meta-ExternalFetcher",
  // browsers
  "claude-agent": "Claude-Agent",
  "google-agent": "Google-Agent",
  "chatgpt-agent": "ChatGPT-Agent",
  "chatgpt-operator": "ChatGPT-Agent",
  // search
  "oai-searchbot": "OAI-SearchBot",
  "claude-searchbot": "Claude-SearchBot",
  "perplexitybot": "PerplexityBot",
  "googlebot": "Googlebot",
  "bingbot": "Bingbot",
  "duckduckbot": "DuckDuckBot",
  "applebot": "Applebot",
  "exasearchbot": "ExaSearchBot",
  "shapbot": "ShapBot",
  // training
  "gptbot": "GPTBot",
  "claudebot": "ClaudeBot",
  "ccbot": "CCBot",
  "bytespider": "Bytespider",
  "meta-externalagent": "Meta-ExternalAgent",
});

/**
 * A function that gives the evidence Vercel has about a request's agent, as core's classifyAgent() takes it,
 * or undefined. It never throws. A verified bot that is not on the list is no evidence, not a bot without a name.
 * @returns {(request: Request) => Readonly<{ host: Readonly<{ verified: true, family: string }> }> | undefined}
 */
export function createVercelAgentEvidenceGetter() {
  return (request) => {
    const metadata = readVercelVerifiedBotMetadata(request);
    if (metadata === null || !Object.hasOwn(VERCEL_VERIFIED_BOT_ALLOWLIST, metadata.botName)) return undefined;
    return Object.freeze({ host: Object.freeze({ verified: true, family: VERCEL_VERIFIED_BOT_ALLOWLIST[metadata.botName] }) });
  };
}

/** The evidence core takes while serving. It can only have a request refused. */
export const SERVING_EVIDENCE_KEYS = Object.freeze(["host", "verifiedSignature", "verifySignature"]);
/** The evidence core's classifyAgent() takes, and all that is kept of a site's own answer. */
export const EVIDENCE_KEYS = Object.freeze([...SERVING_EVIDENCE_KEYS, "clientIp", "ipRanges"]);
/** What an evidence reader would say of a request that nobody is asked about. */
export const NO_EVIDENCE = Object.freeze({ serving: undefined, analytics: undefined, failed: false });

/** Whether a value is a promise, or acts like one: that answer comes too late. Its rejection is contained. */
function isAsyncResult(value) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  if (typeof value.then !== "function") return false;
  Promise.resolve(value).catch(() => {});
  return true;
}

/**
 * A signature check that runs on its first use and at most once, always on `request`. The collector and core
 * both ask for it, core in more than one step, and a check may accept a nonce only once. One that throws or
 * returns a promise proves nothing, which core reads from undefined.
 */
function verifyOnce(verify, owner, request) {
  let isDone = false;
  let answer;
  return function verifySignature() {
    if (!isDone) {
      isDone = true;
      try {
        const result = Reflect.apply(verify, owner, [request]);
        answer = isAsyncResult(result) ? undefined : result;
      } catch {
        // No answer.
      }
    }
    return answer;
  };
}

/** The fields of a site's own answer that can be used. Throws for a promise, and for a field that cannot be read. */
function keepEvidence(raw, request) {
  if (isAsyncResult(raw)) throw new TypeError("marque: getAgentEvidence must be synchronous");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const kept = {};
  for (const key of EVIDENCE_KEYS) {
    const value = raw[key];
    if (value !== undefined && !isAsyncResult(value)) kept[key] = value;
  }
  if (typeof kept.verifySignature === "function") kept.verifySignature = verifyOnce(kept.verifySignature, raw, request);
  return kept;
}

/** The given fields of `evidence` that are set, or undefined for none. */
function pickEvidence(evidence, keys) {
  const fields = keys.filter((key) => evidence[key] !== undefined).map((key) => [key, evidence[key]]);
  return fields.length > 0 ? Object.fromEntries(fields) : undefined;
}

/**
 * What is known about who sent a request: what Vercel says, when it is to be believed, then what the site's own
 * `getAgentEvidence` says. Every Vercel entry point serves by it. Null when there is nobody to ask. The
 * `getAgentEvidence` of an `analytics` option is the collector's alone and must never be given here.
 *
 * The reader never throws. Call it once for each GET, with the original request. `serving` is for core, and
 * `analytics` for the collector: both hold the same verifySignature, so they cannot disagree. `failed` says that
 * the site's own function threw or returned a promise. Then nobody knows who is asking, and only named readers may be
 * served. An answer that is no object, such as null, is not a failure.
 * @param {{ getAgentEvidence?: ((request: Request) => object | null | undefined) | null, trustVercelVerifiedBot?: boolean }} [options]
 * @returns {((request: Request) => { serving: object | undefined, analytics: object | undefined, failed: boolean }) | null}
 * @throws {TypeError} on a `getAgentEvidence` that is not a function
 */
export function createServingEvidenceReader({ getAgentEvidence, trustVercelVerifiedBot = false } = {}) {
  const hasCaller = typeof getAgentEvidence === "function";
  if (!hasCaller && getAgentEvidence !== undefined && getAgentEvidence !== null) {
    throw new TypeError("marque: getAgentEvidence must be a function");
  }
  const readVercel = trustVercelVerifiedBot ? createVercelAgentEvidenceGetter() : null;
  if (!hasCaller && !readVercel) return null;
  return function readEvidence(request) {
    const vercel = readVercel ? readVercel(request) : undefined;
    let caller;
    let failed = false;
    if (hasCaller) {
      try {
        caller = keepEvidence(getAgentEvidence(request), request);
      } catch {
        failed = true;
      }
    }
    const merged = { ...vercel, ...caller };
    return { serving: pickEvidence(merged, SERVING_EVIDENCE_KEYS), analytics: pickEvidence(merged, EVIDENCE_KEYS), failed };
  };
}

/** A copy of a GET for the `getAgentEvidence` of an `analytics` option, which must not change the request that is served. */
export function copyForTelemetry(request) {
  try {
    return request.method === "GET" ? request.clone() : request;
  } catch {
    return request;
  }
}

// ---------------------------------------------------------------- published IP ranges

/** The most ranges one family may have, which is also core's own limit for a list it reads. */
export const MAX_AGENT_IP_PREFIXES_PER_FAMILY = 4096;
/** The most ranges one build may have, repeated ones included. */
export const MAX_AGENT_IP_TOTAL_PREFIXES = 4096;

// The address rules of core/agents.mjs, repeated here because this file imports nothing. Core reads the ranges
// again for each request and skips one it cannot read, so a build has to refuse it.
const MAX_IP_LENGTH = 64; // also the longest range
const IPV4_OCTET_RE = /^(?:0|[1-9][0-9]{0,2})$/;
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/i;
const PREFIX_LENGTH_RE = /^[1-9][0-9]{0,2}$/; // no leading zero, and never 0

/** The four octets of an IPv4 address, or null. */
function parseIpv4(text) {
  const octets = text.split(".");
  return octets.length === 4 && octets.every((octet) => IPV4_OCTET_RE.test(octet) && Number(octet) <= 255) ? octets.map(Number) : null;
}

/** The eight groups of an IPv6 address, or null. */
function parseIpv6(text) {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = halves.map((half) => (half === "" ? [] : half.split(":")));
  // Dotted-quad notation is allowed only for the last 32 bits.
  const tail = groups[groups.length - 1];
  if (tail.length > 0 && tail[tail.length - 1].includes(".")) {
    const ipv4 = parseIpv4(tail.pop());
    if (ipv4 === null) return null;
    tail.push((ipv4[0] * 256 + ipv4[1]).toString(16), (ipv4[2] * 256 + ipv4[3]).toString(16));
  }
  const absent = 8 - groups.flat().length;
  if (halves.length === 2 ? absent < 1 : absent !== 0) return null;
  const all = halves.length === 2 ? [...groups[0], ...Array(absent).fill("0"), ...groups[1]] : groups[0];
  return all.every((group) => IPV6_GROUP_RE.test(group)) ? all.map((group) => parseInt(group, 16)) : null;
}

/** An address as `{ bits, parts }`, or null. */
function parseIp(text) {
  const bits = text.includes(":") ? 128 : 32;
  const parts = bits === 128 ? parseIpv6(text) : parseIpv4(text);
  return parts && { bits, parts };
}

/** Whether this is a range core can match: it never matches one of length 0, however that is written. */
function isAgentCidr(value) {
  if (typeof value !== "string" || value.length > MAX_IP_LENGTH) return false;
  const slash = value.indexOf("/");
  if (slash === -1) return false;
  const network = parseIp(value.slice(0, slash));
  const digits = value.slice(slash + 1);
  if (network === null || !PREFIX_LENGTH_RE.test(digits) || Number(digits) > network.bits) return false;
  // ::ffff:0:0/96 is every IPv4 address, so it is 0.0.0.0/0 in another notation.
  const isAllOfIpv4 = network.bits === 128 && Number(digits) === 96 && network.parts.slice(0, 6).join() === "0,0,0,0,0,65535";
  return !isAllOfIpv4;
}

/**
 * The client's address as Vercel states it, or null. Never throws. Only the header Vercel sets itself is read:
 * a client can write anything into the common forwarding header. A list of addresses says nothing certain
 * about which one is the client, so it is null too.
 * @param {Request} request
 * @returns {string | null} exactly as in the header
 */
export function readSingleVercelClientIp(request) {
  try {
    const value = request?.headers?.get?.("x-vercel-forwarded-for");
    return typeof value === "string" && value.length <= MAX_IP_LENGTH && parseIp(value) !== null ? value : null;
  } catch {
    return null;
  }
}

/** A plain object's own keys, or null for anything else, and for an object with symbol or hidden keys. */
function plainKeys(value) {
  if (value === null || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
  const keys = Object.keys(value);
  return Reflect.ownKeys(value).length === keys.length ? keys : null;
}

const UTC_TIME_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

/** The time as milliseconds, or null unless it is a real one, written in full in UTC. */
function parseUtcTime(value) {
  const match = typeof value === "string" ? UTC_TIME_RE.exec(value) : null;
  const ms = match ? Date.parse(value) : NaN;
  // Date.parse() turns February 30 into a day in March. Written out again, that is not the same date.
  return Number.isFinite(ms) && new Date(ms).toISOString() === `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z` ? ms : null;
}

/**
 * The checked `agentIpRanges` option, or null when it is off: the IP ranges that agents' operators publish.
 * An address in one confirms an agent that the request already names, and never names one itself.
 *
 * The ranges are part of the build, so they need an end: at `expiresAt` the function stops using them. A time
 * in the past is not an error here, or an old commit could no longer be built.
 * @param {unknown} value `{ expiresAt, families }`, with `expiresAt` such as "2027-01-31T00:00:00Z" and `families`
 *   an array of CIDR strings by family name
 * @param {ReadonlySet<string> | readonly string[]} validFamilies core's AGENT_FAMILIES
 * @returns {Readonly<{ expiresAt: string, expiresAtMs: number, families: Readonly<Record<string, readonly string[]>>,
 *   familyCount: number, prefixCount: number }> | null} without repeated ranges
 * @throws {TypeError}
 */
export function normalizeAgentIpRanges(value, validFamilies) {
  if (value === undefined || value === null || value === false) return null;
  const known = new Set(validFamilies);
  if (plainKeys(value)?.toSorted().join() !== "expiresAt,families") {
    throw new TypeError("marque: agentIpRanges must be a plain object with exactly expiresAt and families");
  }
  const { expiresAt, families: given } = value;
  const expiresAtMs = parseUtcTime(expiresAt);
  if (expiresAtMs === null) throw new TypeError('marque: agentIpRanges.expiresAt must be a real UTC time, such as "2027-01-31T00:00:00Z"');
  const names = plainKeys(given);
  if (names === null || names.length === 0) throw new TypeError("marque: agentIpRanges.families must be a plain object with at least one agent family");

  const families = {};
  let givenCount = 0;
  let prefixCount = 0;
  for (const name of names) {
    if (!known.has(name)) throw new TypeError(`marque: agentIpRanges.families has ${JSON.stringify(name)}, which is not an agent family Marque knows`);
    const list = given[name];
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_AGENT_IP_PREFIXES_PER_FAMILY) {
      throw new TypeError(`marque: agentIpRanges.families[${JSON.stringify(name)}] must be an array of 1 to ${MAX_AGENT_IP_PREFIXES_PER_FAMILY} CIDR ranges`);
    }
    givenCount += list.length;
    if (givenCount > MAX_AGENT_IP_TOTAL_PREFIXES) throw new TypeError(`marque: agentIpRanges must have at most ${MAX_AGENT_IP_TOTAL_PREFIXES} CIDR ranges in all`);
    const ranges = Array.from(list);
    const bad = ranges.findIndex((range) => !isAgentCidr(range));
    if (bad !== -1) {
      throw new TypeError(`marque: agentIpRanges.families[${JSON.stringify(name)}][${bad}] must be an IPv4 or IPv6 CIDR range that is not the whole internet, such as "203.0.113.0/24"`);
    }
    families[name] = Object.freeze([...new Set(ranges)]);
    prefixCount += families[name].length;
  }
  return Object.freeze({ expiresAt, expiresAtMs, families: Object.freeze(families), familyCount: names.length, prefixCount });
}

// ---------------------------------------------------------------- measured fields

/** A Vercel region code: an airport code and a number. */
export const REGION_CODE_RE = /^[a-z]{3}\d{1,2}$/;

/** The longest serving time an event may state: ten minutes, in microseconds. */
export const MAX_PROCESSING_US = 600_000_000;

/**
 * @param {unknown} value
 * @returns {string | null} `value` when it is a plain region code, else null
 */
export function normalizeRegion(value) {
  return typeof value === "string" && REGION_CODE_RE.test(value) ? value : null;
}

/**
 * The time between two clock readings, in whole microseconds from 1 to MAX_PROCESSING_US. Any time that
 * passed is at least 1.
 * @param {unknown} startedMs
 * @param {unknown} endedMs
 * @returns {number | null} null, never 0, for a reading that is not a finite number or a clock that did not advance
 */
export function computeProcessingUs(startedMs, endedMs) {
  if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs) || endedMs <= startedMs) return null;
  return Math.min(MAX_PROCESSING_US, Math.max(1, Math.round((endedMs - startedMs) * 1000)));
}

// ---------------------------------------------------------------- Accept-Encoding

const MAX_ACCEPT_ENCODING_LENGTH = 2048;
const CONTROL_CHARS_EXCEPT_TAB = /[\x00-\x08\x0a-\x1f\x7f]/;
/** One RFC 9110 §12.5.3 list member: a coding with an optional weight. */
const CODING_RE = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:[ \t]*;[ \t]*[qQ]=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/;

const isOws = (char) => char === " " || char === "\t";

/** `text` without the spaces and tabs around it. trim() would also drop other characters, such as U+00A0. */
function trimOws(text) {
  let start = 0;
  let end = text.length;
  while (start < end && isOws(text[start])) start++;
  while (end > start && isOws(text[end - 1])) end--;
  return text.slice(start, end);
}

/**
 * The coding a request prefers out of Brotli and gzip, or null. Only a coding the header names counts,
 * never one a bare `*` would allow. A malformed header, or one that weighs a coding twice, gives null.
 * @param {unknown} acceptEncoding
 * @returns {"br" | "gzip" | null}
 */
export function selectCompression(acceptEncoding) {
  if (typeof acceptEncoding !== "string" || acceptEncoding.length > MAX_ACCEPT_ENCODING_LENGTH) return null;
  if (CONTROL_CHARS_EXCEPT_TAB.test(acceptEncoding)) return null;
  const weights = new Map();
  for (const item of acceptEncoding.split(",")) {
    const member = trimOws(item);
    if (member === "") continue; // an empty list element is allowed
    const match = CODING_RE.exec(member);
    if (!match) return null;
    const name = match[1].toLowerCase();
    const coding = name === "x-gzip" ? "gzip" : name;
    const weight = Number(match[2] ?? 1);
    if ((weights.get(coding) ?? weight) !== weight) return null;
    weights.set(coding, weight);
  }
  const br = weights.get("br") ?? 0;
  const gzip = weights.get("gzip") ?? 0;
  if (br === 0 && gzip === 0) return null;
  return br >= gzip ? "br" : "gzip";
}

// ---------------------------------------------------------------- response headers

const listMembers = (value) => (value || "").split(",").map((member) => member.trim()).filter(Boolean);

/**
 * A Vary value with every one of `requiredTokens` in it. `*` already covers them all.
 * @param {string | null | undefined} existingValue
 * @param {string[]} requiredTokens
 * @returns {string}
 */
export function mergeVaryHeader(existingValue, requiredTokens) {
  const tokens = listMembers(existingValue);
  if (tokens.includes("*")) return tokens.join(", ");
  for (const token of requiredTokens) {
    if (!tokens.some((present) => present.toLowerCase() === token.toLowerCase())) tokens.push(token);
  }
  return tokens.join(", ");
}

/** The host names RFC 2606 sets aside so that they never resolve. */
const INVALID_HOST_RE = /(?:^|\.)invalid\.?$/;
const isWebUrl = ({ protocol, hostname }) => (protocol === "http:" || protocol === "https:") && !INVALID_HOST_RE.test(hostname);

/**
 * The site's public origin, checked. Null or undefined means it was not given.
 * @param {unknown} value such as "https://example.com", with or without a final slash
 * @returns {string | null} without the final slash
 * @throws {TypeError} on anything but an exact http or https origin
 */
export function assertSiteOrigin(value) {
  if (value === undefined || value === null) return null;
  let url = null;
  try {
    if (typeof value === "string") url = new URL(value);
  } catch {
    // Not a URL: refused below.
  }
  // The exact match leaves no room for credentials, a path, a query, a fragment, spaces or control
  // characters. The value is not repeated in the message, because it may hold a password.
  if (!url || !isWebUrl(url) || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new TypeError("marque: siteOrigin must be the site's exact http or https origin, such as https://example.com, with no path, query or credentials");
  }
  return url.origin;
}

/** A Link header in parts: a target in <>, a quoted string, a separator, or the text between them. */
const LINK_PART_RE = /<[^>]*>|"(?:[^"\\]|\\.)*"|[^<",;]+|[<",;]/gs;

/**
 * Whether a Link header already names a canonical URL. As in RFC 8288, only the first `rel` of an entry counts. Also true for a
 * header with a "<" or quote that is never closed: nothing can be read, or safely added, after that.
 * @param {unknown} linkValue
 * @returns {boolean}
 */
export function hasCanonicalLinkHeader(linkValue) {
  if (typeof linkValue !== "string") return false;
  let text = ""; // the target or parameter being read
  let hasTarget = false;
  let rel = null; // the current entry's first rel
  for (const [part] of `${linkValue},`.matchAll(LINK_PART_RE)) {
    if (part === "<" || part === '"') return true; // unclosed
    if (part !== "," && part !== ";") {
      text += part;
      continue;
    }
    if (!hasTarget) hasTarget = /^\s*<[^>]*>\s*$/.test(text);
    else rel ??= /^\s*rel\s*=(.*)$/is.exec(text)?.[1] ?? null;
    text = "";
    if (part === ";") continue;
    const relations = (rel ?? "").trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/gs, "$1");
    if (relations.toLowerCase().split(/\s+/).includes("canonical")) return true;
    hasTarget = false;
    rel = null;
  }
  return false;
}

/**
 * @param {unknown} canonicalUrl an absolute http or https URL
 * @returns {string | null} the Link header entry for it, or null when it cannot be one
 */
export function formatCanonicalLink(canonicalUrl) {
  if (typeof canonicalUrl !== "string") return null;
  let url;
  try {
    url = new URL(canonicalUrl);
  } catch {
    return null;
  }
  if (!isWebUrl(url) || url.username !== "" || url.password !== "" || /[\s\x00-\x1f\x7f<>"]/.test(url.href)) return null;
  return `<${url.href}>; rel="canonical"`;
}

/** Robots rules that take a value after a colon. Any other name before a colon is a crawler's. */
const VALUED_ROBOTS_RULE_RE = /^(?:max-snippet|max-image-preview|max-video-preview|unavailable_after)\s*:/i;
const isCrawlerRule = (rule) => /^[\w.-]+\s*:/.test(rule) && !VALUED_ROBOTS_RULE_RE.test(rule);
const robotsRuleKey = (rule) => rule.toLowerCase().replace(/\s*:\s*/, ":");

/**
 * An X-Robots-Tag that also says what the page's own robots `<meta>` says, for a format that cannot
 * carry the tag itself. It never adds a rule that neither of them has. Among the rules for all crawlers a
 * restriction wins over a permission, whichever of the two states it. Rules for one crawler are neither
 * changed nor applied to the others. The same as mergeRobotsTag() in core/optimize.mjs.
 * @param {string | null | undefined} existingHeader the site's own X-Robots-Tag
 * @param {string[] | null | undefined} metaDirectives rules from a restrictive `<meta name="robots">`
 * @returns {string | null} null for no header at all
 */
export function mergeRobotsTag(existingHeader, metaDirectives) {
  const pageRules = (metaDirectives ?? []).map((rule) => rule.trim()).filter(Boolean);
  if (pageRules.length === 0) return existingHeader || null;
  const rules = listMembers(existingHeader);
  // Rules after "googlebot:" are for that crawler alone, so the page's own go in front of the first name.
  const crawlerAt = rules.findIndex(isCrawlerRule);
  const forCrawlers = crawlerAt === -1 ? [] : rules.splice(crawlerAt);
  const general = new Map(); // by key, each rule as it was first stated
  for (const rule of [...rules, ...pageRules]) {
    const key = robotsRuleKey(rule);
    if (!general.has(key)) general.set(key, rule);
  }
  const contradicted = []; // "all" means "index, follow", so either restriction contradicts it
  if (general.has("none") || general.has("noindex")) contradicted.push("index", "all");
  if (general.has("none") || general.has("nofollow")) contradicted.push("follow", "all");
  for (const key of contradicted) general.delete(key);
  return [...general.values(), ...forCrawlers].join(", ");
}

/** The headers a page's Markdown version may need more in than the site's own value. */
const MERGED_MARKDOWN_HEADERS = Object.freeze({ "x-robots-tag": "X-Robots-Tag", link: "Link" });

/**
 * Throws when a site's own X-Robots-Tag or Link could cost a page's Markdown version its robots rules or
 * its canonical URL. Vercel may put a route's value over the function's own, so a site that sets one of
 * them on an enrolled path must already set all that the Markdown needs. A header it does not set is safe.
 * @param {string} enrolledPath
 * @param {Record<string, string>} siteHeaders the site's own headers for the path, lowercase names
 * @param {Record<string, string>} markdownHeaders the headers its Markdown version needs, lowercase names
 * @throws {Error}
 */
export function assertMarkdownHeadersKept(enrolledPath, siteHeaders, markdownHeaders) {
  for (const [name, label] of Object.entries(MERGED_MARKDOWN_HEADERS)) {
    const own = siteHeaders[name];
    const needed = markdownHeaders[name];
    if (own === undefined || own === needed) continue;
    throw new Error(`marque: ${enrolledPath}: the site's own ${label} header, ${JSON.stringify(own)}, may replace the one its Markdown version needs, ${JSON.stringify(needed)}, and lose what the page's <head> says. Set exactly that value for this path, or build without Markdown`);
  }
}
