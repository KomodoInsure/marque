// Marque public-page optimizer core. Standard Web APIs only: no node:* imports,
// no runtime dependencies, no network, no telemetry.
export { isReader, READER_PATTERN_SOURCE, READER_PATTERN_FLAGS } from "./reader.mjs";
export {
  classifyAgent, AGENT_FAMILIES, AGENT_KINDS, AGENT_VERIFICATIONS, AGENT_PATTERN_SOURCE, AGENT_PATTERN_FLAGS,
  isValidAgentFamily, isValidAgentKind, isValidAgentVerification, isValidAgentClassification, agentKindForFamily,
} from "./agents.mjs";
export {
  shouldOptimize, inspectRequestDelivery, DELIVERY_MODES, DEFAULT_MAX_BYTES, UNSAFE_REQUEST_HEADERS,
} from "./policy.mjs";
export { optimize, optimizeHtml } from "./optimize.mjs";
export { htmlToMarkdown } from "./markdown.mjs";
export { extractActions, prepareActions, previewActions } from "./actions.mjs";
export { prefersMarkdown } from "./negotiation.mjs";
