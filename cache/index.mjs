// Cache of compact HTML pages, for any adapter that can fetch its origin and run
// core's optimize(). Pages live in this instance's memory, or in a store that
// several instances share. Standard Web APIs only and nothing host-specific. A
// cache holds one format: HTML, unless it was created for Markdown instead.
//
// It stores a page only when the origin's own headers say a shared cache may
// (RFC 9111), and fails closed: anything ambiguous is served but not stored. It
// never serves an expired page without a 304 from the origin, and an origin
// error is never hidden behind an old copy. A store that fails, hangs or returns
// something unusable costs a trip to the origin, never an answer.
import { LAYERED_STORE_INTERNAL, createLayeredCacheStore, isLayeredCacheStore } from "./front.mjs";
import { MEMORY_STORE_SYNC, createMemoryCacheStore, isMemoryCacheStore } from "./memory.mjs";
import {
  EMPTY_DELIVERED_ACTIONS, URL_EPOCH_BUCKETS, cancelQuietly, captureReplayHeaders, copyList, createEntryRecord,
  createPreloadArtifact, ensureVaryAccept, ensureVaryUserAgent, hasBrand, hasNonReplayablePolicy, heldRepresentation,
  inspectRequest, inspectUpstreamResponse, isCacheStore, isStoredEntryExpired, isStoredEntryStale, isTimed,
  normalizeCacheOptions, normalizeDeliveredActions, normalizeScope, outdatedVariants, parsePreloadUrl, randomHex, readBody,
  readPreloadArtifact, renewEntryRecord, representationOfType, revokesUrl, satisfiesRequest, selects, statusOf, urlBucket,
  validateStoredEntry, variantOf,
} from "./policy.mjs";

export { DEFAULT_CACHE_OPTIONS, isCacheStore } from "./policy.mjs";
export { DEFAULT_MEMORY_STORE_OPTIONS, createMemoryCacheStore, isMemoryCacheStore } from "./memory.mjs";
export { createLayeredCacheStore, isLayeredCacheStore } from "./front.mjs";

const MIN_TRACKED_FLIGHTS = 256; // the ceiling is this or four times maxInflight, whichever is more
const MAX_RENEW_RETRIES = 2;
const MAX_FENCES = 256; // of each kind; beyond that, one fence covers everything
const TIMED_OUT = Symbol("timeout");
const CACHE_BRAND = Symbol.for("marque.compactHtmlCache.v1");
const CACHE_METHODS = Object.freeze(["resolve", "invalidate", "invalidatePath", "clear", "stats"]);

const isObject = value => value !== null && typeof value === "object";
const isThenable = value => (isObject(value) || typeof value === "function") && typeof value.then === "function";
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const countOf = value => (isCount(value) ? value : 0);
/** Milliseconds that only ever go forward, where the host has such a clock. */
const elapsedMs = () => globalThis.performance?.now?.() ?? Date.now();

/**
 * Run a generator in which `yield` works like `await`, except that a plain value
 * is there at once. The same steps so serve a memory store without a pause and
 * any other store with promises. Returns a plain value when nothing had to wait.
 */
function drive(steps) {
  let step = steps.next();
  while (!step.done && !isThenable(step.value)) step = steps.next(step.value);
  return step.done ? step.value : driveAsync(steps, step);
}

async function driveAsync(steps, step) {
  while (!step.done) {
    let input;
    let failed = false;
    try {
      input = isThenable(step.value) ? await step.value : step.value;
    } catch (error) {
      failed = true;
      input = error;
    }
    step = failed ? steps.throw(input) : steps.next(input);
  }
  return step.value;
}

/**
 * What this cache needs from the result of each store operation, as a new object,
 * or null when the store broke its contract. Every property is read once, here
 * and nowhere else: a store may return anything, also getters that throw.
 */
const extractFound = ({ entries, token = null, evicted, fromFront }) =>
  (Array.isArray(entries) ? { entries: copyList(entries), token, evicted: countOf(evicted), fromFront: fromFront === true } : null);
const extractWritten = ({ stored, reason, evicted, invalidated, entry }) =>
  (typeof stored === "boolean" ? { stored, reason, evicted: countOf(evicted), invalidated: countOf(invalidated), entry } : null);
const extractSuperseded = ({ invalidated }) => ({ invalidated: countOf(invalidated) });
/**
 * The result itself is the token. Besides `order` it is the store's own, and goes
 * back to it unchanged; see epochOf() for the fields it may offer this cache.
 */
function extractBegun(token) {
  const { order } = token;
  return isCount(order) ? { token, order } : null;
}

/** A plain property of the object itself. A getter is not called: a token may hold anything. */
const ownData = (object, name) => Object.getOwnPropertyDescriptor(object, name)?.value;

/**
 * What had been purged when the store gave this token, or null when it does not
 * tell. A store may, with four own data properties: the counts `c`, `p` and `u`
 * grow when the scope, path or URL is purged, and the string `seed` changes when
 * the store lost its bookkeeping and counts from the start again. Anything else is
 * a token this cache knows nothing about, not a mistake.
 */
function epochOf(token) {
  try {
    if (!isObject(token)) return null;
    const [seed, c, p, u] = ["seed", "c", "p", "u"].map(name => ownData(token, name));
    return typeof seed === "string" && seed !== "" && [c, p, u].every(isCount) ? { seed, c, p, u } : null;
  } catch {
    return null; // a proxy may throw
  }
}
/** Orders under different seeds do not say which fetch is newer. */
const isOtherSeed = (a, b) => a !== null && b !== null && a.seed !== b.seed;
/** True when the page was purged after `epoch` and before `other`, or the store has lost everything in between. */
const isPurgedBetween = (epoch, other) =>
  isOtherSeed(epoch, other) || (epoch !== null && other !== null && (other.c > epoch.c || other.p > epoch.p || other.u > epoch.u));

/**
 * True only for an object createCompactHtmlCache() returned, also that of another
 * copy of this module.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCompactHtmlCache(value) {
  return hasBrand(value, CACHE_BRAND, CACHE_METHODS);
}

/** The store to use, with a front cache before it when one is asked for. */
function openStore(config) {
  const { store, frontCache, maxEntries, maxBytes, maxEntryBytes, maxVariantsPerUrl } = config;
  const limits = { maxEntries, maxBytes, maxEntryBytes, maxVariantsPerUrl };
  if (store === undefined) {
    if (frontCache) throw new TypeError("marque: frontCache requires a shared store");
    return createMemoryCacheStore(limits);
  }
  if (!frontCache) return store;
  if (isLayeredCacheStore(store)) throw new TypeError("marque: cache store already has a front cache");
  return createLayeredCacheStore({ front: frontCache === true ? limits : frontCache, backend: store });
}

/**
 * Create a cache once per server instance, then call resolve() per request.
 *
 * Without a `store`, or with one from createMemoryCacheStore(), `invalidate`,
 * `invalidatePath` and `clear` take effect and return at once. With any other
 * store, or a `frontCache`, they return promises, which reject when the shared
 * store could not be purged. Fetches under way in this instance are stopped from
 * storing at once in every case.
 * @param {object} [options] limits as in DEFAULT_CACHE_OPTIONS, plus:
 * @param {() => number} [options.now] epoch milliseconds; an unusable value disables caching for that request
 * @param {string[]} [options.allowedOrigins] cache only these origins; default any
 * @param {string[]} [options.allowedVaryHeaders] `Vary` names that get one variant per value
 * @param {string[]} [options.absentOnlyVaryHeaders] `Vary` names accepted because
 *   a request carrying one is never answered from, or stored in, the cache
 * @param {string[]} [options.extraReplayHeaders] static response headers to repeat besides the built-in list
 * @param {object} [options.store] where pages are kept instead of this cache's own memory; its limits then
 *   apply, and maxEntryBytes and maxVariantsPerUrl as well
 * @param {string} [options.namespace] caches sharing a store see each other's pages only if this and
 *   `version` are equal
 * @param {string} [options.version] for example the deployment, so that a new one starts empty
 * @param {boolean | object | null} [options.frontCache] keep copies of the pages of a shared store in memory:
 *   true, memory store options or a memory store. The shared store still confirms every use.
 * @param {boolean} [options.markdown] set it when `transform` may answer with Markdown. Requests that prefer
 *   Markdown then bypass the cache, which only ever holds HTML, and replayed pages vary on Accept
 * @param {boolean} [options.markdownForReaders] set it alongside `markdown: true` when `transform` serves
 *   Markdown directly to the three named readers. Named readers whose Accept does not explicitly refuse
 *   Markdown (`q=0`) or parse malformed then bypass this HTML cache too. Not together with `representation`
 * @param {"html" | "markdown"} [options.representation] hold pages of exactly this format, which `transform` must
 *   declare in Content-Type; a page of any other is served but not stored. No request bypasses the cache for the
 *   format it prefers, so send it only those whose answer has this one. Not together with `markdown: true`
 * @param {(failure: { op: string, reason: "error" | "timeout" | "invalid_entry" | "invalid_result" }) => void} [options.onStoreError]
 *   told about every store failure while a request was served; never gets a URL, header or message
 */
export function createCompactHtmlCache(options = {}) {
  const config = normalizeCacheOptions(options, {
    validateStore: isCacheStore,
    // Plain options are checked by createMemoryCacheStore().
    validateFrontCache: value => isMemoryCacheStore(value) || (isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))),
  });
  const { maxEntryBytes, maxBytes, maxVariantsPerUrl, allowedVaryHeaders, storeTimeoutMs, onStoreError } = config;
  const scope = normalizeScope(config);
  const store = openStore(config);
  const sync = isMemoryCacheStore(store) ? store[MEMORY_STORE_SYNC] : null; // null: every operation is a promise
  const isPrivateStore = config.store === undefined; // nobody else writes to it, so its entries need no check
  const front = isLayeredCacheStore(store) ? store[LAYERED_STORE_INTERNAL] : null;

  const inflight = new Map(); // coalescing key -> the fetch others may wait for, at most maxInflight
  // Every fetch that may store a page, waited for or not, up to a fixed ceiling.
  const tracked = new Set();
  const maxTracked = Math.max(config.maxInflight * 4, MIN_TRACKED_FLIGHTS);
  // Fetches that never store a page, in a cache with a store of its own: only to know whether theirs was purged. Up to the same ceiling.
  const uncached = new Set();
  const renewals = new Map(); // entry key -> the latest renewal of it under way
  let untrackedCount = 0; // fetches under way beyond that ceiling
  // How many invalidations have run while there were untracked fetches: of
  // everything or a path, and of single URLs. URLs share a fixed number of
  // counters, so this never grows with their number.
  let clearEpoch = 0;
  const urlEpochs = new Uint32Array(URL_EPOCH_BUCKETS);
  let purges = 0; // purges asked for here, so that a reader who waited notices one
  let lastOwnOrder = 0; // orders upstream fetches when the store does not
  let instanceId = null; // set on first use: random numbers may not be available at import
  let nextLineageId = 0;
  const preloadedEntries = new WeakSet(); // entries from importPreload() that no 304 has renewed yet
  // Purges a shared store did not take, see "Fences".
  const urlFences = new Map(); // canonical URL -> fence
  const pathFences = new Map(); // pathname -> fence
  let globalFence = null;
  let fenceSeq = 0;
  const counters = {
    hits: 0, misses: 0, bypassed: 0, coalesced: 0, stored: 0, revalidated: 0, revalidationReplaced: 0, evicted: 0, invalidated: 0,
    storeErrors: 0, frontHits: 0,
  };

  // NaN compares false with everything, so an unusable clock means "not fresh".
  const clock = () => {
    try {
      const value = config.now();
      return Number.isFinite(value) ? value : NaN;
    } catch {
      return NaN;
    }
  };

  /** Names a stored 200 body, across all instances. A renewal by 304 keeps its page's name. */
  const newLineageId = () => `${instanceId ??= randomHex(8)}:${++nextLineageId}`;

  // --- Store ---------------------------------------------------------------

  /** Count a failure and report it, without anything that says which page it was about. */
  function reportStoreError(op, reason) {
    counters.storeErrors++;
    try {
      const reported = onStoreError?.(Object.freeze({ op, reason }));
      if (isThenable(reported)) reported.then(undefined, () => {});
    } catch {
      // Reporting must not affect serving.
    }
  }

  /** Empty the front of what this operation was about: a page, a path or everything. */
  function dropFront(op, target) {
    if (op === "clear") front?.dropAll(scope);
    else if (typeof target !== "string") return;
    else if (op === "invalidatePath") front?.dropPath(target, scope);
    else front?.dropUrl(target, scope);
  }

  /** What an operation is about, from its arguments. */
  const targetOf = ([target]) => (isObject(target) ? target.canonicalUrl : target);

  /**
   * How long one request may wait for the store, all its operations together. Time
   * spent on the origin does not count. Once it has run out, the store is not asked
   * again for this request: it goes on from the origin, behind a fence.
   */
  const createBudget = () => ({ remainingMs: storeTimeoutMs, timedOut: false });
  const isSpent = budget => budget.timedOut || budget.remainingMs <= 0;

  /** Wait for the promise `start` returns at most as long as the budget allows, otherwise TIMED_OUT. */
  async function waitWithin(budget, start) {
    const startedAt = elapsedMs();
    let timer;
    try {
      const promise = start();
      const timeout = new Promise(resolve => {
        timer = setTimeout(resolve, Math.max(0, Math.ceil(budget.remainingMs)), TIMED_OUT);
        timer?.unref?.();
      });
      const value = await Promise.race([promise, timeout]);
      if (value === TIMED_OUT) budget.timedOut = true;
      return value;
    } finally {
      clearTimeout(timer);
      budget.remainingMs = budget.timedOut ? 0 : Math.max(0, budget.remainingMs - Math.max(0, elapsedMs() - startedAt));
    }
  }

  /** One operation of an asynchronous store, given up when the budget runs out. Never rejects. */
  async function attempt(op, args, budget) {
    try {
      if (!isSpent(budget)) {
        const value = await waitWithin(budget, () => {
          const pending = Promise.resolve(store[op](...args));
          pending.catch(() => {}); // it may still fail after the timeout
          return pending;
        });
        if (value !== TIMED_OUT) return { ok: true, value };
        reportStoreError(op, "timeout");
      } else if (!budget.timedOut) { // used up by operations that succeeded, so nobody has reported it
        budget.timedOut = true;
        reportStoreError(op, "timeout");
      }
    } catch {
      reportStoreError(op, "error");
    }
    // The operation may still be under way: nothing it leaves behind here may be used.
    dropFront(op, targetOf(args));
    return { ok: false, value: null };
  }

  /** One store operation for a request, as `{ ok, value }`: at once from memory, otherwise a promise. */
  const call = (reader, op, ...args) =>
    (sync ? { ok: true, value: sync[`${op}Sync`](...args) } : attempt(op, args, reader.budget));
  const can = method => sync !== null || typeof store[method] === "function";

  /** What `extract` makes of an operation's result, or null when the store failed or broke its contract. */
  function* callFor(reader, extract, op, ...args) {
    const { ok, value } = yield call(reader, op, ...args);
    if (!ok) return null;
    let result = null;
    try {
      if (isObject(value)) result = extract(value);
    } catch {
      // A getter threw. What it threw may say anything, so it goes no further.
    }
    if (result !== null) return result;
    reportStoreError(op, "invalid_result");
    dropFront(op, targetOf(args));
    return null;
  }

  /**
   * The stored entries of the reader's page that this cache may use, or null when
   * the store failed. A store may leave out those this reader does not select,
   * unless `allVariants` asks for them.
   */
  function* readVariants(reader, { allVariants = false } = {}) {
    const { canonicalUrl, pathname } = reader;
    const varyValues = allVariants ? undefined : reader.varyValues;
    const found = yield* callFor(reader, extractFound, "getUrl", canonicalUrl, { scope, pathname, varyValues, nowMs: clock() });
    if (!found) return null;
    counters.evicted += found.evicted;
    if (isPrivateStore) return found;
    const { token, fromFront } = found;
    const entries = found.entries.map(stored => {
      const entry = validateStoredEntry(stored, config, canonicalUrl);
      if (entry && preloadedEntries.has(stored)) preloadedEntries.add(entry); // still the same page, whatever the check made of it
      return entry;
    }).filter(Boolean);
    if (entries.length < found.entries.length) reportStoreError("getUrl", "invalid_entry");
    return { entries, token, fromFront };
  }

  /** Delete this exact entry. False when it is already gone or replaced, null when the store failed. */
  function* removeEntry(reader, { canonicalUrl, variantKey, lineageId, order }) {
    if (!can("deleteEntry")) return false;
    const { ok, value } = yield call(reader, "deleteEntry", canonicalUrl, variantKey, { scope, lineageId, order });
    return ok ? value === true : null;
  }

  const fits = entry => entry.sizeBytes <= maxEntryBytes && entry.sizeBytes <= maxBytes;

  // --- Fences --------------------------------------------------------------
  //
  // When a shared store does not take a purge, it still holds pages that this
  // instance knows to be out of date. A fence remembers that: nothing is read from
  // or written to the store for those URLs until the purge has been made up for.
  //
  // Only a purge that the store has confirmed lifts a fence, never the time: other
  // instances may have another clock or longer limits, so nothing here tells when
  // the old pages expire, and they still need the purge. A memory store cannot
  // fail, so it never needs a fence.

  const makeFence = pathname => ({
    seq: ++fenceSeq, // a purge undoes only the fences from before it began
    pathname,
    purge: null, // the attempt to make up for the purge, while one is under way
  });

  /** When there are too many, one fence for everything replaces them. None is ever just dropped. */
  function addFence(fences, key, pathname) {
    fences.delete(key);
    if (fences.size < MAX_FENCES) {
      fences.set(key, makeFence(pathname));
      return;
    }
    globalFence = makeFence(null);
    fences.clear();
  }

  /** The store did not take this purge. Keep its old pages from being used here. */
  function fenceOff(op, target, pathname = null) {
    if (sync) return;
    if (op === "clear") globalFence = makeFence(null);
    else if (op === "invalidatePath") addFence(pathFences, target, target);
    else addFence(urlFences, target, pathname);
    dropFront(op, target);
  }

  /**
   * The same for one page. Fetches of it already under way here, except
   * `exceptFlight`, must not store it either: the store cannot tell them that they
   * are out of date.
   */
  function fenceUrl({ canonicalUrl, pathname }, exceptFlight = null) {
    detachUrl(canonicalUrl, exceptFlight);
    fenceOff("invalidateUrl", canonicalUrl, pathname);
  }

  /** The store took this purge: remove the fences it makes up for, those up to `seq`. */
  function liftFences(op, target, seq) {
    const liftWhere = (fences, matches) => {
      for (const [key, fence] of fences) if (fence.seq <= seq && matches(key, fence)) fences.delete(key);
    };
    if (op === "clear") {
      if (globalFence && globalFence.seq <= seq) globalFence = null;
      liftWhere(pathFences, () => true);
      liftWhere(urlFences, () => true);
    } else if (op === "invalidatePath") {
      liftWhere(pathFences, key => key === target);
      liftWhere(urlFences, (_, { pathname }) => pathname === target);
    } else if (urlFences.get(target)?.seq <= seq) urlFences.delete(target);
  }

  const fenceFor = (op, target) =>
    (op === "clear" ? globalFence : (op === "invalidatePath" ? pathFences : urlFences).get(target)) ?? null;

  /** True when what the store holds of this page may be out of date. */
  const isFenced = ({ canonicalUrl, pathname }) =>
    Boolean(globalFence || pathFences.has(pathname) || urlFences.has(canonicalUrl));

  /**
   * Purge again what a fence is about. Requests that need it at the same time share
   * one attempt, which has a budget of its own, and each waits within its own.
   */
  async function repeatPurge(budget, fence, op, target, ...args) {
    if (isSpent(budget)) return false;
    if (!fence.purge) {
      const own = createBudget();
      fence.purge = attempt(op, args, own).then(({ ok, value }) => {
        fence.purge = null;
        if (ok) {
          counters.invalidated += countOf(value);
          liftFences(op, target, fence.seq);
        }
        return { ok, timedOut: own.timedOut };
      });
    }
    const outcome = await waitWithin(budget, () => fence.purge);
    if (outcome === TIMED_OUT) return false;
    if (outcome.timedOut) budget.timedOut = true;
    return outcome.ok;
  }

  /**
   * Make up for the purges of this page that the store has missed, before it is
   * used. `fenced` when it still does not take them: then it must not be used for
   * this request. `purged` when it now has.
   */
  function* reconcileFences(reader) {
    reader.purgeFailed = false;
    let purged = false;
    if (sync || !(globalFence || pathFences.size > 0 || urlFences.size > 0)) return { fenced: false, purged };
    const { canonicalUrl, pathname } = reader;
    // The widest first: it makes up for the others too.
    for (const [op, target, ...args] of [
      ["clear", null, { scope }],
      ["invalidatePath", pathname, pathname, { scope }],
      ["invalidateUrl", canonicalUrl, canonicalUrl, { scope, pathname }],
    ]) {
      const fence = fenceFor(op, target);
      if (!fence) continue;
      if (yield repeatPurge(reader.budget, fence, op, target, ...args)) purged = true;
      else {
        reader.purgeFailed = true;
        return { fenced: true, purged };
      }
    }
    return { fenced: false, purged };
  }

  // --- Fetches under way ---------------------------------------------------

  /**
   * A tracked fetch is told when it is invalidated. One beyond the ceiling is not,
   * so any invalidation of its URL, or of another URL with the same counter, since
   * it started counts as its own.
   */
  const isFlightInvalidated = flight =>
    flight.invalidated ||
    (!flight.tracked && (flight.startClearEpoch !== clearEpoch || flight.startUrlEpoch !== urlEpochs[flight.bucket]));

  /** Invalidate the untracked fetches of a URL, except `exceptFlight`. */
  function bumpUrlEpoch(canonicalUrl, exceptFlight = null) {
    if (untrackedCount === 0) return;
    const keepsFlight = exceptFlight !== null && !isFlightInvalidated(exceptFlight);
    const bucket = urlBucket(canonicalUrl);
    urlEpochs[bucket] = (urlEpochs[bucket] + 1) >>> 0;
    if (keepsFlight) exceptFlight.startUrlEpoch = urlEpochs[exceptFlight.bucket];
  }

  /** The fetches that can be told apart: the tracked ones, and any other that has waiters to release. */
  const knownFlights = () => new Set([...tracked, ...inflight.values()]);

  /** Let nobody wait for this fetch any longer. */
  function release(flight) {
    if (flight.key !== null && inflight.get(flight.key) === flight) inflight.delete(flight.key);
    flight.settle(null);
  }

  /** Stop a fetch from storing or sharing, and release its waiters. */
  function detach(flight) {
    flight.invalidated = true;
    release(flight);
  }

  function detachWhere(matches, exceptFlight = null) {
    for (const flight of [...knownFlights(), ...uncached]) if (flight !== exceptFlight && matches(flight)) detach(flight);
  }

  /**
   * Stop the fetches of a URL already under way here from storing or sharing, except
   * `exceptFlight`. An answer names the `epoch` of its own fetch: it says nothing
   * about a fetch that began after a later purge. A purge that was asked for names none.
   */
  function detachUrl(canonicalUrl, exceptFlight = null, epoch = null) {
    bumpUrlEpoch(canonicalUrl, exceptFlight);
    detachWhere(flight => flight.canonicalUrl === canonicalUrl && !isPurgedBetween(epoch, flight.epoch), exceptFlight);
  }

  // --- What an answer outdates ---------------------------------------------

  /**
   * The token that shows what came after a purge since this fetch began, or null when there was none. The store cannot
   * always tell: it may take purges of many other pages for one of this. A cache with a store of its own can, because
   * it stops its fetches at every purge of their page.
   */
  const sinceOf = (flight, token) => (isPrivateStore && flight?.tracked && !flight.invalidated ? null : token);

  /**
   * Drop a page's entries, and stop fetches of it already under way, except
   * `exceptFlight`. With the `token` of the fetch that brought the reason, what
   * was fetched and stored after a later purge stays.
   */
  function* invalidateUrl(reader, exceptFlight = null, token = null) {
    const { canonicalUrl, pathname } = reader;
    const since = isFenced(reader) ? null : sinceOf(exceptFlight, token); // a page that is fenced off is due to be purged in any case
    detachUrl(canonicalUrl, exceptFlight, epochOf(since));
    const startSeq = fenceSeq;
    // Do not ask again when the store has just refused this purge to the same request.
    const { ok, value } = reader.purgeFailed ? { ok: false } : yield call(reader, "invalidateUrl", canonicalUrl,
      { scope, pathname, ...(since !== null && { token: since }) });
    if (ok) {
      counters.invalidated += countOf(value);
      liftFences("invalidateUrl", canonicalUrl, startSeq);
    } else {
      reader.purgeFailed = true;
      fenceUrl(reader, exceptFlight);
    }
  }

  /**
   * Drop the stored entries that upstream fetch `order` has shown to be out of
   * date, and keep older fetches in any instance from storing such ones. When the
   * page was purged since `token`, nothing older is left and the store ignores it.
   */
  function* supersedeStored(reader, { varySignature, variantKey, etag, order, token }, exceptFlight = null) {
    const { canonicalUrl, pathname } = reader;
    if (can("supersede")) {
      const result = yield* callFor(reader, extractSuperseded, "supersede", canonicalUrl,
        { scope, pathname, varySignature, variantKey, etag, order, token });
      if (result) counters.invalidated += result.invalidated;
      else fenceUrl(reader, exceptFlight);
      return;
    }
    const found = yield* readVariants(reader, { allVariants: true });
    if (!found) {
      fenceUrl(reader, exceptFlight);
      return;
    }
    if (isOtherSeed(epochOf(token), epochOf(found.token))) return; // all of it was stored since
    const outdated = found.entries.filter(e => e.order < order &&
      (e.varySignature !== varySignature || (e.variantKey === variantKey && (etag === null || e.etag !== etag))));
    if (outdated.length === 0) return;
    if (!can("deleteEntry")) {
      yield* invalidateUrl(reader, exceptFlight);
      return;
    }
    for (const entry of outdated) {
      const removed = yield* removeEntry(reader, entry);
      if (removed === null) {
        fenceUrl(reader, exceptFlight);
        return;
      }
      if (removed) counters.invalidated++;
    }
  }

  /**
   * Upstream fetch `order` brought this reader a public 200 with `vary` and `etag`,
   * and it is not stored. Drop what it shows to be out of date: older entries and
   * fetches of the same variant, and those selected by another `Vary`. Whatever is
   * newer stays, as do other variants and pages with the same ETag. A null `etag`
   * confirms nothing, not even a page that has none either. `token` is what the
   * store gave the fetch along with its order.
   */
  function* supersede({ vary, etag }, reader, order, exceptFlight = null, token = null) {
    if (order === null) { // the store could not say which fetches are older
      yield* invalidateUrl(reader, exceptFlight, token);
      return;
    }
    const { canonicalUrl } = reader;
    const { varySignature, splitting, variantKey } = vary;
    const confirms = entry => etag !== null && entry.etag === etag;
    const epoch = epochOf(token);
    for (const flight of knownFlights()) {
      if (flight === exceptFlight || flight.canonicalUrl !== canonicalUrl) continue;
      if (isPurgedBetween(epoch, flight.epoch) || flight.order > order) continue;
      const { entry } = flight; // the page it revalidates, if any
      const sameVariant = variantOf(flight.reader, splitting) === variantOf(reader, splitting);
      if (entry ? entry.varySignature !== varySignature || (sameVariant && !confirms(entry)) : sameVariant) detach(flight);
      else {
        // It may go on, but could still bring an older 200: see isOvertaken().
        flight.newerVarySignature = varySignature;
        if (sameVariant) flight.confirmed = true;
      }
    }
    bumpUrlEpoch(canonicalUrl, exceptFlight); // untracked fetches have no known order or variant
    yield* supersedeStored(reader, { varySignature, variantKey, etag, order, token }, exceptFlight);
  }

  /** True when a newer answer, seen by supersede(), contradicts the full page this fetch brought. */
  const isOvertaken = (flight, { vary, freshness }) =>
    (flight.newerVarySignature !== null && flight.newerVarySignature !== vary.varySignature) ||
    (flight.confirmed && flight.entry.etag !== freshness.etag);

  // --- Lookups ---------------------------------------------------------------

  /**
   * The entry to serve (`fresh`) or to revalidate, or null to fetch in full. An
   * expired entry that cannot be revalidated is evicted. A fresh one is not: that
   * one reader refuses it does not end its lifetime for the others.
   *
   * `usable` is false when the store failed; `isKnown` says that it holds the page
   * in some variant.
   */
  function* lookup(reader) {
    const nothing = { entry: null, fresh: false, fromFront: false, token: null, usable: true, isKnown: false };
    const { fenced, purged } = yield* reconcileFences(reader);
    if (fenced) return { ...nothing, usable: false };
    if (purged && can("beginFetch")) return nothing;
    const found = yield* readVariants(reader);
    if (!found) return { ...nothing, usable: false };
    const { entries, token, fromFront } = found;
    // Without beginFetch(), only this token can show a purge by another instance.
    if (purged || (!sync && isFenced(reader))) return { ...nothing, token };
    const result = { entry: null, fresh: false, fromFront, token, usable: true, isKnown: entries.length > 0 };
    const entry = entries.find(e => selects(e, reader));
    if (!entry) return result;
    const nowMs = clock();
    if (satisfiesRequest(entry, reader, nowMs)) return { ...result, entry, fresh: true };
    if (entry.etag !== null && nowMs <= entry.staleUntilMs) return { ...result, entry };
    if (isStoredEntryExpired(entry, nowMs) && (yield* removeEntry(reader, entry))) counters.evicted++;
    return result;
  }

  /** True when the page a fetch shared may still be used by a reader who waited for it. */
  function isStillStored(shared, flight) {
    if (flight.invalidated || flight.purgesAtEnd !== purges || (!sync && isFenced(shared))) return false;
    // In another store it was at the end of the fetch, which is only just over.
    return sync === null || sync.getUrlSync(shared.canonicalUrl, { scope, nowMs: NaN }).entries
      .some(e => e.key === shared.key && e.lineageId === shared.lineageId && e.order === shared.order);
  }

  // --- Responses -------------------------------------------------------------

  function replay(entry, cacheStatus, { coalesced = false, preloaded = false } = {}) {
    const headers = new Headers(entry.replayHeaders);
    headers.set("cache-control", "private, no-store");
    // The page may have been stored without `markdown`, and so without Accept.
    headers.set("vary", config.markdown ? ensureVaryAccept(entry.compactVary) : entry.compactVary);
    return {
      response: new Response(entry.bodyBytes, { status: 200, statusText: "OK", headers }),
      rewritten: true,
      cacheStatus,
      decision: null,
      htmlBytesBefore: entry.htmlBytesBefore,
      htmlBytesAfter: entry.htmlBytesAfter,
      deliveredActions: entry.deliveredActions ?? EMPTY_DELIVERED_ACTIONS,
      coalesced,
      preloaded,
    };
  }

  function hit(entry, fromFront = false, coalesced = false) {
    sync?.touchSync(entry.canonicalUrl, entry.variantKey, { scope });
    counters.hits++;
    if (fromFront) counters.frontHits++;
    return replay(entry, "hit", { coalesced });
  }

  /**
   * The format of a page from the transform, or null when it is neither HTML nor
   * Markdown. An undeclared one is HTML, unless this cache was told what it holds.
   */
  const formatOf = headers =>
    (config.representation === null && !headers.has("content-type") ? "html" : representationOfType(headers.get("content-type")));

  /**
   * What the transform returned, each property read once. `deliveredActions` is null
   * when they are not valid: the reader gets the page all the same, but storing it
   * would repeat the mistake.
   */
  function readTransformed(result) {
    const { response, rewritten, decision = null } = result;
    let deliveredActions = EMPTY_DELIVERED_ACTIONS;
    if (rewritten === true) { // any other page is the origin's own
      try {
        const given = result.deliveredActions;
        if (given !== undefined) deliveredActions = normalizeDeliveredActions(given, formatOf(response.headers));
      } catch {
        deliveredActions = null;
      }
    }
    return { response, rewritten, decision, deliveredActions };
  }

  function passOn({ response, rewritten, decision, deliveredActions }, cacheStatus) {
    const size = value => (rewritten && Number.isSafeInteger(value) ? value : null);
    return {
      response,
      rewritten,
      cacheStatus,
      decision,
      htmlBytesBefore: size(decision?.bytesBefore),
      htmlBytesAfter: size(decision?.bytesAfter),
      deliveredActions: deliveredActions ?? EMPTY_DELIVERED_ACTIONS,
      coalesced: false,
      preloaded: false,
    };
  }

  /** The answer to a 304 nobody asked for: there is no page to give the reader. */
  function unexpected304(response, cacheStatus) {
    cancelQuietly(response.body);
    const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" };
    return passOn(readTransformed({
      response: new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway", headers }),
      rewritten: false,
    }), cacheStatus);
  }

  // --- Serving ---------------------------------------------------------------

  /**
   * An order for a store that gives none: by this instance's clock, so that
   * instances roughly agree, or by the host's when that is unusable.
   */
  function nextOwnOrder() {
    const nowMs = clock();
    const microseconds = Math.floor((Number.isNaN(nowMs) ? Date.now() : nowMs) * 1000);
    lastOwnOrder = Math.max(lastOwnOrder + 1, isCount(microseconds) ? microseconds : 0);
    return lastOwnOrder;
  }

  /**
   * The place of the next upstream fetch in the store's order, and the token that
   * will show whether the page was purged since. Both are null when the store
   * failed: then the answer must not be stored. `startToken` is the same token, but
   * null when it may be older than the fetch and so cannot tell what came after it.
   * The cache's own memory gives only the latter.
   */
  function* beginFetch(reader, { usable, token }) {
    const failed = { token: null, startToken: null, order: null };
    if (!usable || (yield* reconcileFences(reader)).fenced) return failed;
    if (!can("beginFetch")) return { token, startToken: null, order: nextOwnOrder() };
    const { canonicalUrl, pathname } = reader;
    const begun = yield* callFor(reader, extractBegun, "beginFetch", canonicalUrl, { scope, pathname });
    if (!begun) return failed;
    // Only this cache purges its own store, and it stops its fetches of that very page itself. The store
    // may take a purge of another page for one of this, so it is not asked before a page is stored. What
    // an answer from before a purge may still remove does take the token.
    return isPrivateStore ? { ...begun, token: null, startToken: begun.token } : { ...begun, startToken: begun.token };
  }

  /**
   * Fetch from upstream. `known` is what lookup() found out about the store.
   * Until its place in the order is known, the fetch counts as newer than any other.
   */
  function* send(reader, fetchUpstream, ifNoneMatch, acceptEncoding, known, flight = null) {
    if (flight) Object.assign(flight, { order: Infinity, epoch: null, confirmed: false, newerVarySignature: null });
    const { token, startToken, order } = yield* beginFetch(reader, known);
    if (flight && order !== null) Object.assign(flight, { order, epoch: epochOf(startToken) });
    else if (flight) release(flight); // it cannot share what it cannot store
    const requestTimeMs = clock();
    const response = yield fetchUpstream({ ifNoneMatch, acceptEncoding });
    if (order === null) {
      // This reader now has an answer the store will not know about. Whatever it
      // holds may be older, and must not be served here after it.
      fenceUrl(reader, flight);
    }
    return { response, requestTimeMs, responseTimeMs: clock(), token, startToken, order };
  }

  /**
   * Answer a public "no-store" or "conditional" request from upstream alone, and
   * forget the stored page when the answer shows that it is no longer valid.
   */
  function* serveUncached(reader, fetchUpstream, transform) {
    counters.bypassed++;
    if (!isPrivateStore || uncached.size >= maxTracked) return yield* passThrough(reader, null, fetchUpstream, transform);
    const flight = {
      reader, canonicalUrl: reader.canonicalUrl, pathname: reader.pathname, key: null, settle() {}, tracked: true, invalidated: false,
    };
    uncached.add(flight);
    try {
      return yield* passThrough(reader, flight, fetchUpstream, transform);
    } finally {
      uncached.delete(flight);
    }
  }

  /** The same for one request. `flight` tells whether the page was purged meanwhile, null when that is left to the token. */
  function* passThrough(reader, flight, fetchUpstream, transform) {
    const upstream = yield* send(reader, fetchUpstream, null, null, { usable: true, token: null }, flight);
    const { response, order, startToken } = upstream;
    const status = statusOf(response);
    if (status === 304 && reader.mode === "no-store") {
      yield* invalidateUrl(reader, flight, startToken);
      return unexpected304(response, "bypass");
    }
    // A 304 or 412 is about the reader's own condition, not about the page.
    if (reader.mode === "conditional" && (status === 304 || status === 412)) {
      yield* applyConditionalAnswer(reader, flight, response.headers, order, sinceOf(flight, startToken));
      return passOn(readTransformed(yield transform(response)), "bypass");
    }
    const storable = inspectUpstreamResponse(upstream, reader, config); // before transform can consume or change it
    // Also before transform, which may throw. A fetch sent earlier may still bring
    // an older page, and nothing stored here would tell it so.
    if (storable) yield* supersede({ vary: storable.vary, etag: storable.freshness.etag }, reader, order, flight, startToken);
    else yield* invalidateUrl(reader, flight, startToken);
    const result = readTransformed(yield transform(response));
    if (storable && !result.rewritten) yield* invalidateUrl(reader, flight, startToken);
    return passOn(result, "bypass");
  }

  /** Drop what the headers of a 304 or 412 to the reader's own condition contradict. */
  function* applyConditionalAnswer(reader, flight, headers, order, token) {
    // A page that is fenced off is due to be purged, whatever these headers say.
    if (revokesUrl(headers, reader, [], config) || order === null || isFenced(reader)) {
      yield* invalidateUrl(reader, flight, token);
      return;
    }
    // Only these two headers are compared with what is stored, `Vary` with every variant.
    if (!headers.has("vary") && !headers.has("etag")) return;
    const found = yield* readVariants(reader, { allVariants: headers.has("vary") });
    if (!found) { // what is stored cannot be compared
      fenceUrl(reader);
      return;
    }
    const variants = found.entries;
    if (revokesUrl(headers, reader, variants, config)) {
      yield* invalidateUrl(reader, flight, token);
      return;
    }
    const outdated = outdatedVariants(headers, reader, variants);
    if (outdated.length === 0) return;
    // Stop the fetches under way here for the same variants, and leave the others alone.
    bumpUrlEpoch(reader.canonicalUrl);
    const epoch = epochOf(token);
    detachWhere(other => !isPurgedBetween(epoch, other.epoch) && outdated.some(entry => selects(entry, other.reader)), flight);
    for (const { varySignature, variantKey } of outdated) {
      yield* supersedeStored(reader, { varySignature, variantKey, etag: null, order, token });
    }
  }

  /**
   * Store `renewed`, which a 304 made from `entry`, unless the stored page is
   * another one by now. Returns the `entry` to serve, or null when the 304 confirms
   * a body that must not be served any more. `fromPreload` is true for the one 304
   * that replaced an imported page by a confirmed one.
   *
   * Another request's 304 may have renewed the page meanwhile. The later request
   * wins: an older 304 changes nothing, a newer one adds its headers. Renewals from
   * here take turns, so only those of other instances can get in between.
   */
  function* storeRenewed(entry, renewed, upstream, reader, flight) {
    const previous = renewals.get(entry.key);
    const turn = { failed: false, timedOut: false };
    turn.promise = new Promise(resolve => { turn.end = resolve; });
    renewals.set(entry.key, turn);
    try {
      yield previous?.promise;
      // Do not wait for the timeout again when the store has just failed.
      turn.failed = previous?.failed ?? false;
      if (turn.failed && previous.timedOut) reader.budget.timedOut = true;
      return turn.failed || isFlightInvalidated(flight) ? null : yield* tryRenewals(entry, renewed, upstream, reader, flight, turn);
    } finally {
      if (renewals.get(entry.key) === turn) renewals.delete(entry.key);
      turn.timedOut = reader.budget.timedOut;
      turn.end();
    }
  }

  function* tryRenewals(entry, renewed, upstream, reader, flight, turn) {
    let base = entry;
    let next = renewed;
    for (let retries = 0; next !== null; retries++) {
      const result = yield* renewStored(base, next, upstream, reader);
      turn.failed = result === null;
      if (!result || isFlightInvalidated(flight)) return null;
      counters.evicted += result.evicted ?? 0;
      if (result.stored) return { entry: next, fromPreload: retries === 0 && preloadedEntries.delete(entry) };
      if (result.reason === "too_large") break;
      if (result.reason !== "newer_same_lineage" && result.reason !== "concurrent_same_lineage") return null;

      const current = isPrivateStore ? result.entry : validateStoredEntry(result.entry, config, reader.canonicalUrl);
      const isSameLineage = current && current.lineageId === entry.lineageId && current.etag === entry.etag &&
        current.variantKey === entry.variantKey && selects(current, reader);
      if (!isSameLineage) {
        reportStoreError("renew", "invalid_entry");
        return null;
      }
      if (result.reason === "newer_same_lineage") return { entry: current, fromPreload: false };
      if (retries === MAX_RENEW_RETRIES) return null;
      base = current;
      next = renewEntryRecord(current, upstream, reader, config);
    }
    yield* invalidateUrl(reader, flight, upstream.startToken); // the combined headers are too large
    return null;
  }

  /** One attempt to replace `base` by `renewed`. A store without `renew` is asked and written in two steps. */
  function* renewStored(base, renewed, { token, order }, reader) {
    const { canonicalUrl, pathname, varyValues } = reader;
    if (can("renew")) {
      return yield* callFor(reader, extractWritten, "renew", renewed, {
        scope, token, maxEntryBytes, maxVariantsPerUrl,
        expectedLineageId: base.lineageId, expectedEtag: base.etag, expectedVarySignature: base.varySignature, baseOrder: base.order,
      });
    }
    const found = yield* callFor(reader, extractFound, "getUrl", canonicalUrl, { scope, pathname, varyValues, nowMs: clock() });
    if (!found) return null;
    const current = found.entries.map(e => validateStoredEntry(e, config, canonicalUrl)).find(e => e?.variantKey === base.variantKey);
    if (!current || current.lineageId !== base.lineageId || current.etag !== base.etag) return { stored: false, reason: "lineage_mismatch" };
    if (current.order > order) return { stored: false, reason: "newer_same_lineage", entry: current };
    if (current.order > base.order) return { stored: false, reason: "concurrent_same_lineage", entry: current };
    return yield* callFor(reader, extractWritten, "put", renewed, { scope, token, maxEntryBytes, maxVariantsPerUrl });
  }

  /**
   * Fetch, or revalidate the entry lookup() found, and store the outcome when
   * allowed. With a coalescing key, matching requests may wait for the stored
   * entry meanwhile.
   */
  function* serveFromUpstream(reader, known, key, fetchUpstream, transform) {
    let { entry } = known;
    const bucket = urlBucket(reader.canonicalUrl);
    const flight = {
      reader, canonicalUrl: reader.canonicalUrl, pathname: reader.pathname, key, waiters: 0, invalidated: false, purgesAtEnd: 0,
      entry, // the page it revalidates; null for a full fetch
      tracked: tracked.size < maxTracked, bucket, startClearEpoch: clearEpoch, startUrlEpoch: urlEpochs[bucket],
      // About its latest upstream fetch, set by send(). The last two change when supersede() lets it go on.
      order: Infinity, epoch: null, confirmed: false, newerVarySignature: null,
    };
    flight.promise = new Promise(resolve => { flight.settle = resolve; }); // never rejects
    if (flight.tracked) tracked.add(flight);
    else untrackedCount++;
    if (key !== null) inflight.set(key, flight);
    let shared = null;
    let answer = null; // what the full response said about the stored pages, once there is one

    try {
      let upstream = yield* send(reader, fetchUpstream, entry ? entry.etag : null, reader.acceptEncoding, known, flight);
      if (entry && statusOf(upstream.response) === 304) {
        const renewed = renewEntryRecord(entry, upstream, reader, config);
        cancelQuietly(upstream.response.body);
        if (!renewed) {
          // Without a usable clock this says nothing about the page, so the full answer decides. Neither
          // does it when a purge or a newer answer has overtaken the request, unless the page is not public.
          // Only when that is certain: an untracked fetch may be taken for purged because of another page.
          if (isTimed(upstream) && (!flight.invalidated || revokesUrl(upstream.response.headers, reader, [], config))) {
            yield* invalidateUrl(reader, flight, upstream.startToken);
          }
        } else if (!isFlightInvalidated(flight) && upstream.order !== null) {
          const latest = yield* storeRenewed(entry, renewed, upstream, reader, flight);
          if (latest) {
            counters.revalidated++;
            shared = latest.entry;
            return replay(latest.entry, "revalidated", { preloaded: latest.fromPreload });
          }
        }
        // Otherwise the page was purged, evicted or replaced while the origin
        // answered, or the store cannot tell: the 304 confirms an old body that
        // must not be served.
        entry = null;
        flight.entry = null;
        // Once. After a purge the flight stays invalidated, so this is served but not stored.
        upstream = yield* send(reader, fetchUpstream, null, reader.acceptEncoding, known, flight);
      }

      counters.misses++;
      if (statusOf(upstream.response) === 304) {
        yield* invalidateUrl(reader, flight, upstream.startToken);
        return unexpected304(upstream.response, "miss");
      }
      const storable = inspectUpstreamResponse(upstream, reader, config); // before transform can consume or change it
      answer = { storable, order: upstream.order, startToken: upstream.startToken };
      const result = readTransformed(yield transform(upstream.response));
      if (!storable || !result.rewritten || hasNonReplayablePolicy(result.response.headers)) {
        // The page is not (or no longer) a public compact page: forget every variant.
        yield* invalidateUrl(reader, flight, upstream.startToken);
        return passOn(result, "miss");
      }
      if (formatOf(result.response.headers) !== heldRepresentation(config)) {
        // Another format than this cache holds is not stored. What it holds of the same version stays; an older version goes.
        yield* supersede({ vary: storable.vary, etag: storable.freshness.etag }, reader, upstream.order, flight, upstream.startToken);
        return passOn(result, "miss");
      }
      if (result.deliveredActions === null) {
        // Nothing can be repeated of a page that misstates its actions, and the stored one has others, also under the same ETag.
        yield* supersede({ vary: storable.vary, etag: null }, reader, upstream.order, flight, upstream.startToken);
        return passOn(result, "miss");
      }
      const { freshness, vary, cdnHeaders } = storable;
      if (upstream.order === null) {
        // Not stored, because the store failed. What it is known to hold is outdated all the same.
        if (known.isKnown && (known.entry === null || known.entry.etag !== freshness.etag)) yield* invalidateUrl(reader, flight);
        return passOn(result, "miss");
      }
      if (!storable.timed) {
        yield* supersede({ vary, etag: freshness.etag }, reader, upstream.order, flight, upstream.startToken);
        return passOn(result, "miss");
      }
      const bodyBytes = yield readBody(result.response, maxEntryBytes);
      const bytesBefore = result.decision?.bytesBefore;
      const page = bodyBytes && createEntryRecord({
        canonicalUrl: reader.canonicalUrl,
        pathname: reader.pathname,
        varySignature: vary.varySignature,
        variantKey: vary.variantKey,
        splitting: vary.splitting,
        absent: vary.absent,
        variant: variantOf(reader, vary.splitting),
        ...freshness,
        cdnHeaders,
        order: upstream.order,
        lineageId: newLineageId(),
        bodyBytes,
        replayHeaders: captureReplayHeaders(result.response.headers, config),
        compactVary: ensureVaryUserAgent(result.response.headers.get("vary")),
        htmlBytesBefore: isCount(bytesBefore) ? bytesBefore : null,
        representation: config.representation ?? undefined,
        deliveredActions: result.deliveredActions,
      }, config);
      const keepable = page && fits(page);
      // Unlike a purged fetch, one that a newer answer contradicts still shows what is out of date.
      const overtaken = keepable && !isFlightInvalidated(flight) && isOvertaken(flight, storable);
      if (overtaken) detach(flight);
      const outcome = keepable && !isFlightInvalidated(flight)
        ? yield* callFor(reader, extractWritten, "put", page, { scope, token: upstream.token, maxVariantsPerUrl, maxEntryBytes })
        : { stored: false, reason: keepable ? "invalidated" : "too_large" };
      if (outcome?.stored) {
        counters.stored++;
        if (entry) counters.revalidationReplaced++;
        counters.evicted += outcome.evicted;
        counters.invalidated += outcome.invalidated;
        if (outcome.invalidated > 0) {
          // The page varies by something else now, and older fetches do not know. A newer one may still replace it.
          bumpUrlEpoch(reader.canonicalUrl, flight);
          detachWhere(other => other.canonicalUrl === reader.canonicalUrl && other.order < upstream.order, flight);
        }
        if (!isFlightInvalidated(flight)) shared = page;
      } else if (overtaken || outcome?.reason === "too_large" || outcome?.reason === "invalid_entry" || (!outcome && known.isKnown)) {
        // Too large to keep, overtaken, of a version the store does not know, or refused by a
        // failing store. The versions it replaces are outdated all the same, whether stored or still on their way, and whatever their ETag. After
        // a purge there are none: what is stored by then is newer than this answer.
        yield* supersede({ vary, etag: null }, reader, upstream.order, flight, upstream.startToken);
      } else if (!outcome) fenceUrl(reader, flight); // an older page may still arrive in the store, which has not seen this one
      return passOn(result, "miss");
    } catch (error) {
      // Never keep a page the origin contradicted, or an expired one it failed to
      // confirm. Without an answer, a page that is still fresh stays for other readers.
      if (answer?.storable) {
        const { vary, freshness } = answer.storable;
        yield* supersede({ vary, etag: freshness.etag }, reader, answer.order, flight, answer.startToken);
      } else if (answer) yield* invalidateUrl(reader, flight, answer.startToken);
      if (entry && isStoredEntryStale(entry, clock())) {
        const removed = yield* removeEntry(reader, entry);
        if (removed) counters.invalidated++;
        else if (removed === null) fenceUrl(reader, flight);
      }
      throw error;
    } finally {
      if (flight.tracked) tracked.delete(flight);
      else untrackedCount--;
      if (inflight.get(key) === flight) inflight.delete(key);
      flight.purgesAtEnd = purges;
      flight.settle(isFlightInvalidated(flight) ? null : shared);
    }
  }

  function* resolveSteps({ request, canonicalUrl, fetchUpstream, transform }) {
    const reader = inspectRequest(request, canonicalUrl, config);
    if (!reader) {
      counters.bypassed++;
      return passOn(readTransformed(yield transform(yield fetchUpstream({ ifNoneMatch: null, acceptEncoding: null }))), "bypass");
    }
    reader.budget = createBudget();
    if (reader.mode !== "cache") return yield* serveUncached(reader, fetchUpstream, transform);
    let known = yield* lookup(reader);
    if (known.fresh) return hit(known.entry, known.fromFront);

    // A page that was never fresh cannot be shared, so nobody waits for it. An imported
    // one is only kept from being fresh until its first 304, which may be all it lacks.
    const { entry } = known;
    const canBeFresh = !entry || entry.freshUntilMs > entry.responseTimeMs || (config.maxTtlMs > 0 && preloadedEntries.has(entry));
    const shareable =
      config.coalesce && known.usable && !reader.forceValidate && reader.maxAgeMs === null && reader.minFreshMs === null && canBeFresh;
    let key = null;
    if (shareable) {
      key = `${reader.canonicalUrl}\0${entry ? entry.variantKey : `cold\0${reader.acceptEncoding ?? "raw"}\0${variantOf(reader, allowedVaryHeaders)}`}`;
      const leader = inflight.get(key);
      if (leader && leader.waiters < config.maxCoalescedWaiters) {
        leader.waiters++;
        const shared = yield leader.promise;
        // It has just waited for the store in vain: do not do so again.
        if (!shared && leader.reader.budget.timedOut) reader.budget.timedOut = true;
        // An invalidation since then would have removed it.
        if (shared && isStillStored(shared, leader) && selects(shared, reader) && satisfiesRequest(shared, reader, clock())) {
          counters.coalesced++;
          return hit(shared, false, true);
        }
        // Go alone from here: waiting again could go on forever.
        known = yield* lookup(reader);
        if (known.fresh) return hit(known.entry, known.fromFront);
        key = null;
      } else if (leader || inflight.size >= config.maxInflight) {
        key = null;
      }
    }
    return yield* serveFromUpstream(reader, known, key, fetchUpstream, transform);
  }

  /**
   * Answer one request: from the cache, after revalidation, or from upstream.
   * An error from `fetchUpstream` or `transform` is rethrown as is.
   *
   * `fetchUpstream` sends the reader's request, with `ifNoneMatch` as
   * If-None-Match and `acceptEncoding` as Accept-Encoding, each only when it is not
   * null. Both are null for a request the cache does not manage.
   *
   * `deliveredActions` are those the transform reported with this very page, also
   * when it comes from the cache: at most 8, each an endpoint path and the page's own
   * format. A page that reports anything else is served without them, and not stored.
   * `coalesced` is true for a hit that waited for another reader's fetch, and
   * `preloaded` for the one answer whose 304 first confirmed a page from importPreload().
   * @param {object} input
   * @param {Request} input.request the reader's request
   * @param {string} [input.canonicalUrl] the public page URL, when request.url is not it
   * @param {(init: { ifNoneMatch: string | null, acceptEncoding: string | null }) => Promise<Response>} input.fetchUpstream
   * @param {(response: Response) => Promise<{ response: Response, rewritten: boolean, decision?: object | null, deliveredActions?: { endpoint: string, format: "html" | "markdown" }[] }>} input.transform
   *   makes the final response; only a `rewritten` one is stored
   * @returns {Promise<{ response: Response, rewritten: boolean, cacheStatus: "hit" | "revalidated" | "miss" | "bypass", decision: object | null, htmlBytesBefore: number | null, htmlBytesAfter: number | null, deliveredActions: ReadonlyArray<Readonly<{ endpoint: string, format: "html" | "markdown" }>>, coalesced: boolean, preloaded: boolean }>}
   */
  const resolve = async input => drive(resolveSteps(input));

  // --- Purges ------------------------------------------------------------------

  /**
   * Run a purge that was asked for. No timeout and no fallback: the caller must
   * learn when it failed. This instance then keeps to it all the same.
   */
  function purge(op, ...args) {
    purges++;
    const count = value => {
      counters.invalidated += countOf(value);
      return value;
    };
    if (sync) return count(sync[`${op}Sync`](...args));
    const target = targetOf(args);
    const startSeq = fenceSeq;
    return new Promise(resolve => resolve(store[op](...args))).then(value => {
      liftFences(op, target, startSeq);
      return count(value);
    }, error => {
      fenceOff(op, target, args.at(-1).pathname);
      throw error;
    });
  }

  // --- Preload -------------------------------------------------------------------

  /** This cache's own memory. A shared store outlives an instance, and its other users could not tell what was imported. */
  function preloadStore() {
    if (sync === null) throw new TypeError("marque: cache preload is only supported on in-memory caches");
    // A store from another copy of this module may be older than preloading.
    if (typeof sync.preloadSync !== "function") throw new TypeError("marque: cache preload requires a compatible in-memory cache store");
    return sync;
  }

  /** The page exportPreload() was asked for. */
  function preloadPage(url) {
    try {
      return parsePreloadUrl(url);
    } catch {
      throw new TypeError("marque: cache exportPreload needs an exact http(s) URL without query or fragment");
    }
  }

  const cache = {
    resolve,
    /**
     * Forget one page (all variants; query and hash ignored). Returns how many
     * entries were deleted, as far as the store counts them.
     * @param {string | URL} url
     * @returns {number | Promise<number>}
     */
    invalidate(url) {
      const { origin, pathname } = new URL(url);
      detachUrl(origin + pathname);
      return purge("invalidateUrl", origin + pathname, { scope, pathname });
    },
    /**
     * Forget one path on every origin. Returns how many entries were deleted.
     * @param {string} pathname
     * @returns {number | Promise<number>}
     */
    invalidatePath(pathname) {
      if (untrackedCount > 0) clearEpoch++;
      detachWhere(flight => flight.pathname === pathname);
      return purge("invalidatePath", pathname, { scope });
    },
    /**
     * Forget everything in this cache's scope. Counters are kept.
     * @returns {void | Promise<void>}
     */
    clear() {
      if (untrackedCount > 0) clearEpoch++;
      detachWhere(() => true);
      const cleared = purge("clear", { scope });
      return sync ? undefined : cleared.then(() => undefined);
    },
    /**
     * The stored variants of one page as plain, frozen JSON for importPreload(), or
     * null when there is none that can be revalidated. In-memory caches only.
     * @param {string | URL} url the exact page, without query or fragment
     * @returns {Promise<object | null>}
     */
    async exportPreload(url) {
      const memory = preloadStore();
      const { canonicalUrl, origin } = preloadPage(url);
      const nowMs = clock();
      if (Number.isNaN(nowMs) || (config.allowedOrigins && !config.allowedOrigins.has(origin))) return null;
      const { entries, evicted } = memory.getUrlSync(canonicalUrl, { scope, nowMs });
      counters.evicted += evicted;
      return createPreloadArtifact(canonicalUrl, entries, config, nowMs);
    },
    /**
     * Add what exportPreload() returned for one page to this cache. None of it is
     * served before the origin has confirmed it with a 304. All of an artifact is
     * checked first, and one that is not valid changes nothing: that is no error, but
     * a `reason`. The checks show that it is well formed, not who wrote it, so import
     * only what you trust like your own code. In-memory caches only.
     * @param {unknown} artifact
     * @returns {Promise<Readonly<{ imported: number, skipped: number, reason: string | null }>>} `reason` is
     *   null when at least one variant was imported
     */
    async importPreload(artifact) {
      const memory = preloadStore();
      instanceId ??= randomHex(8); // here, so that a host without random numbers is not taken for a bad artifact
      const nowMs = clock();
      const answer = (imported, skipped, reason) => Object.freeze({ imported, skipped, reason });
      const { reason, records, expired } = readPreloadArtifact(artifact, config, nowMs, newLineageId);
      if (records.length === 0) return answer(0, expired, reason);
      const added = memory.preloadSync(records, { scope, maxVariantsPerUrl, maxEntryBytes, nowMs });
      counters.evicted += added.evicted;
      for (const entry of added.storedEntries) preloadedEntries.add(entry);
      return answer(added.imported, expired + added.skipped, added.imported > 0 ? null : added.reason ?? "outdated");
    },
    /** A snapshot of the counters since creation and the current size, null where the store does not tell it. */
    stats() {
      let size = null;
      try {
        const found = sync ? sync.statsSync(scope) : store.stats?.(scope);
        if (isThenable(found)) found.then(undefined, () => {});
        else if (isObject(found)) {
          const { entries, bytes, urls } = found;
          size = { entries, bytes, urls };
        }
      } catch {
        // Unknown, then.
      }
      const known = value => (isCount(value) ? value : null);
      return Object.freeze({
        entries: known(size?.entries), bytes: known(size?.bytes), urls: known(size?.urls), inflight: inflight.size, ...counters,
      });
    },
  };
  // Not enumerable, so that a changed copy of the cache is not taken for it.
  Object.defineProperty(cache, CACHE_BRAND, { value: true });
  return Object.freeze(cache);
}
