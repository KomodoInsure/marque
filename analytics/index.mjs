// Portable response analytics for Marque adapters: at most one
// marque.response.v1 event per user-initiated reader request to an enrolled
// page and, with `observeAgents`, at most one marque.agent_observation.v1 event
// per request from any other known agent, client that asks for Markdown or
// client whose known agents contradict each other. A separate, opt-in publisher
// emits marque.action.v1 events for actions the site owner configured. Off
// unless a sink is configured. Standard Web APIs only, and nothing here throws
// into, delays or changes the response being served.
import { inspectAgent, isValidAgentClassification } from "../core/agents.mjs";
import { readerFamily } from "../core/reader.mjs";
import { requestEligibility } from "../core/policy.mjs";
import {
  buildActionTable,
  buildPageTable,
  createActionEvent,
  createAgentObservationEvent,
  createEvent,
  EVENT_METRICS_KEYS,
  INTERNAL_SUBREQUEST_HEADERS,
  isReasonForResult,
  isSafeActionAlias,
  isSafePageAlias,
  isSafeRoutePath,
  normalizeAdapter,
  normalizeAgentObservationReason,
  normalizeEnvironment,
  normalizeReason,
  READER_FAMILIES,
} from "./schema.mjs";
import {
  createAgentObservationAnalyticsEngineSink,
  createAnalyticsEngineSink,
  createCallbackSink,
  createCompositeSink,
  createJsonLineSink,
  dispatchToSink,
} from "./sinks.mjs";

export { readerFamily };
export * from "./schema.mjs";
export * from "./sinks.mjs";

// Core counted these bytes before it knew the body was decodable UTF-8 HTML, or
// stopped part-way, so they are not a decoded HTML size.
const NON_HTML_FALLBACK_REASONS = new Set(["binary_body", "stream_error", "too_large", "invalid_utf8", "unsupported_charset"]);

const METRICS_FIELDS = EVENT_METRICS_KEYS.filter(key => key !== "schema");

const byteCount = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);

/**
 * True for a request an adapter made to itself or its origin. Never throws.
 * @param {Request} request
 * @param {string[]} [extraHeaders] more header names that mark one
 * @returns {boolean}
 */
export function isInternalSubrequest(request, extraHeaders) {
  const names = Array.isArray(extraHeaders) ? [...INTERNAL_SUBREQUEST_HEADERS, ...extraHeaders] : INTERNAL_SUBREQUEST_HEADERS;
  return names.some(name => {
    try {
      return request?.headers?.has?.(name) === true;
    } catch {
      return false; // not a valid header name
    }
  });
}

/**
 * The configured page ID for a request, or null when its path is not enrolled.
 * Never returns the request's own path or URL.
 * @param {Request} request
 * @param {Map<string, string>} pageTable from buildPageTable()
 * @param {string} [explicitPath] the public path, when request.url is not it
 * @returns {string | null}
 */
export function resolvePageId(request, pageTable, explicitPath) {
  try {
    const path = typeof explicitPath === "string" ? explicitPath : new URL(request.url).pathname;
    return pageTable.get(path) ?? null;
  } catch {
    return null;
  }
}

/**
 * A finite reason for a thrown error, from its name only. The message and stack
 * are never read: they can hold URLs and credentials.
 * @param {unknown} error
 * @param {string} [fallbackReason]
 * @returns {string}
 */
export function classifyErrorReason(error, fallbackReason = "upstream_error") {
  try {
    if (error?.name === "TimeoutError" || error?.name === "AbortError" || error?.cause?.name === "TimeoutError") {
      return "upstream_timeout";
    }
  } catch {
    // A hostile getter tells us nothing.
  }
  return normalizeReason(fallbackReason, "error");
}

/** The configured sinks that take events of every schema. */
function generalSinks({ sink, sinks, onEvent, jsonLog }) {
  // Caller functions go through createCallbackSink, so each gets its own copy.
  const callbacks = [sink, ...(Array.isArray(sinks) ? sinks : []), onEvent];
  return [
    ...callbacks.map(createCallbackSink),
    jsonLog === true ? createJsonLineSink() : typeof jsonLog === "function" ? createJsonLineSink(jsonLog) : null,
  ];
}

/**
 * The sink for each schema, or null when nothing configured can hold its events.
 * An Analytics Engine dataset holds one schema only, so a request is not tracked
 * just for its event to be dropped.
 */
function configuredSinks(config, observeAgents) {
  const general = generalSinks(config);
  return {
    readerSink: createCompositeSink([...general, createAnalyticsEngineSink(config.analyticsEngine)]),
    observationSink: observeAgents
      ? createCompositeSink([...general, createAgentObservationAnalyticsEngineSink(config.agentAnalyticsEngine)])
      : null,
  };
}

/**
 * Run telemetry code that must never reach the caller as an exception. If a
 * caller's hook returns a promise, its rejection is contained too.
 */
function guarded(run) {
  try {
    const value = run();
    if (value != null && typeof value.then === "function") {
      Promise.resolve(value).then(() => undefined, () => undefined);
    }
    return value;
  } catch {
    return null;
  }
}

/** A property, or undefined when reading it throws: a bad metric must not lose the event. */
function readQuietly(source, key) {
  try {
    return source?.[key];
  } catch {
    return undefined;
  }
}

const MARKDOWN_TYPE = /^text\/markdown(?:\s*;|$)/i;

/** The format of a rewritten response, from its media type only. */
const formatFromContentType = response =>
  MARKDOWN_TYPE.test(guarded(() => response.headers.get("content-type")) ?? "") ? "markdown" : "html";

/** The value itself when it can be trusted evidence, else undefined. An async answer comes too late. */
function usableEvidence(read) {
  const value = guarded(read); // also contains the rejection of an async answer
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (typeof readQuietly(value, "then") === "function") return undefined;
  // Core ignores an async field, such as the host of `{ host: lookup() }`, but its rejection has to be contained.
  guarded(() => {
    for (const key of Object.keys(value)) guarded(() => value[key]);
  });
  return value;
}

const isPlainObject = value => {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const unknownAgent = prefersMarkdown =>
  Object.freeze({ family: null, kind: "unknown", verification: "unknown", prefersMarkdown });

/** Whether the classification says anything: a known agent, or a client that asks for Markdown. */
const hasSignal = agent => agent.family !== null || agent.prefersMarkdown;

/**
 * Core's classification of a request, as a fresh frozen object, and whether it
 * is unknown because its identity signals contradict each other. One claim that
 * the host disproved is not a conflict, and neither are malformed headers: then
 * nobody knows who it is. Bad evidence costs the verification, never the
 * classification from the headers.
 * @returns {{ agent: object, conflicting: boolean }}
 */
function classify(request, evidence) {
  const read = options => {
    const { classification, conflictingSignals } = inspectAgent(request, options);
    const { family, kind, verification, prefersMarkdown } = classification;
    return {
      agent: Object.freeze({ family, kind, verification, prefersMarkdown }),
      conflicting: conflictingSignals === true,
    };
  };
  const found = guarded(() => read(evidence)) ?? guarded(() => read());
  return isValidAgentClassification(found?.agent) ? found : { agent: unknownAgent(false), conflicting: false };
}

/**
 * Create a collector once per deployment, then call startRequest() per request.
 *
 * It is disabled, and startRequest() always returns null, unless at least one
 * valid sink and one valid path are configured. startRequest() also returns null
 * for a request whose event no configured sink can hold: `analyticsEngine` alone
 * takes reader events only, and `agentAnalyticsEngine` agent observations only.
 * @param {object} [options]
 * @param {string[] | string} [options.paths] exact enrolled paths
 * @param {Record<string, string> | Map<string, string>} [options.pageAliases]
 * @param {string} [options.adapter] one of EVENT_ADAPTERS
 * @param {string} [options.environment] "production" (default) or "test"
 * @param {(event: object) => unknown} [options.sink]
 * @param {((event: object) => unknown)[]} [options.sinks]
 * @param {(event: object) => unknown} [options.onEvent]
 * @param {true | ((line: string) => unknown)} [options.jsonLog]
 * @param {{ writeDataPoint: Function }} [options.analyticsEngine]
 * @param {{ writeDataPoint: Function }} [options.agentAnalyticsEngine] a separate
 *   dataset for agent observations. Only used with `observeAgents`
 * @param {string[]} [options.internalHeaders] extra internal subrequest headers
 * @param {(request: Request) => boolean} [options.isInternalSubrequest]
 *   synchronous; only an exact `true` hides the request
 * @param {() => number | Date | string} [options.now] synchronous; any unusable
 *   value, such as a promise, means the current time
 * @param {boolean} [options.observeAgents] exactly true adds `agent` and the
 *   `format` served to every event, and also records other known agents, clients
 *   that ask for Markdown and clients whose known agents contradict each other,
 *   as marque.agent_observation.v1 events
 * @param {(request: Request) => object | null | undefined} [options.getAgentEvidence]
 *   synchronous; trusted evidence for core's classifyAgent(), such as an identity
 *   the host verified, never copied from request headers. Anything unusable, such
 *   as a promise, means no evidence. Only asked with `observeAgents`, for a GET to
 *   an enrolled page
 */
export function createAnalyticsCollector(options) {
  const config = options ?? {};
  const { internalHeaders, isInternalSubrequest: isCustomInternal, now } = config;
  const observeAgents = config.observeAgents === true;
  const getAgentEvidence = observeAgents ? config.getAgentEvidence : undefined;
  // Observed events also take the fields nested in `metrics`.
  const metaFields = observeAgents ? [...METRICS_FIELDS, "metrics"] : METRICS_FIELDS;
  const adapter = normalizeAdapter(config.adapter);
  const environment = normalizeEnvironment(config.environment);
  const pageTable = buildPageTable(config.paths, config.pageAliases);
  const { readerSink, observationSink } = configuredSinks(config, observeAgents);
  const enabled = (readerSink !== null || observationSink !== null) && pageTable.size > 0;

  /** The metrics fields an adapter set. createEvent() checks them and adds `metrics` only if there is one. */
  const metricsFrom = meta => Object.fromEntries(metaFields.map(key => [key, readQuietly(meta, key)]));
  const timestamp = () => (typeof now === "function" ? guarded(now) : undefined);
  // Exactly true: the promise an async predicate returns must not hide every visit.
  const isCustomInternalRequest = request =>
    typeof isCustomInternal === "function" && guarded(() => isCustomInternal(request)) === true;

  const classifyRequest = (request, reqOptions) =>
    classify(request, usableEvidence(() => {
      const given = reqOptions?.agentEvidence;
      if (given !== undefined) return given;
      return typeof getAgentEvidence === "function" ? getAgentEvidence(request) : undefined;
    }));

  /**
   * Without a reader this records an agent observation. `agent` is null unless
   * agents are observed. An observed agent without a signal is a conflict: all
   * there is to record is an original that core left alone for that reason.
   */
  function createTracker(reader, agent, page, waitUntil) {
    const [sink, build, normalizeKnown] = reader === null
      ? [observationSink, createAgentObservationEvent, normalizeAgentObservationReason]
      : [readerSink, createEvent, normalizeReason];
    const isConflict = reader === null && !hasSignal(agent);
    const normalize = (value, result) =>
      isConflict && result === "original" ? "ambiguous_agent" : normalizeKnown(value, result);
    let emitted = false;
    let coreDecision = null;

    /** Claim the request's only event, then build and dispatch it. */
    const emitOnce = describe => {
      if (emitted) return null;
      emitted = true;
      return guarded(() => {
        const event = build({ ts: timestamp(), environment, adapter, page, reader, agent, ...describe() });
        if (event) dispatchToSink(sink, event, waitUntil);
        return event;
      });
    };

    /** Nothing was delivered. An observed event says so with a null format. */
    const describeError = (reason, metrics) =>
      ({ result: "error", reason, ...metrics, ...(observeAgents && { format: null }) });

    const describeResponse = (response, meta) => {
      const metrics = metricsFrom(meta);
      const status = guarded(() => response.status);
      const type = guarded(() => response.type);
      // Response.error() has status 0 and type "error": nothing was delivered.
      if (
        !response || typeof response !== "object" || type === "error" ||
        !Number.isInteger(status) || status < 100 || status > 599
      ) {
        return describeError("invalid_response", metrics);
      }
      if (status >= 400) {
        // A bypass reason such as "query_string" says why Marque stood aside, not
        // why the origin failed.
        const statusReason = status >= 500 ? "upstream_5xx" : "upstream_4xx";
        const reason = isReasonForResult(meta.reason, "error") ? meta.reason : statusReason;
        return describeError(reason, metrics);
      }

      const measuredByAdapter = meta.htmlBytesBefore !== undefined || meta.htmlBytesAfter !== undefined;
      const adapterBytes = {
        htmlBytesBefore: byteCount(meta.htmlBytesBefore),
        htmlBytesAfter: byteCount(meta.htmlBytesAfter),
      };
      const compact = meta.rewritten === true || (meta.rewritten !== false && coreDecision?.outcome === "optimized");
      // An adapter can discard a finished rewrite and serve the original. Core's
      // "optimized" decision, its byte saving and its format then describe nothing served.
      const decision = !compact && coreDecision?.outcome === "optimized" ? null : coreDecision;
      // A format nested in `metrics` is the adapter's own too; createEvent() reads it from there.
      if (metrics.format === undefined && readQuietly(metrics.metrics, "format") === undefined) {
        metrics.format = decision?.format;
        // An observed event always has a format: null for an original of unknown type.
        if (observeAgents) metrics.format ??= compact ? formatFromContentType(response) : null;
      }
      const coreBytes = {
        htmlBytesBefore: byteCount(decision?.bytesBefore),
        htmlBytesAfter: byteCount(decision?.bytesAfter),
      };

      if (compact) {
        const reason = normalize(meta.reason ?? decision?.reason ?? "optimized", "compact");
        return { result: "compact", reason, ...(measuredByAdapter ? adapterBytes : coreBytes), ...metrics };
      }

      const reason = normalize(
        meta.reason ?? decision?.reason ?? (status !== 200 ? "status_not_200" : "not_optimized"),
        "original",
      );
      if (measuredByAdapter) return { result: "original", reason, ...adapterBytes, ...metrics };
      const measuredByCore =
        coreBytes.htmlBytesBefore !== null && coreBytes.htmlBytesAfter !== null && !NON_HTML_FALLBACK_REASONS.has(reason);
      return { result: "original", reason, ...(measuredByCore ? coreBytes : {}), ...metrics };
    };

    // Closures, not methods: adapters can pass observeDecision straight to
    // optimize() as onDecision.
    return {
      reader,
      agent,
      page,
      get emitted() {
        return emitted;
      },
      /** Remember this request's optimize() decision. Emits nothing. */
      observeDecision(snapshot) {
        guarded(() => {
          if (snapshot === null || typeof snapshot !== "object") return;
          const { outcome, reason, bytesBefore, bytesAfter } = snapshot;
          coreDecision = { outcome, reason, bytesBefore, bytesAfter, format: readQuietly(snapshot, "format") };
        });
      },
      /**
       * Record the response actually served. `meta` may set `rewritten`, `reason`,
       * `htmlBytesBefore` and `htmlBytesAfter` where the adapter knows better than
       * the observed core decision. Both counts are decoded UTF-8 bytes:
       * `htmlBytesBefore` of the original HTML, `htmlBytesAfter` of the
       * representation served, HTML or Markdown.
       *
       * It may also set `format`, `processingUs`, `region`, `compression`,
       * `compressedBytesBefore` and `compressedBytesAfter`. Any of them, or a
       * format on the core decision, adds `metrics` to the event. `region` must
       * come from the host's runtime metadata, never from a header.
       *
       * On a 4xx/5xx or unusable response only an error reason, `processingUs`
       * and `region` are used.
       *
       * With `observeAgents` the event itself always has the format served, and
       * `metrics` only for the other fields. It is `meta.format`, else the core
       * decision's, else the media type of a rewritten response.
       */
      recordResponse(response, meta) {
        return emitOnce(() => describeResponse(response, meta ?? {}));
      },
      /**
       * Record a response served without calling optimize(), with core's reason
       * for the bypass. `meta` may set the same metrics fields as recordResponse(),
       * and `eligibilityOptions` with the options the adapter gave core, such as
       * `{ markdown: true, markdownByAccept: true }`.
       */
      recordBypassResponse(response, request, enrolledPaths, meta) {
        return emitOnce(() => {
          let reason = meta?.reason;
          if (reason == null) {
            const paths = Array.isArray(enrolledPaths) ? enrolledPaths : [...pageTable.keys()];
            const given = readQuietly(meta, "eligibilityOptions");
            const check = guarded(() => isPlainObject(given)) === true
              ? requestEligibility(request, paths, given)
              : requestEligibility(request, paths);
            reason = check.ok ? (meta?.fallbackReason ?? "request_bypass") : check.reason;
          }
          return describeResponse(response, { rewritten: false, reason, ...metricsFrom(meta) });
        });
      },
      /** Record that no response could be served. `meta` may set `reason`, `processingUs` and `region`. */
      recordError(error, meta) {
        return emitOnce(() =>
          describeError(meta?.reason ? normalize(meta.reason, "error") : classifyErrorReason(error), metricsFrom(meta)));
      },
    };
  }

  return {
    enabled,
    adapter,
    environment,
    pageTable,
    observeAgents,
    /**
     * A tracker for this request, or null when it must not be counted. Cheapest
     * checks first: unless agents are observed, other traffic is dismissed before
     * its URL is parsed. A request is classified only once it is known to be a
     * visit to an enrolled page.
     *
     * `agentEvidence` stands in for the collector's getAgentEvidence(request).
     * @param {Request} request
     * @param {{ path?: string, waitUntil?: (promise: Promise<unknown>) => void, agentEvidence?: object | null }} [reqOptions]
     */
    startRequest(request, reqOptions) {
      if (!enabled) return null;
      return guarded(() => {
        if (request == null || request.method !== "GET") return null;
        const reader = readerFamily(request.headers?.get?.("user-agent"));
        // Without observeAgents there is no observation sink.
        if ((reader === null ? observationSink : readerSink) === null) return null;
        if (isInternalSubrequest(request, internalHeaders) || isCustomInternalRequest(request)) return null;
        const page = resolvePageId(request, pageTable, reqOptions?.path);
        if (page === null) return null;
        if (!observeAgents) return createTracker(reader, null, page, reqOptions?.waitUntil);
        const { agent, conflicting } = classifyRequest(request, reqOptions);
        // A browser or an unknown client that asks for nothing special is not an agent.
        if (reader === null && !hasSignal(agent) && !conflicting) return null;
        // Core never names another agent than the reader here, and an event must not either.
        const contradicts = reader !== null && agent.family !== null && agent.family !== reader;
        return createTracker(reader, contradicts ? unknownAgent(agent.prefersMarkdown) : agent, page, reqOptions?.waitUntil);
      });
    },
  };
}

/**
 * Build one marque.action.v1 event and send it to a sink from this package or a
 * plain function, which gets its own copy. `page` and `action` are checked for
 * their shape only; createActionPublisher() also checks them against a
 * configuration. Never throws.
 * @param {(event: object) => unknown} sink
 * @param {object} input as for createActionEvent()
 * @param {{ waitUntil?: (promise: Promise<unknown>) => void }} [options]
 * @returns {object | null} the event, or null when the sink or input is not usable
 */
export function emitActionEvent(sink, input, options) {
  if (typeof sink !== "function") return null;
  return guarded(() => {
    const event = createActionEvent(input);
    if (event === null) return null;
    dispatchToSink(createCompositeSink([sink]), event, readQuietly(options, "waitUntil"));
    return event;
  });
}

const ACTION_PUBLISHER_FIELDS = [
  "paths", "pageAliases", "actionIds", "adapter", "environment", "sink", "sinks", "onEvent", "jsonLog", "now",
];

/**
 * Create a publisher of marque.action.v1 events once per deployment. It is
 * separate from createAnalyticsCollector(), and neither changes the other.
 *
 * It is disabled, and emits nothing, unless at least one valid sink is
 * configured. `paths` and `actionIds` are optional allowlists: once given, only
 * their pages and actions are recorded, and one without a valid entry disables
 * the publisher.
 *
 * Marque can only see an exposure. The site that runs the endpoint records
 * invocations, outcomes and conversions itself. Never throws.
 * @param {object} [options]
 * @param {string[] | string} [options.paths] exact enrolled paths
 * @param {Record<string, string> | Map<string, string>} [options.pageAliases]
 *   only used with `paths`
 * @param {Record<string, string> | Map<string, string>} [options.actionIds]
 *   action aliases by root-relative endpoint path. Needed to pass `endpoint`
 * @param {string} [options.adapter] one of EVENT_ADAPTERS
 * @param {string} [options.environment] "production" (default) or "test"
 * @param {(event: object) => unknown} [options.sink]
 * @param {((event: object) => unknown)[]} [options.sinks]
 * @param {(event: object) => unknown} [options.onEvent]
 * @param {true | ((line: string) => unknown)} [options.jsonLog]
 * @param {() => number | Date | string} [options.now] synchronous; any unusable
 *   value, such as a promise, means the current time
 */
export function createActionPublisher(options) {
  const source = options !== null && typeof options === "object" ? options : {};
  // An unreadable field is null, not undefined, so an unreadable allowlist allows nothing.
  const config = Object.fromEntries(ACTION_PUBLISHER_FIELDS.map(key => [key, guarded(() => source[key])]));
  const { now } = config;
  const adapter = normalizeAdapter(config.adapter);
  const environment = normalizeEnvironment(config.environment);
  const hasPaths = config.paths !== undefined;
  const pageTable = (hasPaths && guarded(() => buildPageTable(config.paths, config.pageAliases))) || new Map();
  const allowedPages = new Set(pageTable.values());
  const hasActionIds = config.actionIds !== undefined;
  const actionTable = buildActionTable(config.actionIds);
  const allowedActions = new Set(actionTable.values());
  const sink = createCompositeSink(guarded(() => generalSinks(config)));
  const enabled = sink !== null && (!hasPaths || pageTable.size > 0) && (!hasActionIds || actionTable.size > 0);

  const timestamp = () => (typeof now === "function" ? guarded(now) : undefined);

  /** The page ID for an enrolled path or a page ID itself, or null. */
  function resolveConfiguredPage(page) {
    if (typeof page !== "string") return null;
    if (!hasPaths) return isSafeRoutePath(page) || isSafePageAlias(page) ? page : null;
    return pageTable.get(page) ?? (allowedPages.has(page) ? page : null);
  }

  const resolveActionId = endpoint => (typeof endpoint === "string" ? (actionTable.get(endpoint) ?? null) : null);

  /** The alias for an action given by alias, endpoint or both, which must then agree, or null. */
  function resolveAction(action, endpoint) {
    if (endpoint !== undefined && endpoint !== null) {
      const mapped = resolveActionId(endpoint);
      return action === undefined || action === null || action === mapped ? mapped : null;
    }
    return isSafeActionAlias(action) && (!hasActionIds || allowedActions.has(action)) ? action : null;
  }

  /**
   * `preResolvedPage` is a page ID from resolveConfiguredPage(), used as it is in
   * place of `input.page`. An alias can be another enrolled path, so resolving a
   * page ID again could name a different page.
   */
  function buildEvent(input, forcedStage, preResolvedPage) {
    if (!enabled) return null;
    return guarded(() => {
      if (input === null || typeof input !== "object") return null;
      const { ts, page, action, endpoint, stage, reader, format, outcome } = input;
      if (forcedStage !== undefined && stage !== undefined && stage !== forcedStage) return null;
      const resolvedPage = preResolvedPage !== undefined ? preResolvedPage : resolveConfiguredPage(page);
      const resolvedAction = resolveAction(action, endpoint);
      if (resolvedPage === null || resolvedAction === null) return null;
      return createActionEvent({
        ts: ts === undefined ? timestamp() : ts,
        environment,
        adapter,
        page: resolvedPage,
        action: resolvedAction,
        stage: forcedStage ?? stage,
        reader,
        format,
        outcome,
      });
    });
  }

  function emitWithStage(input, emitOptions, forcedStage, preResolvedPage) {
    const event = buildEvent(input, forcedStage, preResolvedPage);
    if (event !== null) dispatchToSink(sink, event, readQuietly(emitOptions, "waitUntil"));
    return event;
  }

  // Closures, not methods, so each can be passed on by itself.
  return {
    enabled,
    adapter,
    environment,
    pageTable,
    actionTable,
    /** The alias configured for an endpoint path, or null. */
    resolveActionId,
    /**
     * The event for `{ ts?, page, action?, endpoint?, stage, reader?, format?, outcome? }`,
     * or null when it is not valid or not configured. Emits nothing. `endpoint`
     * only looks up the alias, and never becomes part of the event.
     */
    build: input => buildEvent(input),
    /** build(), then send the event to the sinks. `emitOptions` may set `waitUntil`. */
    emit: (input, emitOptions) => emitWithStage(input, emitOptions),
    /** emit() for a page served with the action in it. Needs `format`. */
    recordExposure: (input, emitOptions) => emitWithStage(input, emitOptions, "exposure"),
    /** emit() for a call to the action's endpoint. */
    recordInvocation: (input, emitOptions) => emitWithStage(input, emitOptions, "invocation"),
    /** emit() for how a call ended. Needs `outcome`. */
    recordOutcome: (input, emitOptions) => emitWithStage(input, emitOptions, "outcome"),
    /** emit() for a conversion as the site defines it. */
    recordConversion: (input, emitOptions) => emitWithStage(input, emitOptions, "conversion"),
    /**
     * An `onActionDelivery` callback for core's optimize() that records an
     * exposure of each action delivered to this request, or undefined when there
     * is nothing to record.
     * @param {{ page: string, reader?: string | null, waitUntil?: (promise: Promise<unknown>) => void }} context
     * @returns {((delivery: { endpoint: string, format: string }) => object | null) | undefined}
     */
    createDeliveryCallback(context) {
      if (!enabled || actionTable.size === 0) return undefined;
      return guarded(() => {
        if (context === null || typeof context !== "object") return undefined;
        const { page: givenPage, reader: givenReader, waitUntil } = context;
        const page = resolveConfiguredPage(givenPage);
        const reader = givenReader ?? null;
        if (page === null || (reader !== null && !READER_FAMILIES.includes(reader))) return undefined;
        return delivery => {
          const endpoint = readQuietly(delivery, "endpoint");
          const format = readQuietly(delivery, "format");
          return emitWithStage({ endpoint, reader, format }, { waitUntil }, "exposure", page);
        };
      }) ?? undefined;
    },
  };
}

/** Core declares no more actions than this for one page. */
const MAX_ACTION_EXPOSURES_PER_REQUEST = 8;

/**
 * The exposures of an adapter's own configured actions: a publisher with the
 * adapter's analytics options, and the checks that a request counts at all. Create
 * it once per deployment, and call record() once per rewritten response.
 *
 * Null when there is nothing to record: no valid `actionIds`, no enrolled path or
 * no sink that takes action events. An Analytics Engine dataset takes none, so a
 * collector that writes only there has no recorder. Never throws.
 * @param {object} [options] as for createAnalyticsCollector(), with
 *   `actionIds`, the action aliases by root-relative endpoint path
 */
export function createActionExposureRecorder(options) {
  const publisher = createActionPublisher({
    ...Object.fromEntries(ACTION_PUBLISHER_FIELDS.map(key => [key, readQuietly(options, key)])),
    // Missing allowlists allow everything, and an exposure must name a configured page and action.
    paths: readQuietly(options, "paths") ?? [],
    actionIds: readQuietly(options, "actionIds") ?? null,
  });
  if (!publisher.enabled) return null;
  const internalHeaders = readQuietly(options, "internalHeaders");
  const isCustomInternal = readQuietly(options, "isInternalSubrequest");
  const isInternal = request =>
    isInternalSubrequest(request, internalHeaders) ||
    (typeof isCustomInternal === "function" && guarded(() => isCustomInternal(request)) === true);

  return {
    actionTable: publisher.actionTable,
    pageTable: publisher.pageTable,
    /**
     * Record one exposure for each mapped action that the response served to
     * `request` has, once per endpoint, and return the events. `deliveries` are
     * what core gave `onActionDelivery`. Call it only after a rewritten response
     * exists, so an action nobody received is never counted.
     *
     * `event` is what the request's tracker returned for that response, if any. It
     * gives all of them one timestamp, and shows that the request is not an
     * internal one. A client served by its Accept alone has no reader and may have
     * no tracker either, and is counted here with a null reader.
     * @param {Request} request
     * @param {Iterable<{ endpoint: string, format: string }>} deliveries
     * @param {{ path?: string, event?: { ts: string } | null, waitUntil?: (promise: Promise<unknown>) => void }} [context]
     *   `path` is the public path, when request.url is not it
     * @returns {object[]}
     */
    record(request, deliveries, context) {
      const events = [];
      guarded(() => {
        const page = readQuietly(context, "path") ?? new URL(request.url).pathname;
        // resolvePageId(), not the publisher's own lookup: that one also takes a page ID.
        if (resolvePageId(request, publisher.pageTable, page) === null) return;
        const served = readQuietly(context, "event") ?? null;
        if (served === null && isInternal(request)) return;
        const reader = readerFamily(request.headers?.get?.("user-agent"));
        const waitUntil = readQuietly(context, "waitUntil");
        const seen = new Set();
        let ts = served?.ts;
        for (const delivery of deliveries) {
          const endpoint = readQuietly(delivery, "endpoint");
          const format = readQuietly(delivery, "format");
          if (typeof endpoint !== "string" || seen.has(endpoint)) continue;
          if (seen.size >= MAX_ACTION_EXPOSURES_PER_REQUEST) break;
          seen.add(endpoint);
          const event = publisher.recordExposure({ ts, page, endpoint, reader, format }, { waitUntil }); // null when not mapped
          if (event === null) continue;
          ts ??= event.ts;
          events.push(event);
        }
      });
      return events;
    },
  };
}
