// A small memory cache in front of a shared store. It saves fetching page bodies,
// never the question whether they are still current: each copy is served only after
// the shared store has confirmed it, so a purge or update by any instance holds
// for the very next request on every other one. Standard Web APIs only.
import { MEMORY_STORE_SYNC, createMemoryCacheStore, isMemoryCacheStore } from "./memory.mjs";
import { copyList, hasBrand, isCacheStore, toEntryRecord, variantOf } from "./policy.mjs";

/** Internal: what createCompactHtmlCache() needs besides the store methods: ways to empty the front alone, and its size. */
export const LAYERED_STORE_INTERNAL = Symbol.for("marque.layeredStoreInternal.v1");
const LAYERED_STORE_BRAND = Symbol.for("marque.layeredCacheStore.v1");

/** What `read` makes of something a shared store returned, or `otherwise` when that is no object or a getter throws. */
function readResult(value, read, otherwise) {
  try {
    return value !== null && typeof value === "object" ? read(value) : otherwise;
  } catch {
    return otherwise;
  }
}

/**
 * True only for an object createLayeredCacheStore() returned, also that of another copy of this module.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isLayeredCacheStore(value) {
  return hasBrand(value, LAYERED_STORE_BRAND) && Object.hasOwn(value, LAYERED_STORE_INTERNAL) && isCacheStore(value);
}

/**
 * Put a memory store in front of a shared one. The result is a cache store with
 * the methods the shared store has.
 *
 * Purges empty the front at once, before the shared store is asked. Writes go to
 * the shared store first, and are copied only when it accepted them. Whenever
 * the shared store fails, the local copy goes: nothing unconfirmed is served.
 * @param {object} options
 * @param {object} options.backend the shared store; needs `validate()`
 * @param {object | true} [options.front] a memory store, or options for a new one
 */
export function createLayeredCacheStore({ front = true, backend } = {}) {
  if (!isCacheStore(backend) || typeof backend.validate !== "function") {
    throw new TypeError("marque: frontCache requires a backend store with validate() coherency support");
  }
  const memory = isMemoryCacheStore(front) ? front : createMemoryCacheStore(front === true ? {} : front);
  if (memory === backend) throw new TypeError("marque: frontCache must not be the shared store itself");
  const local = memory[MEMORY_STORE_SYNC];
  const backendMemory = isMemoryCacheStore(backend) ? backend[MEMORY_STORE_SYNC] : null;
  // Stored copy -> the shared store's token for it. An evicted copy takes its token along.
  const tokens = new WeakMap();

  const drop = (canonicalUrl, variantKey, scope) => local.deleteEntrySync(canonicalUrl, variantKey, { scope });
  // Without a time, nothing counts as expired: the front's own clock may not be the caller's.
  const readLocal = (canonicalUrl, scope, nowMs = NaN) => local.getUrlSync(canonicalUrl, { scope, nowMs });

  /** Drop every local copy of a page, and refuse copies of it that are still on their way. */
  const dropUrl = (canonicalUrl, scope) => local.invalidateUrlSync(canonicalUrl, { scope });
  const dropPath = (pathname, scope) => local.invalidatePathSync(pathname, { scope });
  const dropAll = scope => local.clearSync({ scope });

  /** Keep a copy of what the shared store holds. `startToken` is the front's own, from before the shared store was asked. */
  function mirror(canonicalUrl, entry, token, startToken, { scope, maxVariantsPerUrl, maxEntryBytes }) {
    const copy = toEntryRecord(entry);
    if (!copy || copy.canonicalUrl !== canonicalUrl || token === null || typeof token !== "object") return;
    if (!local.putSync(copy, { scope, token: startToken, maxVariantsPerUrl, maxEntryBytes, isCopy: true }).stored) return;
    // The front may hold a record of its own instead of this object.
    const kept = readLocal(canonicalUrl, scope).entries.find(e => e.variantKey === copy.variantKey);
    if (kept) tokens.set(kept, token);
  }

  /** The local copy for these `Vary` values, if the shared store confirms it. A copy it does not confirm is dropped. */
  async function readFront(canonicalUrl, { scope, pathname, varyValues, nowMs }) {
    if (!varyValues || !Number.isFinite(nowMs)) return null;
    const copy = readLocal(canonicalUrl, scope, nowMs).entries.find(e => e.variant === variantOf({ varyValues }, e.splitting));
    if (!copy) return null;
    const { variantKey, lineageId, order } = copy;
    const forget = () => local.deleteEntrySync(canonicalUrl, variantKey, { scope, lineageId, order });
    const token = tokens.get(copy);
    if (!token) {
      forget();
      return null;
    }
    let valid = false;
    try {
      const answer = await backend.validate(canonicalUrl, { scope, pathname, variantKey, token, lineageId, order, nowMs });
      valid = readResult(answer, ({ valid: isValid }) => isValid, undefined);
      if (typeof valid !== "boolean") throw new TypeError("marque: cache store validate() returned no answer");
    } finally {
      if (valid !== true) forget();
    }
    // Gone from here, or another one by now, when this instance purged or replaced it in the meantime.
    if (valid !== true || !local.touchSync(canonicalUrl, variantKey, { scope, lineageId, order })) return null;
    backendMemory?.touchSync(canonicalUrl, variantKey, { scope, lineageId, order });
    return { entries: [copy], token, evicted: 0, fromFront: true };
  }

  async function getUrl(canonicalUrl, context = {}) {
    const confirmed = await readFront(canonicalUrl, context);
    if (confirmed) return confirmed;
    const startToken = readLocal(canonicalUrl, context.scope).token;
    const found = readResult(await backend.getUrl(canonicalUrl, context), ({ entries, token = null, evicted }) =>
      ({ entries: Array.isArray(entries) ? copyList(entries) : null, token, evicted, fromFront: false }), null);
    if (!found?.entries) {
      dropUrl(canonicalUrl, context.scope);
      return { entries: null, token: null, evicted: 0, fromFront: false }; // for the caller to report
    }
    for (const entry of found.entries) mirror(canonicalUrl, entry, found.token, startToken, context);
    if (backendMemory && context.varyValues) {
      const used = found.entries.find(e => e.variant === variantOf(context, e.splitting));
      if (used) backendMemory.touchSync(canonicalUrl, used.variantKey, { scope: context.scope });
    }
    return found;
  }

  /** Write to the shared store, then make the local copy agree with the outcome. */
  async function commit(method, entry, context = {}) {
    const { canonicalUrl, variantKey } = entry;
    const startToken = readLocal(canonicalUrl, context.scope).token;
    let result = null;
    try {
      result = readResult(await backend[method](entry, context), value => {
        const { stored, reason, evicted, invalidated, entry: current, token } = value;
        return { stored, reason, evicted, invalidated, entry: current, token };
      }, null);
    } finally {
      if (typeof result?.stored !== "boolean" || result.reason === "invalidated") dropUrl(canonicalUrl, context.scope);
    }
    if (result === null) return { stored: undefined }; // for the caller to report
    const kept = result.stored === true ? result.entry ?? entry : result.reason === "newer_same_lineage" ? result.entry : null;
    if (kept) mirror(canonicalUrl, kept, result.token ?? context.token ?? null, startToken, context);
    else drop(canonicalUrl, variantKey, context.scope);
    return result;
  }

  const store = {
    getUrl,
    put: (entry, context) => commit("put", entry, context),
    async invalidateUrl(canonicalUrl, context) {
      dropUrl(canonicalUrl, context?.scope);
      return backend.invalidateUrl(canonicalUrl, context);
    },
    async invalidatePath(pathname, context) {
      dropPath(pathname, context?.scope);
      return backend.invalidatePath(pathname, context);
    },
    async clear(context) {
      dropAll(context?.scope);
      return backend.clear(context);
    },
    validate: async (canonicalUrl, context) => backend.validate(canonicalUrl, context),
    /** The shared store's size, or null when it does not tell. */
    stats(scope) {
      try {
        const size = backend.stats?.(scope);
        if (typeof size?.then === "function") {
          size.then(undefined, () => {});
          return null;
        }
        return readResult(size, ({ entries, bytes, urls }) => Object.freeze({ entries, bytes, urls }), null);
      } catch {
        return null;
      }
    },
    /** The size of the front alone. */
    frontStats: scope => local.statsSync(scope),
  };
  if (backend.beginFetch) store.beginFetch = async (canonicalUrl, context) => backend.beginFetch(canonicalUrl, context);
  if (backend.renew) store.renew = (entry, context) => commit("renew", entry, context);
  if (backend.supersede) {
    store.supersede = async (canonicalUrl, context) => {
      const { scope, varySignature, variantKey, etag, order } = context;
      for (const copy of readLocal(canonicalUrl, scope).entries) {
        const outdated = copy.varySignature !== varySignature || (copy.variantKey === variantKey && (etag === null || copy.etag !== etag));
        if (outdated && copy.order < order) drop(canonicalUrl, copy.variantKey, scope);
      }
      return backend.supersede(canonicalUrl, context);
    };
  }
  if (backend.deleteEntry) {
    store.deleteEntry = async (canonicalUrl, variantKey, context) => {
      drop(canonicalUrl, variantKey, context?.scope);
      return backend.deleteEntry(canonicalUrl, variantKey, context);
    };
  }
  // Not enumerable, so that a changed copy of the store is not taken for it.
  Object.defineProperties(store, {
    [LAYERED_STORE_BRAND]: { value: true },
    [LAYERED_STORE_INTERNAL]: { value: Object.freeze({ dropUrl, dropPath, dropAll, frontStats: store.frontStats }) },
  });
  return Object.freeze(store);
}
