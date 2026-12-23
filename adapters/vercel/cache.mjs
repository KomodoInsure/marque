// The compact page cache is provider-independent and lives in cache/ at the top
// level. This file only keeps the import path it had before.
export {
  DEFAULT_CACHE_OPTIONS,
  DEFAULT_MEMORY_STORE_OPTIONS,
  createCompactHtmlCache,
  createLayeredCacheStore,
  createMemoryCacheStore,
  isCacheStore,
  isCompactHtmlCache,
  isLayeredCacheStore,
  isMemoryCacheStore,
} from "../../cache/index.mjs";
