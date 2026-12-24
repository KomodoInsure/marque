// Marque public-page optimizer core. Standard Web APIs only: no node:* imports,
// no runtime dependencies, no network, no telemetry.
export { isReader, READER_PATTERN_SOURCE, READER_PATTERN_FLAGS } from "./reader.mjs";
export { shouldOptimize, DEFAULT_MAX_BYTES, UNSAFE_REQUEST_HEADERS } from "./policy.mjs";
export { optimize } from "./optimize.mjs";
export { optimizeHtml } from "./html.mjs";
export { htmlToMarkdown } from "./markdown.mjs";
export { extractActions } from "./actions.mjs";
export { prefersMarkdown } from "./negotiation.mjs";
