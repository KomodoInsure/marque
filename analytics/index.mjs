// Portable response analytics for Marque adapters: at most one
// marque.response.v1 event per user-initiated reader request to an enrolled
// page. Off unless a sink is configured. Standard Web APIs only, and nothing
// here throws into, delays or changes the response being served.
import { readerFamily } from "../core/reader.mjs";
import { requestEligibility } from "../core/policy.mjs";
import {
  buildPageTable,
  createEvent,
  EVENT_METRICS_KEYS,
  INTERNAL_SUBREQUEST_HEADERS,
  isReasonForResult,
  normalizeAdapter,
  normalizeEnvironment,
  normalizeReason,
} from "./schema.mjs";
import {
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

function configuredSink({ sink, sinks, onEvent, jsonLog, analyticsEngine }) {
  // Caller functions go through createCallbackSink, so each gets its own copy.
  const callbacks = [sink, ...(Array.isArray(sinks) ? sinks : []), onEvent];
  return createCompositeSink([
    ...callbacks.map(createCallbackSink),
    jsonLog === true ? createJsonLineSink() : typeof jsonLog === "function" ? createJsonLineSink(jsonLog) : null,
    createAnalyticsEngineSink(analyticsEngine),
  ]);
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

/** The metrics fields an adapter set. createEvent() checks them and adds `metrics` only if there is one. */
const metricsFrom = meta => Object.fromEntries(METRICS_FIELDS.map(key => [key, readQuietly(meta, key)]));

/**
 * Create a collector once per deployment, then call startRequest() per request.
 *
 * It is disabled, and startRequest() always returns null, unless at least one
 * valid sink and one valid path are configured.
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
 * @param {string[]} [options.internalHeaders] extra internal subrequest headers
 * @param {(request: Request) => boolean} [options.isInternalSubrequest]
 *   synchronous; only an exact `true` hides the request
 * @param {() => number | Date | string} [options.now] synchronous; any unusable
 *   value, such as a promise, means the current time
 */
export function createAnalyticsCollector(options) {
  const config = options ?? {};
  const { internalHeaders, isInternalSubrequest: isCustomInternal, now } = config;
  const adapter = normalizeAdapter(config.adapter);
  const environment = normalizeEnvironment(config.environment);
  const pageTable = buildPageTable(config.paths, config.pageAliases);
  const sink = configuredSink(config);
  const enabled = sink !== null && pageTable.size > 0;

  const timestamp = () => (typeof now === "function" ? guarded(now) : undefined);
  // Exactly true: the promise an async predicate returns must not hide every visit.
  const isCustomInternalRequest = request =>
    typeof isCustomInternal === "function" && guarded(() => isCustomInternal(request)) === true;

  function createTracker(reader, page, waitUntil) {
    let emitted = false;
    let coreDecision = null;

    /** Claim the request's only event, then build and dispatch it. */
    const emitOnce = describe => {
      if (emitted) return null;
      emitted = true;
      return guarded(() => {
        const event = createEvent({ ts: timestamp(), environment, adapter, page, reader, ...describe() });
        if (event) dispatchToSink(sink, event, waitUntil);
        return event;
      });
    };

    const describeResponse = (response, meta) => {
      const metrics = metricsFrom(meta);
      const status = guarded(() => response.status);
      const type = guarded(() => response.type);
      // Response.error() has status 0 and type "error": nothing was delivered.
      if (
        !response || typeof response !== "object" || type === "error" ||
        !Number.isInteger(status) || status < 100 || status > 599
      ) {
        return { result: "error", reason: "invalid_response", ...metrics };
      }
      if (status >= 400) {
        // A bypass reason such as "query_string" says why Marque stood aside, not
        // why the origin failed.
        const statusReason = status >= 500 ? "upstream_5xx" : "upstream_4xx";
        const reason = isReasonForResult(meta.reason, "error") ? meta.reason : statusReason;
        return { result: "error", reason, ...metrics };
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
      if (metrics.format === undefined) metrics.format = decision?.format;
      const coreBytes = {
        htmlBytesBefore: byteCount(decision?.bytesBefore),
        htmlBytesAfter: byteCount(decision?.bytesAfter),
      };

      if (compact) {
        const reason = normalizeReason(meta.reason ?? decision?.reason ?? "optimized", "compact");
        return { result: "compact", reason, ...(measuredByAdapter ? adapterBytes : coreBytes), ...metrics };
      }

      const reason = normalizeReason(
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
       */
      recordResponse(response, meta) {
        return emitOnce(() => describeResponse(response, meta ?? {}));
      },
      /**
       * Record a response served without calling optimize(), with core's reason
       * for the bypass. `meta` may set the same metrics fields as recordResponse().
       */
      recordBypassResponse(response, request, enrolledPaths, meta) {
        return emitOnce(() => {
          let reason = meta?.reason;
          if (reason == null) {
            const paths = Array.isArray(enrolledPaths) ? enrolledPaths : [...pageTable.keys()];
            const check = requestEligibility(request, paths);
            reason = check.ok ? (meta?.fallbackReason ?? "request_bypass") : check.reason;
          }
          return describeResponse(response, { rewritten: false, reason, ...metricsFrom(meta) });
        });
      },
      /** Record that no response could be served. `meta` may set `reason`, `processingUs` and `region`. */
      recordError(error, meta) {
        return emitOnce(() => ({
          result: "error",
          reason: meta?.reason ? normalizeReason(meta.reason, "error") : classifyErrorReason(error),
          ...metricsFrom(meta),
        }));
      },
    };
  }

  return {
    enabled,
    adapter,
    environment,
    pageTable,
    /**
     * A tracker for this request, or null when it must not be counted. Cheapest
     * checks first: other traffic is dismissed before its URL is parsed.
     * @param {Request} request
     * @param {{ path?: string, waitUntil?: (promise: Promise<unknown>) => void }} [reqOptions]
     */
    startRequest(request, reqOptions) {
      if (!enabled) return null;
      return guarded(() => {
        if (request == null || request.method !== "GET") return null;
        const reader = readerFamily(request.headers?.get?.("user-agent"));
        if (reader === null) return null;
        if (isInternalSubrequest(request, internalHeaders) || isCustomInternalRequest(request)) return null;
        const page = resolvePageId(request, pageTable, reqOptions?.path);
        if (page === null) return null;
        return createTracker(reader, page, reqOptions?.waitUntil);
      });
    },
  };
}
