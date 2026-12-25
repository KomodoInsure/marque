// A bounded in-memory cache store: least recently used entries go first, and
// every purge also stops writes that were already on their way. Standard Web APIs
// only. One store can serve several caches; scopes never see or affect each other.
//
// It decides nothing about HTTP. createCompactHtmlCache() hands it entries that
// may be stored, and checks what it reads back.
import {
  DEFAULT_CACHE_OPTIONS, PATH_EPOCH_BUCKETS, URL_EPOCH_BUCKETS, hasBrand, isCacheStore, normalizeScope, randomHex, scopeKey, toEntryRecord, urlBucket,
} from "./policy.mjs";

/** Defaults for createMemoryCacheStore(). Sizes are bytes. */
export const DEFAULT_MEMORY_STORE_OPTIONS = Object.freeze({
  maxEntries: DEFAULT_CACHE_OPTIONS.maxEntries,
  maxBytes: DEFAULT_CACHE_OPTIONS.maxBytes,
  maxEntryBytes: DEFAULT_CACHE_OPTIONS.maxEntryBytes,
  maxVariantsPerUrl: DEFAULT_CACHE_OPTIONS.maxVariantsPerUrl,
});

/**
 * Internal: the synchronous form of every method, under the same name plus
 * "Sync". It lets a cache answer, and purge, without a single await.
 */
export const MEMORY_STORE_SYNC = Symbol.for("marque.memoryStoreSync.v1");
const MEMORY_STORE_BRAND = Symbol.for("marque.memoryCacheStore.v1");

const OPTION_RANGES = Object.freeze({
  maxEntries: [1, 10_000],
  maxBytes: [1024, Number.MAX_SAFE_INTEGER],
  maxEntryBytes: [256, Number.MAX_SAFE_INTEGER],
  maxVariantsPerUrl: [1, 32],
});
const OPTION_NAMES = new Set([...Object.keys(OPTION_RANGES), "namespace", "version", "now"]);

// Bookkeeping about pages that are not stored any more. Beyond these limits it
// becomes less exact, never less safe: a write may then be refused needlessly.
const MAX_EXACT_FLOORS = 1024;
const MAX_VARIANT_FLOORS = 32;
const MAX_SCOPES = 64;

const pathOf = canonicalUrl => { try { return new URL(canonicalUrl).pathname; } catch { return ""; } };
const isPlainObject = value =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function normalizeOptions(options) {
  if (!isPlainObject(options)) throw new TypeError("marque: memory store options must be a plain object");
  for (const name of Object.keys(options)) {
    if (!OPTION_NAMES.has(name)) throw new TypeError(`marque: unknown memory store option ${JSON.stringify(name)}`);
  }
  const limits = {};
  for (const [name, [min, max]] of Object.entries(OPTION_RANGES)) {
    const value = options[name] ?? DEFAULT_MEMORY_STORE_OPTIONS[name];
    if (options[name] === null || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new TypeError(`marque: memory store ${name} must be an integer from ${min} to ${max}`);
    }
    limits[name] = value;
  }
  if (options.maxEntryBytes === undefined) limits.maxEntryBytes = Math.min(limits.maxEntryBytes, limits.maxBytes);
  if (limits.maxEntryBytes > limits.maxBytes) throw new TypeError("marque: memory store maxEntryBytes must not exceed maxBytes");
  const { now = () => Date.now() } = options;
  if (typeof now !== "function") throw new TypeError("marque: memory store now must be a function");
  return { ...limits, now, defaultScope: normalizeScope({ namespace: options.namespace, version: options.version }) };
}

/**
 * The highest number raised for each key. The most recent keys are exact; older
 * ones share a fixed number of buckets, so a key may read too high, never too low.
 */
function createFloors(buckets) {
  const exact = new Map(); // least recently raised first
  const shared = new Float64Array(buckets);
  return {
    get: key => Math.max(exact.get(key) ?? 0, shared[urlBucket(key, buckets)]),
    raise(key, value) {
      const next = Math.max(exact.get(key) ?? 0, value);
      exact.delete(key);
      exact.set(key, next);
      if (exact.size <= MAX_EXACT_FLOORS) return;
      const [oldest, floor] = exact.entries().next().value;
      exact.delete(oldest);
      const bucket = urlBucket(oldest, buckets);
      shared[bucket] = Math.max(shared[bucket], floor);
    },
    reset() {
      exact.clear();
      shared.fill(0);
    },
  };
}

/**
 * What answers that are not, or no longer, stored have shown about each URL: a page
 * fetched before one, for the same variant or under another `Vary`, is out of date.
 * The most recent URLs are exact; for older ones any earlier fetch is refused.
 */
function createSupersedeFloors() {
  const byUrl = new Map(); // canonical URL -> what is known, least recently changed first
  const overflow = createFloors(URL_EPOCH_BUCKETS);
  return {
    raise(canonicalUrl, { varySignature, variantKey, etag, order }) {
      const known = byUrl.get(canonicalUrl) ?? { varySignature, order, otherOrder: 0, allOrder: 0, variants: new Map() };
      if (order < known.order) {
        if (varySignature !== known.varySignature) known.otherOrder = Math.max(known.otherOrder, order);
      } else {
        // Pages under any `Vary` but the newest one are outdated by its latest fetch,
        // pages under the newest one by the latest fetch that brought another.
        if (varySignature !== known.varySignature) known.otherOrder = known.order;
        known.varySignature = varySignature;
        known.order = order;
      }
      if (order >= (known.variants.get(variantKey)?.order ?? 0)) {
        known.variants.delete(variantKey);
        known.variants.set(variantKey, { order, etag });
      }
      if (known.variants.size > MAX_VARIANT_FLOORS) {
        const [oldest, floor] = known.variants.entries().next().value;
        known.variants.delete(oldest);
        known.allOrder = Math.max(known.allOrder, floor.order);
      }
      byUrl.delete(canonicalUrl);
      byUrl.set(canonicalUrl, known);
      if (byUrl.size > MAX_EXACT_FLOORS) {
        const [oldestUrl, { order: floor }] = byUrl.entries().next().value;
        byUrl.delete(oldestUrl);
        overflow.raise(oldestUrl, floor);
      }
    },
    /** True when the entry is older than an answer that outdates it. With `confirmedEtag`, an answer with that ETag does not. */
    refuses({ canonicalUrl, varySignature, variantKey, order }, confirmedEtag = null) {
      if (order < overflow.get(canonicalUrl)) return true;
      const known = byUrl.get(canonicalUrl);
      if (!known) return false;
      if (order < known.allOrder || order < (varySignature === known.varySignature ? known.otherOrder : known.order)) return true;
      const variant = known.variants.get(variantKey);
      return variant !== undefined && order < variant.order && (confirmedEtag === null || variant.etag !== confirmedEtag);
    },
    reset() {
      byUrl.clear();
      overflow.reset();
    },
  };
}

/**
 * True only for an object createMemoryCacheStore() returned, also that of another copy of this module.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isMemoryCacheStore(value) {
  return hasBrand(value, MEMORY_STORE_BRAND) && Object.hasOwn(value, MEMORY_STORE_SYNC) && isCacheStore(value);
}

/**
 * Create a store in this instance's memory. The limits hold for all scopes
 * together, except maxVariantsPerUrl.
 *
 * Every method takes the scope in its last argument, `{ scope: { namespace,
 * version } }`, and uses the store's own when there is none. All but `stats`
 * return promises. A `token` says what had been purged when a page was read or its
 * fetch began: pass it on unchanged.
 * @param {object} [options] limits as in DEFAULT_MEMORY_STORE_OPTIONS, plus:
 * @param {string} [options.namespace] scope for calls that name none
 * @param {string} [options.version] likewise
 * @param {() => number} [options.now] epoch milliseconds for calls that give no `nowMs`
 */
export function createMemoryCacheStore(options = {}) {
  const config = normalizeOptions(options);
  const lru = new Set(); // slots of all scopes, least recently used first
  const scopes = new Map(); // scope key -> state, least recently used first
  let hasForgottenScopes = false;
  let totalBytes = 0;

  // --- Scopes and tokens ---------------------------------------------------

  /** Everything known about a scope. Created on first use, because random numbers may not be available at import. */
  function stateOf(scope) {
    const key = scopeKey(scope === undefined ? config.defaultScope : normalizeScope(scope));
    let state = scopes.get(key);
    if (state) {
      scopes.delete(key);
      scopes.set(key, state);
      return state;
    }
    state = {
      seed: randomHex(8), // a scope that was forgotten and comes back accepts no write from before
      sequence: 0, // orders upstream fetches, so a slow old one never replaces a newer page
      clearGen: hasForgottenScopes ? 1 : 0, // this may be one of them, and nobody knows any more whether it was purged
      generation: 0, // grows with every purge of a URL or path
      urlFloors: createFloors(URL_EPOCH_BUCKETS),
      pathFloors: createFloors(PATH_EPOCH_BUCKETS),
      superseded: createSupersedeFloors(),
      byUrl: new Map(), // canonical URL -> Map of variant key -> slot, least recently used first
      entries: 0,
      bytes: 0,
    };
    scopes.set(key, state);
    if (scopes.size > MAX_SCOPES) {
      const [oldestKey, oldest] = scopes.entries().next().value;
      removeAll(oldest);
      scopes.delete(oldestKey);
      hasForgottenScopes = true;
    }
    return state;
  }

  /**
   * `c`, `p` and `u` tell what has been purged of this very page, for a cache that compares two fetches of it. `g`
   * is about the whole scope: a floor that grows because another page now shares it does not make a later token old.
   */
  const tokenOf = (state, canonicalUrl, pathname = typeof canonicalUrl === "string" ? pathOf(canonicalUrl) : undefined) => Object.freeze({
    seed: state.seed,
    c: state.clearGen,
    p: typeof pathname === "string" ? state.pathFloors.get(pathname) : state.generation,
    u: typeof canonicalUrl === "string" ? state.urlFloors.get(canonicalUrl) : state.generation,
    g: state.generation,
    order: state.sequence,
  });

  /** True when nothing has purged this page since the token was given. Anything that is not a token of this scope is not current. */
  const isCurrent = (state, token, canonicalUrl, pathname) =>
    token !== null && typeof token === "object" && token.seed === state.seed && token.c === state.clearGen &&
    token.g >= state.pathFloors.get(pathname) && token.g >= state.urlFloors.get(canonicalUrl);

  // --- Slots ---------------------------------------------------------------

  const slotOf = (state, canonicalUrl, variantKey) => state.byUrl.get(canonicalUrl)?.get(variantKey);
  const slotsOf = (state, canonicalUrl) => [...(state.byUrl.get(canonicalUrl)?.values() ?? [])];

  function remove(slot) {
    const { state, entry } = slot;
    lru.delete(slot);
    totalBytes -= entry.sizeBytes;
    state.entries--;
    state.bytes -= entry.sizeBytes;
    const variants = state.byUrl.get(entry.canonicalUrl);
    variants.delete(entry.variantKey);
    if (variants.size === 0) state.byUrl.delete(entry.canonicalUrl);
  }

  /**
   * Remove an entry for a reason that does not outdate the page: room, age or a
   * reader's request. It still was newer than any fetch from before it, and with the
   * entry gone only this floor keeps such a slow one from being stored.
   */
  function retire(slot) {
    const { state, entry: { canonicalUrl, varySignature, variantKey, order } } = slot; // maybe of another scope than the caller's
    state.superseded.raise(canonicalUrl, { varySignature, variantKey, etag: null, order });
    remove(slot);
  }

  function removeWhere(state, matches) {
    let removed = 0;
    for (const variants of [...state.byUrl.values()]) {
      for (const slot of [...variants.values()]) if (matches(slot.entry)) { remove(slot); removed++; }
    }
    return removed;
  }
  const removeAll = state => removeWhere(state, () => true);

  /**
   * Add an entry whose variant is not stored, and evict what no longer fits. Returns
   * how many entries that were. Copies follow their own store's order, so evicting
   * one says nothing here.
   */
  function insert(state, entry, maxVariantsPerUrl, isCopy = false) {
    let evicted = 0;
    const evict = slot => {
      if (isCopy) remove(slot);
      else retire(slot);
      evicted++;
    };
    const variants = slotsOf(state, entry.canonicalUrl);
    while (variants.length >= maxVariantsPerUrl) evict(variants.shift());
    while (lru.size >= config.maxEntries || totalBytes + entry.sizeBytes > config.maxBytes) evict(lru.values().next().value);
    const slot = { state, entry, token: tokenOf(state, entry.canonicalUrl, entry.pathname) };
    lru.add(slot);
    if (!state.byUrl.has(entry.canonicalUrl)) state.byUrl.set(entry.canonicalUrl, new Map());
    state.byUrl.get(entry.canonicalUrl).set(entry.variantKey, slot);
    totalBytes += entry.sizeBytes;
    state.entries++;
    state.bytes += entry.sizeBytes;
    return evicted;
  }

  const fits = (entry, maxEntryBytes = Infinity) => entry.sizeBytes <= Math.min(maxEntryBytes, config.maxEntryBytes, config.maxBytes);
  const variantLimit = (max = Infinity) => Math.max(1, Math.min(max, config.maxVariantsPerUrl));
  const isOutdatedBy = (entry, { varySignature, variantKey, etag }) =>
    entry.varySignature !== varySignature || (entry.variantKey === variantKey && (etag === null || entry.etag !== etag));

  /** True when the slot holds the entry with this lineage and order. One that is undefined is not compared. */
  const isEntryOf = (slot, lineageId, order) => slot !== undefined &&
    (lineageId === undefined || slot.entry.lineageId === lineageId) && (order === undefined || slot.entry.order === order);

  /** True when an answer with this token is from before a purge. Without a token nothing is known, so false. */
  const isPurgedSince = (state, token, canonicalUrl, pathname = pathOf(canonicalUrl)) =>
    token !== undefined && token !== null && !isCurrent(state, token, canonicalUrl, pathname);

  /**
   * What such an answer may still remove. A purge has already removed and refused
   * everything older, so that is nothing, unless the purge was of another page that
   * shares a floor with this one. Orders of another seed cannot be compared.
   */
  function removeOlder(state, token, canonicalUrl, matches) {
    if (token.seed !== state.seed) return 0;
    const older = slotsOf(state, canonicalUrl).filter(({ entry }) => entry.order < token.order && matches(entry));
    older.forEach(remove);
    return older.length;
  }

  /** Drop the entries of a page that nobody can use any more, not even to revalidate them. Returns how many. */
  function retireExpired(state, canonicalUrl, nowMs) {
    const expired = slotsOf(state, canonicalUrl).filter(({ entry }) => nowMs > entry.staleUntilMs);
    expired.forEach(retire);
    return expired.length;
  }

  // --- Methods -------------------------------------------------------------

  const sync = Object.freeze({
    getUrlSync(canonicalUrl, { scope, pathname, nowMs = config.now() } = {}) {
      const state = stateOf(scope);
      const evicted = retireExpired(state, canonicalUrl, nowMs);
      return { entries: slotsOf(state, canonicalUrl).map(slot => slot.entry), token: tokenOf(state, canonicalUrl, pathname), evicted };
    },

    beginFetchSync(canonicalUrl, { scope, pathname } = {}) {
      const state = stateOf(scope);
      state.sequence++;
      return tokenOf(state, canonicalUrl, pathname);
    },

    /**
     * With `isCopy` the entry is a copy of what an authoritative store holds, which
     * alone decides what is newest: it replaces any other, whatever their order.
     */
    putSync(entry, { scope, token, maxVariantsPerUrl, maxEntryBytes, isCopy = false } = {}) {
      const state = stateOf(scope);
      const record = toEntryRecord(entry);
      const refuse = reason => ({ stored: false, reason, evicted: 0, invalidated: 0, token: tokenOf(state, record?.canonicalUrl, record?.pathname) });
      if (!record) return refuse("invalid_entry");
      const { canonicalUrl, varySignature, variantKey, order } = record;
      if (token !== undefined && token !== null && !isCurrent(state, token, canonicalUrl, record.pathname)) return refuse("invalidated");
      // All variants of a URL must have been selected by the same Vary.
      const conflicting = slotsOf(state, canonicalUrl)
        .filter(({ entry: e }) => e.varySignature !== varySignature || e.variantKey === variantKey);
      if (!isCopy && conflicting.some(({ entry: e }) => e.order > order)) return refuse("outdated");
      if (!isCopy && state.superseded.refuses(record)) return refuse("superseded");
      if (!fits(record, maxEntryBytes)) return refuse("too_large");
      conflicting.forEach(remove);
      const invalidated = conflicting.filter(({ entry: e }) => e.varySignature !== varySignature).length;
      if (!isCopy && invalidated > 0) state.superseded.raise(canonicalUrl, record); // a slow page under the old Vary stays out
      const evicted = insert(state, record, variantLimit(maxVariantsPerUrl), isCopy);
      return { stored: true, evicted, invalidated, token: tokenOf(state, canonicalUrl, record.pathname) };
    },

    /**
     * Add variants of one page that another instance has exported, all selected by the
     * same `Vary`. They are older than anything fetched here, so they never replace an
     * entry, and none comes in once an answer or a purge has said more about the page.
     * A clear() was about every page, and has forgotten which, so nothing comes in after
     * one. This is no fetch: it neither takes a place in the order nor outdates one.
     *
     * `storedEntries` are the records that are in the store afterwards, `skipped` counts
     * the others and `reason` says why there is none at all.
     */
    preloadSync(entries, { scope, maxVariantsPerUrl, maxEntryBytes, nowMs = config.now() } = {}) {
      const state = stateOf(scope);
      const answer = (reason, storedEntries = [], evicted = 0) => ({
        imported: storedEntries.length, skipped: entries.length - storedEntries.length, reason, storedEntries, evicted,
      });
      const valid = entries.map(toEntryRecord);
      if (valid.length === 0 || valid.includes(null)) return answer("invalid_entry");
      const [{ canonicalUrl, pathname, varySignature }] = valid;
      if (valid.some(record => record.canonicalUrl !== canonicalUrl || record.varySignature !== varySignature)) return answer("invalid_entry");
      if (state.clearGen > 0 || state.urlFloors.get(canonicalUrl) > 0 || state.pathFloors.get(pathname) > 0) return answer("invalidated");
      let evicted = retireExpired(state, canonicalUrl, nowMs);
      if (slotsOf(state, canonicalUrl).some(({ entry }) => entry.varySignature !== varySignature)) return answer("outdated", [], evicted);
      for (const record of valid) {
        const isRefused = slotOf(state, canonicalUrl, record.variantKey) !== undefined || state.superseded.refuses(record) ||
          slotsOf(state, canonicalUrl).length >= variantLimit(maxVariantsPerUrl) || !fits(record, maxEntryBytes);
        if (!isRefused) evicted += insert(state, record, variantLimit(maxVariantsPerUrl));
      }
      // Making room for a later one may have cost an earlier one its place.
      const storedEntries = valid.filter(record => slotOf(state, canonicalUrl, record.variantKey)?.entry === record);
      return answer(storedEntries.length > 0 ? null : "outdated", storedEntries, evicted);
    },

    renewSync(entry, { scope, token, expectedLineageId, expectedEtag, expectedVarySignature, baseOrder, maxVariantsPerUrl, maxEntryBytes } = {}) {
      const state = stateOf(scope);
      const record = toEntryRecord(entry);
      const refuse = (reason, current) =>
        ({ stored: false, reason, ...(current && { entry: current }), evicted: 0, token: tokenOf(state, record?.canonicalUrl, record?.pathname) });
      if (!record) return refuse("invalid_entry");
      const { canonicalUrl, variantKey, order } = record;
      if (token !== undefined && token !== null && !isCurrent(state, token, canonicalUrl, record.pathname)) return refuse("invalidated");
      const slot = slotOf(state, canonicalUrl, variantKey);
      const current = slot?.entry;
      if (!current || current.lineageId !== expectedLineageId || current.etag !== expectedEtag || current.varySignature !== expectedVarySignature) {
        return refuse("lineage_mismatch");
      }
      if (state.superseded.refuses(record, record.etag)) return refuse("superseded");
      if (current.order > order) return refuse("newer_same_lineage", current);
      if (current.order > baseOrder && current.order < order) return refuse("concurrent_same_lineage", current);
      if (!fits(record, maxEntryBytes)) return refuse("too_large");
      remove(slot);
      const evicted = insert(state, record, variantLimit(maxVariantsPerUrl));
      return { stored: true, entry: record, evicted, token: tokenOf(state, canonicalUrl, record.pathname) };
    },

    supersedeSync(canonicalUrl, { scope, pathname, token, varySignature, variantKey, etag = null, order } = {}) {
      const state = stateOf(scope);
      const answer = { varySignature, variantKey, etag, order };
      if (isPurgedSince(state, token, canonicalUrl, pathname)) {
        return { invalidated: removeOlder(state, token, canonicalUrl, entry => isOutdatedBy(entry, answer)) };
      }
      state.superseded.raise(canonicalUrl, answer);
      const outdated = slotsOf(state, canonicalUrl).filter(({ entry }) => entry.order < order && isOutdatedBy(entry, answer));
      outdated.forEach(remove);
      return { invalidated: outdated.length };
    },

    /** With the `token` of a fetch, only what is not newer than a purge since then. */
    invalidateUrlSync(canonicalUrl, { scope, pathname, token } = {}) {
      const state = stateOf(scope);
      if (isPurgedSince(state, token, canonicalUrl, pathname)) return removeOlder(state, token, canonicalUrl, () => true);
      state.urlFloors.raise(canonicalUrl, ++state.generation);
      const slots = slotsOf(state, canonicalUrl);
      slots.forEach(remove);
      return slots.length;
    },

    invalidatePathSync(pathname, { scope } = {}) {
      const state = stateOf(scope);
      state.pathFloors.raise(pathname, ++state.generation);
      return removeWhere(state, entry => entry.pathname === pathname);
    },

    clearSync({ scope } = {}) {
      const state = stateOf(scope);
      state.clearGen++;
      // No earlier token is current any more, so nothing older needs telling apart.
      for (const floors of [state.urlFloors, state.pathFloors, state.superseded]) floors.reset();
      return removeAll(state);
    },

    validateSync(canonicalUrl, { scope, pathname, variantKey, token, lineageId, order, nowMs = config.now() } = {}) {
      const state = stateOf(scope);
      const current = slotOf(state, canonicalUrl, variantKey)?.entry;
      const valid = current !== undefined && isCurrent(state, token, canonicalUrl, pathname ?? current.pathname) &&
        current.lineageId === lineageId && current.order === order && nowMs <= current.staleUntilMs;
      return { valid };
    },

    /** With a `lineageId` and `order`, only that exact entry is deleted, not one that has replaced it. */
    deleteEntrySync(canonicalUrl, variantKey, { scope, lineageId, order } = {}) {
      const slot = slotOf(stateOf(scope), canonicalUrl, variantKey);
      if (!isEntryOf(slot, lineageId, order)) return false;
      retire(slot);
      return true;
    },

    /**
     * Count a hit as use. Reading alone does not: an entry may be read only to be
     * revalidated or dropped. With a `lineageId` and `order`, false also when
     * another entry has replaced that one.
     */
    touchSync(canonicalUrl, variantKey, { scope, lineageId, order } = {}) {
      const state = stateOf(scope);
      const slot = slotOf(state, canonicalUrl, variantKey);
      if (!isEntryOf(slot, lineageId, order)) return false;
      lru.delete(slot);
      lru.add(slot);
      const variants = state.byUrl.get(canonicalUrl);
      variants.delete(variantKey);
      variants.set(variantKey, slot);
      return true;
    },

    statsSync(scope) {
      if (scope === undefined) {
        const urls = [...scopes.values()].reduce((sum, state) => sum + state.byUrl.size, 0);
        return Object.freeze({ entries: lru.size, bytes: totalBytes, urls });
      }
      const state = scopes.get(scopeKey(normalizeScope(scope)));
      return Object.freeze({ entries: state?.entries ?? 0, bytes: state?.bytes ?? 0, urls: state?.byUrl.size ?? 0 });
    },
  });

  const store = {
    /** Every stored variant of a page. Expired ones come back too while they can be revalidated. */
    getUrl: async (canonicalUrl, context) => sync.getUrlSync(canonicalUrl, context),
    /** Call before every upstream fetch whose answer may be stored: gives it its place in the order. */
    beginFetch: async (canonicalUrl, context) => sync.beginFetchSync(canonicalUrl, context),
    /** Store a page, unless it was purged since `token` or something newer is known. */
    put: async (entry, context) => sync.putSync(entry, context),
    /** Replace an entry by its renewed self, if it still is the one the origin confirmed. */
    renew: async (entry, context) => sync.renewSync(entry, context),
    /**
     * An answer that is not stored outdates older entries and writes. Other variants
     * and newer pages stay. With a `token` from before a purge it changes nothing.
     */
    supersede: async (canonicalUrl, context) => sync.supersedeSync(canonicalUrl, context),
    /** Forget all variants of a page. Returns how many. With a `token` from before a purge, what was stored after it stays. */
    invalidateUrl: async (canonicalUrl, context) => sync.invalidateUrlSync(canonicalUrl, context),
    /** Forget a path on every origin. Returns how many entries were deleted. */
    invalidatePath: async (pathname, context) => sync.invalidatePathSync(pathname, context),
    /** Forget the whole scope. Returns how many entries were deleted. */
    clear: async (context) => sync.clearSync(context),
    /** Whether a copy read earlier is still what is stored. */
    validate: async (canonicalUrl, context) => sync.validateSync(canonicalUrl, context),
    deleteEntry: async (canonicalUrl, variantKey, context) => sync.deleteEntrySync(canonicalUrl, variantKey, context),
    touch: async (canonicalUrl, variantKey, context) => sync.touchSync(canonicalUrl, variantKey, context),
    /** Current size, of one scope or of the whole store. */
    stats: scope => sync.statsSync(scope),
  };
  // Not enumerable, so that a changed copy of the store is not taken for it.
  Object.defineProperties(store, { [MEMORY_STORE_BRAND]: { value: true }, [MEMORY_STORE_SYNC]: { value: sync } });
  return Object.freeze(store);
}
