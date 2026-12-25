// Failure-isolated event sinks. A sink is `(event, options?) => void | Promise`,
// where options.waitUntil is an optional `(promise) => void`. The sinks built
// here never throw, and any promise they return never rejects, so telemetry
// cannot affect serving.
import {
  canonicalizeActionEvent,
  serializeAnalyticsEvent,
  toAgentObservationAnalyticsEngineDataPoint,
  toAnalyticsEngineDataPoint,
} from "./schema.mjs";

const noop = () => undefined;

/**
 * Sinks built by this module. They contain their own failures and never change
 * the event they are given, so composing them needs no further wrapper or copy.
 */
const ISOLATED = new WeakSet();

function markIsolated(sink) {
  ISOLATED.add(sink);
  return sink;
}

/** A copy that shares no object with the event, whose only nested ones are `metrics` and `agent`. */
function copyEvent(event) {
  const copy = { ...event };
  if (copy.metrics !== null && typeof copy.metrics === "object") copy.metrics = { ...copy.metrics };
  if (copy.agent !== null && typeof copy.agent === "object") copy.agent = { ...copy.agent };
  return copy;
}

/** A promise that fulfils once `ret` settles either way, or undefined if `ret` is not thenable. */
function settle(ret) {
  // Promise.resolve() keeps a native promise as it is and adopts other
  // thenables, including ones whose own then() throws or returns nothing.
  return ret != null && typeof ret.then === "function" ? Promise.resolve(ret).then(noop, noop) : undefined;
}

/** Call `run`, containing sync and async failures, and hand pending work to `waitUntil`. */
function isolate(run, waitUntil) {
  let settled;
  try {
    settled = settle(run());
  } catch {
    return undefined;
  }
  if (settled && typeof waitUntil === "function") {
    try {
      settle(waitUntil(settled));
    } catch {
      // The rejection is already handled, so losing waitUntil loses nothing else.
    }
  }
  return settled;
}

/**
 * Send one event to a sink without throwing, awaiting it or leaving a rejection
 * unhandled. Pending work goes to `waitUntil` when the platform has one.
 * @param {(event: object) => unknown} sink
 * @param {object} event
 * @param {(promise: Promise<unknown>) => void} [waitUntil]
 * @returns {void}
 */
export function dispatchToSink(sink, event, waitUntil) {
  isolate(() => sink(event), waitUntil);
}

/**
 * A sink that calls `fn` with its own copy of each event.
 * @param {(event: object) => unknown} fn
 * @returns {Function | null} null when fn is not a function
 */
export function createCallbackSink(fn) {
  if (typeof fn !== "function") return null;
  return markIsolated((event, options) => isolate(() => fn(copyEvent(event)), options?.waitUntil));
}

/**
 * A sink that calls `fn` with a fresh, validated copy of each marque.action.v1
 * event, in ACTION_EVENT_KEYS order. It drops events of any other schema and
 * invalid ones.
 * @param {(event: object) => unknown} fn
 * @returns {Function | null} null when fn is not a function
 */
export function createActionEventSink(fn) {
  if (typeof fn !== "function") return null;
  return markIsolated((event, options) =>
    isolate(() => {
      const canonical = canonicalizeActionEvent(event);
      return canonical === null ? undefined : fn(canonical);
    }, options?.waitUntil));
}

/**
 * A sink that writes each valid event as one JSON line without a newline. It
 * takes all three schemas: marque.response.v1, marque.agent_observation.v1 and
 * marque.action.v1.
 * @param {(line: string) => unknown} [write] defaults to console.log
 * @returns {Function | null} null when write is given but is not a function
 */
export function createJsonLineSink(write = line => globalThis.console?.log?.(line)) {
  if (typeof write !== "function") return null;
  return markIsolated((event, options) =>
    isolate(() => {
      const line = serializeAnalyticsEvent(event);
      return line === null ? undefined : write(line);
    }, options?.waitUntil));
}

/**
 * A sink for a Cloudflare Workers Analytics Engine dataset binding. It takes
 * marque.response.v1 events only. It drops marque.agent_observation.v1 and
 * marque.action.v1 events, whose data points would inflate the stored reader
 * counts.
 * @param {{ writeDataPoint: (point: object) => unknown }} dataset
 * @returns {Function | null} null when the binding is missing or not a dataset
 */
export function createAnalyticsEngineSink(dataset) {
  if (dataset == null || typeof dataset !== "object" || typeof dataset.writeDataPoint !== "function") return null;
  return markIsolated((event, options) =>
    isolate(() => {
      const point = toAnalyticsEngineDataPoint(event);
      return point === null ? undefined : dataset.writeDataPoint(point);
    }, options?.waitUntil));
}

/**
 * A sink for the Workers Analytics Engine dataset that holds agent observations.
 * It takes marque.agent_observation.v1 events only, and drops marque.response.v1
 * and marque.action.v1 events. Do not give it the dataset of
 * createAnalyticsEngineSink(): the two have different columns.
 * @param {{ writeDataPoint: (point: object) => unknown }} dataset
 * @returns {Function | null} null when the binding is missing or not a dataset
 */
export function createAgentObservationAnalyticsEngineSink(dataset) {
  if (dataset == null || typeof dataset !== "object" || typeof dataset.writeDataPoint !== "function") return null;
  return markIsolated((event, options) =>
    isolate(() => {
      const point = toAgentObservationAnalyticsEngineDataPoint(event);
      return point === null ? undefined : dataset.writeDataPoint(point);
    }, options?.waitUntil));
}

/**
 * Fan out to several sinks. Each fails on its own, and none can change the
 * event the caller or another sink sees. Entries that are not functions are
 * ignored. A lone sink from this module is returned as it is.
 * @param {unknown[]} sinks
 * @returns {Function | null} null when there is no usable sink
 */
export function createCompositeSink(sinks) {
  const active = Array.isArray(sinks) ? sinks.filter(sink => typeof sink === "function") : [];
  if (active.length === 0) return null;
  if (active.length === 1) return ISOLATED.has(active[0]) ? active[0] : createCallbackSink(active[0]);
  return markIsolated((event, options) =>
    isolate(() => {
      const pending = active
        .map(sink => isolate(() => sink(ISOLATED.has(sink) ? event : copyEvent(event))))
        .filter(Boolean);
      return pending.length > 0 ? Promise.allSettled(pending) : undefined;
    }, options?.waitUntil));
}
