/** Canonical product names of the user-initiated readers, in pattern order. */
export const READER_FAMILIES = Object.freeze(["ChatGPT-User", "Claude-User", "Perplexity-User"]);

// User-initiated retrieval hints. A product token must stand on its own:
// preceded by start, whitespace, "(" or ";" and followed by "/", whitespace,
// ";", ")" or end. Search crawlers and training bots are deliberately absent.
//
// The pattern is exported as source + flags so platforms that cannot import
// this module (e.g. CloudFront Functions) can rebuild the identical RegExp.
// It uses ES5 syntax only: no lookbehind, no named groups, no \p{...}, no "u"/"s".
const READER_PREFIX = "(?:^|[\\s(;])";
const READER_SUFFIX = "(?=\\/|[\\s;)]|$)";
const READER_ALTERNATION = READER_FAMILIES.join("|");
export const READER_PATTERN_SOURCE = `${READER_PREFIX}(?:${READER_ALTERNATION})${READER_SUFFIX}`;
export const READER_PATTERN_FLAGS = "i";

// Non-global, so .test() and .exec() keep no lastIndex state between calls.
// READER_TOKEN is the same pattern with the product token captured.
const READER = new RegExp(READER_PATTERN_SOURCE, READER_PATTERN_FLAGS);
const READER_TOKEN = new RegExp(`${READER_PREFIX}(${READER_ALTERNATION})${READER_SUFFIX}`, READER_PATTERN_FLAGS);
const CANONICAL_FAMILY = new Map(READER_FAMILIES.map(name => [name.toLowerCase(), name]));

/**
 * True when a User-Agent string carries a user-initiated retrieval hint.
 * A user-agent is only a format hint: anyone can send it, so never use it for
 * access control.
 * @param {unknown} userAgent
 * @returns {boolean}
 */
export function isReader(userAgent) {
  return typeof userAgent === "string" && userAgent.length > 0 && READER.test(userAgent);
}

/**
 * The canonical reader family named by a User-Agent string, or null when
 * isReader() is false for it. The result is always one of READER_FAMILIES,
 * never a slice of the input.
 *
 * When several families appear, the leftmost valid product token wins:
 * RFC 9110 section 10.1.5 lists products in decreasing order of significance.
 * Lookalikes such as "NotChatGPT-User" are not product tokens and are skipped.
 * @param {unknown} userAgent
 * @returns {"ChatGPT-User" | "Claude-User" | "Perplexity-User" | null}
 */
export function readerFamily(userAgent) {
  if (typeof userAgent !== "string" || userAgent.length === 0) return null;
  const match = READER_TOKEN.exec(userAgent);
  return match ? CANONICAL_FAMILY.get(match[1].toLowerCase()) ?? null : null;
}
