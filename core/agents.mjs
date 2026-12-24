import { READER_FAMILIES } from "./reader.mjs";
import { prefersMarkdown } from "./negotiation.mjs";

/**
 * @typedef {"reader" | "fetcher" | "browser" | "search" | "training" | "unknown"} AgentKind
 * @typedef {"verified" | "claimed" | "unknown"} AgentVerification
 * @typedef {string} AgentFamily one of AGENT_FAMILIES
 *
 * @typedef {object} AgentClassification
 * @property {AgentFamily | null} family
 * @property {AgentKind} kind
 * @property {AgentVerification} verification
 * @property {boolean} prefersMarkdown
 *
 * @typedef {{ verified: boolean, family?: AgentFamily, signatureAgent?: string }} SignatureIdentity
 * @typedef {string[] | { prefixes: { ipv4Prefix?: string, ipv6Prefix?: string }[] }} IpRanges
 *
 * @typedef {object} AgentOptions trusted evidence from the caller, never copied from request headers. A value
 *   of any other shape is unsupported and ignored, as if the key were missing.
 * @property {{ verified: boolean, family: AgentFamily }} [host] identity established, or disproved, by the hosting platform
 * @property {string} [clientIp] socket or platform address of the client
 * @property {Record<AgentFamily, IpRanges> | Map<AgentFamily, IpRanges>} [ipRanges] published ranges by family
 * @property {SignatureIdentity} [verifiedSignature] result of a signature check that already ran
 * @property {(request: Request) => SignatureIdentity | null | undefined} [verifySignature] synchronous signature check
 */

/** What an agent does with a page. "unknown" goes with a null family. */
export const AGENT_KINDS = Object.freeze(["reader", "fetcher", "browser", "search", "training", "unknown"]);

/** How far an identity can be relied on. "claimed" is a hint anyone can send. */
export const AGENT_VERIFICATIONS = Object.freeze(["verified", "claimed", "unknown"]);

const FAMILIES_BY_KIND = [
  ["reader", READER_FAMILIES],
  ["fetcher", [
    "Google-GeminiNotebook", "MistralAI-User", "ExaUser", "Shap-User", "FirecrawlAgent", "DuckAssistBot",
    "Meta-ExternalFetcher",
  ]],
  ["browser", ["Claude-Agent", "Google-Agent", "ChatGPT-Agent"]],
  ["search", [
    "OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Googlebot", "Bingbot", "DuckDuckBot", "Applebot",
    "ExaSearchBot", "ShapBot",
  ]],
  ["training", ["GPTBot", "ClaudeBot", "CCBot", "Bytespider", "Meta-ExternalAgent"]],
];
const KIND_BY_FAMILY = new Map(FAMILIES_BY_KIND.flatMap(([kind, families]) => families.map(name => [name, kind])));

/** Canonical product names of every known agent, grouped by kind. */
export const AGENT_FAMILIES = Object.freeze([...KIND_BY_FAMILY.keys()]);

// Every User-Agent product token with its canonical family: the families
// themselves, then retired product names.
const PRODUCT_TOKENS = [
  ...AGENT_FAMILIES.map(name => [name, name]),
  ["Google-NotebookLM", "Google-GeminiNotebook"],
];
const FAMILY_BY_TOKEN = new Map(PRODUCT_TOKENS.map(([token, family]) => [token.toLowerCase(), family]));

// The same product-token boundaries as reader.mjs, exported as source + flags
// for platforms that cannot import this module. ES5 syntax only. Without the
// "u" flag, "i" folds ASCII only, so U+017F (long s) never matches "s".
const AGENT_PREFIX = "(?:^|[\\s(;])";
const AGENT_SUFFIX = "(?=\\/|[\\s;)]|$)";
const AGENT_ALTERNATION = PRODUCT_TOKENS.map(([token]) => token).join("|");
export const AGENT_PATTERN_SOURCE = `${AGENT_PREFIX}(?:${AGENT_ALTERNATION})${AGENT_SUFFIX}`;
export const AGENT_PATTERN_FLAGS = "i";

// The same pattern with the product token captured. Global for matchAll(),
// which works on a copy, so no lastIndex state is kept between calls.
const AGENT_TOKEN = new RegExp(`${AGENT_PREFIX}(${AGENT_ALTERNATION})${AGENT_SUFFIX}`, `g${AGENT_PATTERN_FLAGS}`);

// Web Bot Auth authorities that are documented for exactly one family. Exa's
// https://crawler.exa.ai is absent on purpose: ExaUser and ExaSearchBot share
// it, so it identifies neither.
const FAMILY_BY_AUTHORITY = new Map([
  ["https://chatgpt.com", "ChatGPT-Agent"],
  ["https://agent.bot.goog", "Google-Agent"],
  ["https://api.firecrawl.dev", "FirecrawlAgent"],
  ["https://shap-user.parallel.ai", "Shap-User"],
  ["https://shapbot.parallel.ai", "ShapBot"],
]);

// Longest header values that are parsed. Field text is one octet per character
// (see NOT_FIELD_TEXT), so characters and bytes are the same.
const MAX_USER_AGENT_BYTES = 4096;
const MAX_SIGNATURE_AGENT_BYTES = 1024;
const MAX_IP_LENGTH = 64; // also the longest CIDR string
const MAX_PREFIXES = 4096; // entries in the ranges of one family

// Anything outside RFC 9110 §5.5 field text, as in negotiation.mjs.
const NOT_FIELD_TEXT = /[^\t\x20-\x7e\x80-\xff]/;

/**
 * @param {unknown} value
 * @returns {boolean} true for a member of AGENT_FAMILIES, spelled exactly
 */
export function isValidAgentFamily(value) {
  return typeof value === "string" && KIND_BY_FAMILY.has(value);
}

/**
 * @param {unknown} value
 * @returns {boolean} true for a member of AGENT_KINDS
 */
export function isValidAgentKind(value) {
  return AGENT_KINDS.includes(value);
}

/**
 * @param {unknown} value
 * @returns {boolean} true for a member of AGENT_VERIFICATIONS
 */
export function isValidAgentVerification(value) {
  return AGENT_VERIFICATIONS.includes(value);
}

/**
 * The kind of a canonical family, or null for anything else.
 * @param {unknown} family
 * @returns {AgentKind | null}
 */
export function agentKindForFamily(family) {
  return KIND_BY_FAMILY.get(family) ?? null;
}

const CLASSIFICATION_KEYS = ["family", "kind", "verification", "prefersMarkdown"];

/**
 * True for a plain object with exactly the four classification keys, closed
 * enum values and a consistent identity: a null family goes with "unknown"
 * kind and verification, and a known family with its own kind and an actual
 * verification. Never throws.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidAgentClassification(value) {
  try {
    if (value === null || typeof value !== "object") return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if (Reflect.ownKeys(value).length !== CLASSIFICATION_KEYS.length) return false;
    const fields = {};
    for (const key of CLASSIFICATION_KEYS) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      // A getter could answer differently on the next read.
      if (!property || !property.enumerable || !Object.hasOwn(property, "value")) return false;
      fields[key] = property.value;
    }
    if (typeof fields.prefersMarkdown !== "boolean") return false;
    if (fields.family === null) return fields.kind === "unknown" && fields.verification === "unknown";
    return isValidAgentFamily(fields.family) && fields.kind === agentKindForFamily(fields.family) &&
      isValidAgentVerification(fields.verification) && fields.verification !== "unknown";
  } catch {
    return false;
  }
}

/**
 * Every distinct canonical family named in a User-Agent value. A missing or
 * empty value names none; one that is oversized or not field text is malformed.
 * @param {unknown} userAgent
 * @returns {{ families: string[], malformed: boolean }}
 */
function parseUserAgent(userAgent) {
  if (userAgent == null || userAgent === "") return { families: [], malformed: false };
  if (typeof userAgent !== "string" || userAgent.length > MAX_USER_AGENT_BYTES || NOT_FIELD_TEXT.test(userAgent)) {
    return { families: [], malformed: true };
  }
  const families = new Set();
  for (const match of userAgent.matchAll(AGENT_TOKEN)) families.add(FAMILY_BY_TOKEN.get(match[1].toLowerCase()));
  return { families: [...families], malformed: false };
}

// RFC 8941 §3 building blocks, all sticky so they match only at the cursor.
const SF_STRING = /"((?:[\x20\x21\x23-\x5b\x5d-\x7e]|\\["\\])*)"/y;
const SF_KEY = /[a-z*][a-z0-9_\-.*]*/y;
// Parameter values are checked but not used: string, token, number, byte
// sequence or boolean.
const SF_BARE_ITEM = new RegExp([
  SF_STRING.source,
  "[A-Za-z*][!#$%&'*+\\-.^_`|~0-9A-Za-z:/]*",
  "-?(?:[0-9]{1,12}\\.[0-9]{1,3}|[0-9]{1,15})(?![0-9.])",
  ":[A-Za-z0-9+/=]*:",
  "\\?[01]",
].join("|"), "y");

// An https origin: no userinfo, path, query, fragment or non-default port.
const HTTPS_ORIGIN = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::443)?\/?$/i;

/** The origin in lowercase without a default port or trailing slash, or null. */
function normalizeAuthority(value) {
  if (typeof value !== "string" || value.length > MAX_SIGNATURE_AGENT_BYTES) return null;
  const match = HTTPS_ORIGIN.exec(value);
  return match ? `https://${match[1].toLowerCase()}` : null;
}

const INVALID_SIGNATURE_AGENT = Object.freeze({ valid: false, authorities: Object.freeze([]) });

/**
 * Strict parser for the two RFC 8941 forms of Signature-Agent used by Web Bot
 * Auth. Never throws.
 *
 *   item       = sf-string parameters               "https://agent.example"
 *   dictionary = member *( OWS "," OWS member )     sig1="https://agent.example"
 *   member     = key "=" sf-string parameters
 *
 * Each string must be an https origin. Any deviation makes the whole value
 * invalid. Authorities are normalized and distinct, so more than one means that
 * the members disagree. They are sender-controlled text: do not log them.
 * @param {unknown} headerValue
 * @returns {{ valid: boolean, authorities: readonly string[] }}
 */
export function parseSignatureAgent(headerValue) {
  if (typeof headerValue !== "string" || headerValue.length > MAX_SIGNATURE_AGENT_BYTES) return INVALID_SIGNATURE_AGENT;
  if (NOT_FIELD_TEXT.test(headerValue)) return INVALID_SIGNATURE_AGENT;
  const s = headerValue.replace(/^ +| +$/g, "");
  const n = s.length;
  const authorities = new Set();
  let i = 0;
  // Consumes the pattern at i, or returns null.
  const take = pattern => {
    pattern.lastIndex = i;
    const match = pattern.exec(s);
    if (match) i = pattern.lastIndex;
    return match;
  };
  const skipOws = () => { while (i < n && (s[i] === " " || s[i] === "\t")) i++; };
  // sf-string parameters
  const stringItem = () => {
    const string = take(SF_STRING);
    const authority = string && normalizeAuthority(string[1].replace(/\\(["\\])/g, "$1"));
    if (!authority) return false;
    authorities.add(authority);
    while (s[i] === ";") {
      i++;
      while (s[i] === " ") i++;
      if (!take(SF_KEY)) return false;
      if (s[i] === "=") {
        i++;
        if (!take(SF_BARE_ITEM)) return false;
      }
    }
    return true;
  };

  if (s[0] === '"') {
    if (!stringItem() || i < n) return INVALID_SIGNATURE_AGENT;
  } else {
    for (;;) {
      if (!take(SF_KEY) || s[i++] !== "=" || !stringItem()) return INVALID_SIGNATURE_AGENT;
      skipOws();
      if (i >= n) break;
      if (s[i++] !== ",") return INVALID_SIGNATURE_AGENT;
      skipOws(); // a trailing comma then fails on the missing key
    }
  }
  return Object.freeze({ valid: true, authorities: Object.freeze([...authorities]) });
}

const IPV4_OCTET = /^(?:0|[1-9][0-9]{0,2})$/;
const IPV6_GROUP = /^[0-9a-f]{1,4}$/i;
const PREFIX_LENGTH = /^[1-9][0-9]{0,2}$/; // no leading zero, and never 0
const IPV4_MAPPED = 0xffffn; // the top 96 bits of ::ffff:0:0/96

function parseIpv4(text) {
  const octets = text.split(".");
  if (octets.length !== 4 || !octets.every(o => IPV4_OCTET.test(o) && Number(o) <= 255)) return null;
  return octets.reduce((value, o) => (value << 8n) | BigInt(o), 0n);
}

function parseIpv6(text) {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = halves.map(half => (half === "" ? [] : half.split(":")));
  // Dotted-quad notation is allowed only for the last 32 bits.
  const tail = groups[groups.length - 1];
  if (tail.length > 0 && tail[tail.length - 1].includes(".")) {
    const ipv4 = parseIpv4(tail.pop());
    if (ipv4 === null) return null;
    tail.push((ipv4 >> 16n).toString(16), (ipv4 & 0xffffn).toString(16));
  }
  const missing = 8 - groups.flat().length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = halves.length === 2 ? [...groups[0], ...Array(missing).fill("0"), ...groups[1]] : groups[0];
  if (!all.every(g => IPV6_GROUP.test(g))) return null;
  return all.reduce((value, g) => (value << 16n) | BigInt(`0x${g}`), 0n);
}

/** Bit width and value of an address as written, or null. */
function parseIp(text) {
  if (typeof text !== "string" || text.length > MAX_IP_LENGTH) return null;
  const bits = text.includes(":") ? 128 : 32;
  const value = bits === 128 ? parseIpv6(text) : parseIpv4(text);
  return value === null ? null : { bits, value };
}

/**
 * An address as compared: dual-stack sockets report IPv4 clients as
 * ::ffff:a.b.c.d, which is the IPv4 address a.b.c.d.
 */
function parseClientIp(text) {
  const ip = parseIp(text);
  if (ip && ip.bits === 128 && ip.value >> 32n === IPV4_MAPPED) return { bits: 32, value: ip.value & 0xffffffffn };
  return ip;
}

/** True when a parsed client address is inside a CIDR string. */
function inCidr(ip, cidr) {
  if (typeof cidr !== "string" || cidr.length > MAX_IP_LENGTH) return false;
  const slash = cidr.indexOf("/");
  if (slash === -1) return false;
  const network = parseIp(cidr.slice(0, slash));
  const digits = cidr.slice(slash + 1);
  if (network === null || !PREFIX_LENGTH.test(digits)) return false;
  let { bits, value } = network;
  let prefix = Number(digits);
  if (prefix > bits) return false;
  // Read a range of IPv4-mapped addresses as the IPv4 range it stands for, so
  // that ::ffff:0:0/96 is refused like 0.0.0.0/0.
  if (bits === 128 && prefix >= 96 && value >> 32n === IPV4_MAPPED) {
    bits = 32;
    value &= 0xffffffffn;
    prefix -= 96;
    if (prefix === 0) return false;
  }
  const hostBits = BigInt(bits - prefix);
  return ip.bits === bits && ip.value >> hostBits === value >> hostBits;
}

/**
 * True when an IPv4 or IPv6 address is inside a CIDR range. Works offline and
 * never throws; anything malformed is false.
 *
 * Prefix length 0 never matches, because a range that covers the whole
 * internet identifies nobody. IPv4-mapped IPv6 addresses and ranges are
 * compared as IPv4, so a broad IPv6 range never covers IPv4 clients.
 * @param {unknown} ip
 * @param {unknown} cidr e.g. "203.0.113.0/24" or "2001:db8::/32"
 * @returns {boolean}
 */
export function matchIpCidr(ip, cidr) {
  const client = parseClientIp(ip);
  return client !== null && inCidr(client, cidr);
}

// Own properties only, so a polluted prototype cannot supply evidence.
const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * True when an address is inside any of the ranges: CIDR strings, or the JSON
 * shape that providers publish. Never throws. Malformed entries are skipped,
 * and a list with more than 4096 entries is refused as a whole.
 * @param {unknown} ip
 * @param {IpRanges} ranges
 * @returns {boolean}
 */
export function matchIpRanges(ip, ranges) {
  try {
    const client = parseClientIp(ip);
    if (client === null) return false;
    const published = isObject(ranges);
    const list = published ? own(ranges, "prefixes") : ranges;
    if (!Array.isArray(list)) return false;
    const length = list.length;
    if (length > MAX_PREFIXES) return false;
    for (let i = 0; i < length; i++) {
      const entry = list[i];
      if (!published) {
        if (inCidr(client, entry)) return true;
      } else if (isObject(entry)) {
        // Each field holds its own address family; a swapped one is malformed.
        const cidr = own(entry, client.bits === 32 ? "ipv4Prefix" : "ipv6Prefix");
        if (inCidr(client, cidr)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** The result of read(), or undefined when a hostile getter or Proxy throws. */
function attempt(read) {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * Host metadata as { verified, family }, or undefined unless it has a boolean
 * "verified" and names a known family. { verified: false, family } disproves
 * that one family and says nothing about any other.
 */
function readHost(options) {
  const host = own(options, "host");
  if (!isObject(host)) return undefined;
  const verified = own(host, "verified");
  const family = own(host, "family");
  return typeof verified === "boolean" && isValidAgentFamily(family) ? { verified, family } : undefined;
}

/**
 * One signature result as { verified, families }, or undefined when it is
 * unsupported: a promise, no boolean "verified", or a positive result without a
 * known family or with an unlisted authority. Two families mean that the result
 * contradicts itself. A negative result names no family, and inspectAgent()
 * decides whether there was a signature for it to reject.
 */
function readSignature(result) {
  if (!isObject(result)) return undefined;
  if (typeof result.then === "function") {
    // Asynchronous results are ignored. Absorb a rejection, so that it does
    // not surface as an unhandled one; this throws for other thenables.
    Promise.prototype.then.call(result, () => {}, () => {});
    return undefined;
  }
  const verified = own(result, "verified");
  if (verified === false) return { verified, families: [] };
  if (verified !== true) return undefined;
  const family = own(result, "family") ?? null;
  const signatureAgent = own(result, "signatureAgent") ?? null;
  const families = new Set();
  if (family !== null) families.add(isValidAgentFamily(family) ? family : null);
  if (signatureAgent !== null) families.add(FAMILY_BY_AUTHORITY.get(normalizeAuthority(signatureAgent)) ?? null);
  // null stands for a value that was supplied but not recognized.
  return families.size === 0 || families.has(null) ? undefined : { verified, families: [...families] };
}

function callVerifier(options, request) {
  const verify = own(options, "verifySignature");
  return typeof verify === "function" ? Reflect.apply(verify, options, [request]) : undefined;
}

function inPublishedRanges(options, family) {
  const clientIp = own(options, "clientIp");
  const ranges = own(options, "ipRanges");
  if (typeof clientIp !== "string" || !isObject(ranges)) return false;
  return matchIpRanges(clientIp, ranges instanceof Map ? ranges.get(family) : own(ranges, family));
}

const classification = (family, verification, markdown) => Object.freeze({
  family,
  kind: family === null ? "unknown" : agentKindForFamily(family),
  verification: family === null ? "unknown" : verification,
  prefersMarkdown: markdown,
});

// Not a request, or its headers cannot be read.
const UNREADABLE = Object.freeze({
  classification: classification(null, "unknown", false),
  ambiguous: true,
  matchedKinds: Object.freeze([]),
  hasSignatureHeaders: false,
  hasSignedBrowserHint: false,
  hasKnownFetcherSignature: false,
  malformedUserAgent: false,
  malformedSignatureAgent: false,
  conflictingSignals: false,
  hasInteractiveConflict: false,
  hasCrawlerConflict: false,
  verificationFailed: false,
});

/**
 * classifyAgent() with the facts behind it. Every value is a boolean or comes
 * from a closed enum, so the result never carries request data. Never throws.
 *
 * - ambiguous: the identity signals are unreadable, contradict each other or
 *   were disproved. The classification is then always unknown.
 * - matchedKinds: kinds of all families named by any source, in AGENT_KINDS
 *   order. They stay listed when the classification is unknown.
 * - hasSignatureHeaders: Signature, Signature-Input or Signature-Agent is
 *   present. This says nothing about their validity.
 * - hasSignedBrowserHint, hasKnownFetcherSignature: Signature-Agent names a
 *   documented authority of a "browser" or "fetcher" family. These are claims,
 *   not verified signatures.
 * - conflictingSignals: two sources name different families, or
 *   Signature-Agent names different authorities.
 * - hasInteractiveConflict, hasCrawlerConflict: a conflict that involves a
 *   "browser" family, or a "search" or "training" family.
 * - verificationFailed: trusted evidence disproved the identity, so ambiguous is
 *   also true. Either the host rejected a family that is named, or a signature
 *   check failed. A failed check counts only when the request has signature
 *   headers or another signature result is positive: an unsigned request has no
 *   signature to disprove, so there it changes nothing.
 * @param {Request} request
 * @param {AgentOptions} [options]
 */
export function inspectAgent(request, options = {}) {
  let userAgent, signatureAgent, hasSignatureHeaders, markdown;
  try {
    const headers = request.headers;
    userAgent = parseUserAgent(headers.get("user-agent"));
    const value = headers.get("signature-agent") ?? null;
    signatureAgent = value === null ? null : parseSignatureAgent(value);
    hasSignatureHeaders = value !== null ||
      (headers.get("signature") ?? null) !== null || (headers.get("signature-input") ?? null) !== null;
    markdown = prefersMarkdown(headers.get("accept"));
  } catch {
    return UNREADABLE;
  }

  // What the request says about itself. Anyone can send these headers.
  const authorities = signatureAgent?.authorities ?? [];
  const signedFamilies = authorities.map(a => FAMILY_BY_AUTHORITY.get(a)).filter(f => f !== undefined);

  // What the caller vouches for. Each source is read on its own, so a broken
  // one counts as missing and does not hide the others.
  const host = attempt(() => readHost(options));
  const signatures = [
    attempt(() => readSignature(own(options, "verifiedSignature"))),
    attempt(() => readSignature(callVerifier(options, request))),
  ].filter(result => result !== undefined);
  const trusted = new Set(signatures.flatMap(result => result.families));
  if (host?.verified) trusted.add(host.family);

  const named = new Set([...userAgent.families, ...signedFamilies, ...trusted]);
  const conflictingSignals = named.size > 1 || authorities.length > 1;
  const kinds = new Set([...named].map(agentKindForFamily));
  const signedKinds = signedFamilies.map(agentKindForFamily);
  const malformedSignatureAgent = signatureAgent !== null && !signatureAgent.valid;
  const hostRejected = host?.verified === false && named.has(host.family);
  // Without signature headers there is no signature to disprove, so a negative
  // result is no evidence, unless it contradicts a positive signature result.
  const signatureVerified = signatures.some(result => result.verified);
  const signatureRejected = (hasSignatureHeaders || signatureVerified) && signatures.some(result => !result.verified);
  const verificationFailed = hostRejected || signatureRejected;
  const ambiguous = userAgent.malformed || malformedSignatureAgent || conflictingSignals || verificationFailed;

  const family = ambiguous || named.size === 0 ? null : [...named][0];
  // An address only confirms a family that is already named: providers share
  // address pools, so it cannot tell which agent is calling.
  const verified = family !== null &&
    (trusted.has(family) || attempt(() => inPublishedRanges(options, family)) === true);

  return Object.freeze({
    classification: classification(family, verified ? "verified" : "claimed", markdown),
    ambiguous,
    matchedKinds: Object.freeze(AGENT_KINDS.filter(kind => kinds.has(kind))),
    hasSignatureHeaders,
    hasSignedBrowserHint: signedKinds.includes("browser"),
    hasKnownFetcherSignature: signedKinds.includes("fetcher"),
    malformedUserAgent: userAgent.malformed,
    malformedSignatureAgent,
    conflictingSignals,
    hasInteractiveConflict: conflictingSignals && kinds.has("browser"),
    hasCrawlerConflict: conflictingSignals && (kinds.has("search") || kinds.has("training")),
    verificationFailed,
  });
}

/**
 * Which known agent sent a request, how reliable that is, and whether it asks
 * for Markdown. Never throws, and never returns text from the request.
 *
 * Headers alone yield "claimed" at most: a User-Agent or an unchecked signature
 * is a hint that anyone can send, so never use it for access control.
 * "verified" needs trusted evidence in options, which is taken at its word:
 *
 * - host: an identity established by the hosting platform.
 * - clientIp with ipRanges: confirms a family that the request already names.
 * - verifiedSignature or verifySignature: the result of a real Web Bot Auth
 *   check. The callback is synchronous and must not consume the request body.
 *
 * { verified: false } is negative evidence. From host it disproves the family it
 * names. From a signature check it disproves the signature, so it is ignored on
 * an unsigned request, unless the other signature source is positive.
 *
 * Unsupported evidence is ignored and never hides another source: a missing or
 * non-boolean "verified", an unknown or missing family, an unlisted or shared
 * signatureAgent, a promise, a verifySignature that is not a function, or
 * anything that throws.
 *
 * When sources contradict each other the family is null, not a best guess.
 * @param {Request} request
 * @param {AgentOptions} [options]
 * @returns {Readonly<AgentClassification>}
 */
export function classifyAgent(request, options = {}) {
  return inspectAgent(request, options).classification;
}
