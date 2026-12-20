// User-initiated retrieval hints. A product token must stand on its own:
// preceded by start, whitespace, "(" or ";" and followed by "/", whitespace,
// ";", ")" or end. Search crawlers and training bots are deliberately absent.
//
// The pattern is exported as source + flags so platforms that cannot import
// this module (e.g. CloudFront Functions) can rebuild the identical RegExp.
// It uses ES5 syntax only: no lookbehind, no named groups, no \p{...}, no "u"/"s".
export const READER_PATTERN_SOURCE = "(?:^|[\\s(;])(?:ChatGPT-User|Claude-User|Perplexity-User)(?=\\/|[\\s;)]|$)";
export const READER_PATTERN_FLAGS = "i";

// Non-global, so .test() keeps no lastIndex state between calls.
const READER = new RegExp(READER_PATTERN_SOURCE, READER_PATTERN_FLAGS);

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
