// A cache store in Redis or Valkey, shared by any number of instances. Standard
// Web APIs only: you bring the client. Needs Redis 6.2 or later, or any Valkey, and
// permission to run EVALSHA and EVAL.
//
// All keys of a scope carry one hash tag, so every script works on Redis Cluster:
//   <prefix>:{<scope>}:g         what was purged, and the order of upstream fetches
//   <prefix>:{<scope>}:u:<hash>  every variant of one page, and what outdated it
// Each page remembers the generation it was written in. A purge moves that on, so
// it holds at once for pages that are stored and for writes still on their way,
// without looking for keys. Every key expires. When Redis evicts the first one, its
// successor has another random seed, and everything from before stops counting.
//
// The scripts keep numbers as the decimal text they were given: Lua would write a
// large one as 1e+15. Redis error text is never passed on: it can hold addresses,
// credentials and data.
import {
  DEFAULT_CACHE_OPTIONS, PATH_EPOCH_BUCKETS, URL_EPOCH_BUCKETS, decodeBase64, deserializeEntry, encodeBase64, hasBrand, isCacheStore,
  normalizeScope, randomHex, scopeKey, serializeEntryMeta, toEntryRecord, urlBucket,
} from "./policy.mjs";

/** Defaults for createRedisCacheStore(). Sizes are bytes, times are milliseconds. */
export const DEFAULT_REDIS_STORE_OPTIONS = Object.freeze({
  keyPrefix: "marque:cache",
  maxEntryBytes: DEFAULT_CACHE_OPTIONS.maxEntryBytes,
  maxVariantsPerUrl: DEFAULT_CACHE_OPTIONS.maxVariantsPerUrl,
  // No page key lives longer. The cache's own defaults keep a page for 65 min.
  maxTtlMs: 3_900_000,
  // How long purges are remembered after the last write or purge. Longer than any page.
  generationTtlMs: 4_200_000,
  operationTimeoutMs: 500,
});

const REDIS_STORE_BRAND = Symbol.for("marque.redisCacheStore.v1");
const MAX_KEY_TTL_MS = 2_592_000_000; // 30 days
const GENERATION_MARGIN_MS = 300_000;
const MAX_VARIANT_FLOORS = 32;

const OPTION_RANGES = Object.freeze({
  maxEntryBytes: [256, Number.MAX_SAFE_INTEGER],
  maxVariantsPerUrl: [1, 32],
  maxTtlMs: [1_000, MAX_KEY_TTL_MS],
  generationTtlMs: [1_000, MAX_KEY_TTL_MS],
  operationTimeoutMs: [1, 30_000],
});
const OPTION_NAMES = new Set([...Object.keys(DEFAULT_REDIS_STORE_OPTIONS), "client", "sendCommand", "namespace", "version", "now"]);
// No braces: the scope's must be the first in the key, or Redis Cluster would hash something else.
const KEY_PREFIX = /^[A-Za-z0-9._:-]{1,64}$/;

// --- Hashes ----------------------------------------------------------------------
//
// Written out because Web Crypto only hashes asynchronously. SHA-1 names scripts,
// as Redis demands, and SHA-256 names keys. Neither protects a secret.

const encoder = new TextEncoder();

/** The text's UTF-8 bytes with the padding of SHA-1 and SHA-256, as big-endian words. */
function paddedWords(text) {
  const bytes = encoder.encode(text);
  const words = new Uint32Array((((bytes.length + 8) >> 6) + 1) * 16);
  for (let i = 0; i < bytes.length; i++) words[i >> 2] |= bytes[i] << (24 - (i % 4) * 8);
  words[bytes.length >> 2] |= 0x80 << (24 - (bytes.length % 4) * 8);
  words[words.length - 1] = bytes.length * 8; // enough for 512 MiB
  return words;
}

const rotateLeft = (word, bits) => (word << bits) | (word >>> (32 - bits));
const toHex = words => Array.from(words, word => word.toString(16).padStart(8, "0")).join("");

function sha1Hex(text) {
  const state = Uint32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0);
  const input = paddedWords(text);
  const w = new Uint32Array(80);
  for (let offset = 0; offset < input.length; offset += 16) {
    let [a, b, c, d, e] = state;
    for (let i = 0; i < 80; i++) {
      w[i] = i < 16 ? input[offset + i] : rotateLeft(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      const mixed = i < 20 ? ((b & c) | (~b & d)) + 0x5a827999
        : i < 40 ? (b ^ c ^ d) + 0x6ed9eba1
          : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc
            : (b ^ c ^ d) + 0xca62c1d6;
      const next = (rotateLeft(a, 5) + mixed + e + w[i]) | 0;
      [a, b, c, d, e] = [next, a, rotateLeft(b, 30), c, d];
    }
    [a, b, c, d, e].forEach((word, i) => { state[i] += word; });
  }
  return toHex(state);
}

const SHA256_ROUNDS = Uint32Array.of(
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
);

function sha256Hex(text) {
  const state = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
  const input = paddedWords(text);
  const w = new Uint32Array(64);
  const mix = (word, x, y, z) => rotateLeft(word, x) ^ rotateLeft(word, y) ^ z;
  for (let offset = 0; offset < input.length; offset += 16) {
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      w[i] = i < 16 ? input[offset + i]
        : w[i - 16] + mix(w[i - 15], 25, 14, w[i - 15] >>> 3) + w[i - 7] + mix(w[i - 2], 15, 13, w[i - 2] >>> 10);
      const t1 = h + mix(e, 26, 21, rotateLeft(e, 7)) + ((e & f) ^ (~e & g)) + SHA256_ROUNDS[i] + w[i];
      const t2 = mix(a, 30, 19, rotateLeft(a, 10)) + ((a & b) ^ (a & c) ^ (b & c));
      [a, b, c, d, e, f, g, h] = [(t1 + t2) | 0, a, b, c, (d + t1) | 0, e, f, g];
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { state[i] += word; });
  }
  return toHex(state);
}

const variantId = variantKey => sha256Hex(variantKey).slice(0, 16);

// --- Scripts ---------------------------------------------------------------------
//
// Every script gets the scope's generation key first, then the page's key, and
// these arguments before its own: a seed for a new generation, the fields of the
// page's path and URL counters, the generation's lifetime, the page's URL, and the
// field with the latest order written for that URL or one that shares its counter.

const PRELUDE = String.raw`
local gen, page = KEYS[1], KEYS[2]

local function split(list)
  local items = {}
  for item in string.gmatch(list or '', '[^,]+') do items[#items + 1] = item end
  return items
end

-- Refresh the generation's lifetime, but never shorten it.
local function keep()
  if redis.call('PTTL', gen) < tonumber(ARGV[4]) then redis.call('PEXPIRE', gen, ARGV[4]) end
end

-- What was purged so far: {seed, clears, purges of the path, purges of the URL}.
local function generation()
  local now = redis.call('HMGET', gen, 'seed', 'c', ARGV[2], ARGV[3])
  return {now[1], now[2] or '0', now[3] or '0', now[4] or '0'}
end

local function open()
  local now = generation()
  if not now[1] then
    redis.call('HSET', gen, 'seed', ARGV[1], 'c', '0')
    now[1] = ARGV[1]
  end
  keep()
  return now
end
`;

const PAGE_PRELUDE = String.raw`${PRELUDE}
-- True when the page was written in this generation and is the one asked for.
local function isCurrent(now)
  local held = redis.call('HMGET', page, '_seed', '_c', '_p', '_u', '_url')
  return now[1] and held[1] == now[1] and held[2] == now[2] and held[3] == now[3] and held[4] == now[4] and held[5] == ARGV[5]
end

-- True when nothing was purged since the token in these four arguments was given.
local function isToken(now, first)
  return now[1] and now[1] == ARGV[first] and now[2] == ARGV[first + 1] and now[3] == ARGV[first + 2] and now[4] == ARGV[first + 3]
end

local function forget(id)
  redis.call('HDEL', page, 'm:' .. id, 'b:' .. id, 'k:' .. id, 'o:' .. id, 'l:' .. id, 'e:' .. id, 'x:' .. id)
end

local function without(ids, id)
  local rest = {}
  for _, other in ipairs(ids) do
    if other ~= id then rest[#rest + 1] = other end
  end
  return rest
end

-- The larger of two numbers, as the text it was given as.
local function larger(a, b)
  if tonumber(b) > tonumber(a) then return b end
  return a
end

-- Refuse fetches of this variant from before this order. Beyond the limit, the oldest floor holds for every variant.
local function raiseFloor(id, order, etag)
  local head = redis.call('HMGET', page, '_fids', '_allOrd')
  local ids, all = without(split(head[1]), id), head[2] or '0'
  ids[#ids + 1] = id
  redis.call('HSET', page, 'fo:' .. id, order, 'fe:' .. id, etag)
  if #ids > ${MAX_VARIANT_FLOORS} then
    local oldest = table.remove(ids, 1)
    all = larger(all, redis.call('HGET', page, 'fo:' .. oldest))
    redis.call('HDEL', page, 'fo:' .. oldest, 'fe:' .. oldest)
  end
  redis.call('HSET', page, '_fids', table.concat(ids, ','), '_allOrd', all)
end

-- Remove a variant while others stay. A slower, older fetch of it must not bring it back.
local function retire(id)
  local held = redis.call('HMGET', page, 'o:' .. id, 'fo:' .. id)
  if held[1] then raiseFloor(id, larger(held[1], held[2] or '0'), '') end
  forget(id)
end

-- The latest order written for this URL, or for one that shares its counter. It outlives the page's key.
local function lastWrite() return redis.call('HGET', gen, ARGV[6]) or '0' end
local function markWrite(order) redis.call('HSET', gen, ARGV[6], larger(lastWrite(), order)) end

-- Let the page's key live at least this long, but no longer than its cap.
local function extend(ttl, cap)
  redis.call('PEXPIRE', page, math.min(math.max(redis.call('PTTL', page), tonumber(ttl)), tonumber(cap)))
end

-- A caller that numbers fetches itself must not get ahead of the counter.
local function catchUp(order)
  if tonumber(order) > tonumber(redis.call('HGET', gen, 's') or '0') then redis.call('HSET', gen, 's', order) end
end
`;

const defineScript = (name, source, prelude = PAGE_PRELUDE) => {
  const text = `-- marque:cache:${name}${prelude}${source}`;
  return Object.freeze({ name, source: text, sha: sha1Hex(text) });
};

// The counter is read back because Lua would shorten a large number.
const BEGIN_FETCH = defineScript("beginFetch", String.raw`
local now = open()
redis.call('HINCRBY', gen, 's', 1)
now[5] = redis.call('HGET', gen, 's')
return now`, PRELUDE);

const INVALIDATE_PATH = defineScript("invalidatePath", String.raw`
open()
redis.call('HINCRBY', gen, ARGV[2], 1)
return 1`, PRELUDE);

const CLEAR = defineScript("clear", String.raw`
open()
redis.call('HINCRBY', gen, 'c', 1)
return 1`, PRELUDE);

/**
 * ARGV: 7 time or '', 8 '1' when only one variant is asked for, then names and
 * values to select it by. The key is built as variantOf() in ./policy.mjs does.
 */
const GET_URL = defineScript("getUrl", String.raw`
local now = generation()
if not now[1] then
  redis.call('DEL', page)
  return {'', '0', '0', '0', '0'}
end
local reply = {now[1], now[2], now[3], now[4], '0'}
if not isCurrent(now) then
  redis.call('DEL', page)
  return reply
end

local head = redis.call('HMGET', page, '_vsig', '_split', '_vids')
local time = tonumber(ARGV[7])
local ids, expired = {}, {}
for _, id in ipairs(split(head[3])) do
  local ends = redis.call('HGET', page, 'x:' .. id)
  if time and ends and tonumber(ends) < time then
    expired[#expired + 1] = id
  else
    ids[#ids + 1] = id
  end
end
if #expired > 0 then
  if #ids == 0 then
    redis.call('DEL', page)
  else
    for _, id in ipairs(expired) do retire(id) end
    redis.call('HSET', page, '_vids', table.concat(ids, ','))
  end
  reply[5] = tostring(#expired)
end

if ARGV[8] == '1' then
  local values = {}
  for i = 9, #ARGV, 2 do values[ARGV[i]] = ARGV[i + 1] end
  local parts = {}
  for _, name in ipairs(split(head[2])) do parts[#parts + 1] = name .. '=' .. (values[name] or 'undefined') end
  local key = (head[1] or '') .. '\31' .. table.concat(parts, '\30')
  local found
  for _, id in ipairs(ids) do
    if redis.call('HGET', page, 'k:' .. id) == key then found = id end
  end
  if found and ids[#ids] ~= found then -- most recently used last
    local order = without(ids, found)
    order[#order + 1] = found
    redis.call('HSET', page, '_vids', table.concat(order, ','))
  end
  ids = {found}
end

for _, id in ipairs(ids) do
  local entry = redis.call('HMGET', page, 'm:' .. id, 'b:' .. id)
  if entry[1] and entry[2] then
    reply[#reply + 1] = entry[1]
    reply[#reply + 1] = entry[2]
  end
end
return reply`);

/**
 * ARGV: 7-10 token or '', 11 order, 12 Vary signature, 13 splitting, 14 id,
 * 15 variant key, 16 variant limit, 17 lifetime, 18 its cap, 19 meta, 20 body,
 * 21 lineage, 22 etag, 23 end of use.
 *
 * Without the page's key, what is newer is no longer known, only that something
 * was: then nothing from before the last write is stored. A key that is made anew
 * remembers that order as _bornOrd. Variants fetched side by side do not keep each
 * other out, because the one that comes later finds the key.
 */
const PUT = defineScript("put", String.raw`
local id, order = ARGV[14], tonumber(ARGV[11])
local function refuse(reason) return {0, reason, 0, 0} end

local now
if ARGV[7] == '' then
  now = open()
else
  now = generation()
  if not isToken(now, 7) then return refuse('invalidated') end
end

local ids, evicted, invalidated = {}, 0, 0
local newest, other, born = ARGV[11], '0', '0'
if isCurrent(now) then
  local head = redis.call('HMGET', page, '_vsig', '_vord', '_oord', '_allOrd', '_vids', '_bornOrd')
  born = head[6] or '0'
  if order < tonumber(born) then return refuse('outdated') end
  if order < tonumber(head[4] or '0') then return refuse('superseded') end
  ids = split(head[5])
  if head[1] ~= ARGV[12] then
    if order < tonumber(head[2]) then return refuse('outdated') end
    for _, held in ipairs(ids) do
      if tonumber(redis.call('HGET', page, 'o:' .. held)) > order then return refuse('outdated') end
    end
    -- All variants of a page must be selected by the same Vary. Anything older than the last page under another stays out.
    invalidated = #ids
    other, born = head[2], larger(born, head[2])
    ids = {}
    redis.call('DEL', page)
  else
    if order < tonumber(head[3]) then return refuse('superseded') end
    local floor = redis.call('HGET', page, 'fo:' .. id)
    if floor and order < tonumber(floor) then return refuse('superseded') end
    local held = redis.call('HGET', page, 'o:' .. id)
    if held and tonumber(held) > order then return refuse('outdated') end
    newest, other = larger(head[2], ARGV[11]), head[3]
    if floor then -- the page itself keeps out what is older from now on
      redis.call('HDEL', page, 'fo:' .. id, 'fe:' .. id)
      redis.call('HSET', page, '_fids', table.concat(without(split(redis.call('HGET', page, '_fids')), id), ','))
    end
  end
else
  born = lastWrite()
  if order < tonumber(born) then return refuse('outdated') end
  redis.call('DEL', page)
end

ids = without(ids, id)
while #ids >= tonumber(ARGV[16]) do
  retire(table.remove(ids, 1))
  evicted = evicted + 1
end
ids[#ids + 1] = id
redis.call('HSET', page, '_seed', now[1], '_c', now[2], '_p', now[3], '_u', now[4], '_url', ARGV[5],
  '_vsig', ARGV[12], '_vord', newest, '_oord', other, '_bornOrd', born, '_split', ARGV[13], '_vids', table.concat(ids, ','),
  'm:' .. id, ARGV[19], 'b:' .. id, ARGV[20], 'k:' .. id, ARGV[15], 'o:' .. id, ARGV[11],
  'l:' .. id, ARGV[21], 'e:' .. id, ARGV[22], 'x:' .. id, ARGV[23])
extend(ARGV[17], ARGV[18])
catchUp(ARGV[11])
markWrite(ARGV[11])
keep()
return {1, 'ok', evicted, invalidated, now[1], now[2], now[3], now[4]}`);

/**
 * ARGV: 7-10 token or '', 11 order, 12 expected Vary signature, 13 id, 14 variant
 * key, 15 expected lineage, 16 expected etag, 17 order it was based on or '',
 * 18 lifetime, 19 its cap, 20 meta, 21 length of the stored body, 22 end of use.
 *
 * A 304 has no body, so none is sent and the stored one is never written. It is only
 * sent back when another renewal got ahead and the caller needs that page instead.
 */
const RENEW = defineScript("renew", String.raw`
local id, order = ARGV[13], tonumber(ARGV[11])
local now = generation()
if not now[1] or (ARGV[7] ~= '' and not isToken(now, 7)) then return {0, 'invalidated'} end
if not isCurrent(now) then return {0, 'lineage_mismatch'} end

local head = redis.call('HMGET', page, '_vsig', '_vord', '_oord', '_allOrd', '_vids')
local held = redis.call('HMGET', page, 'k:' .. id, 'l:' .. id, 'e:' .. id, 'o:' .. id, 'm:' .. id)
if head[1] ~= ARGV[12] or held[1] ~= ARGV[14] or held[2] ~= ARGV[15] or held[3] ~= ARGV[16] then return {0, 'lineage_mismatch'} end
local body = redis.call('HGET', page, 'b:' .. id)
if not body or #body ~= tonumber(ARGV[21]) then return {0, 'lineage_mismatch'} end

if order < tonumber(head[4] or '0') or order < tonumber(head[3]) then return {0, 'superseded'} end
local floor = redis.call('HMGET', page, 'fo:' .. id, 'fe:' .. id)
-- A newer answer with the same etag confirms this page instead of outdating it.
if floor[1] and order < tonumber(floor[1]) and (ARGV[16] == '' or floor[2] ~= ARGV[16]) then return {0, 'superseded'} end

local current, base = tonumber(held[4]), tonumber(ARGV[17])
local ahead
if current > order then ahead = 'newer_same_lineage'
elseif base and current > base and current < order then ahead = 'concurrent_same_lineage' end
if ahead then return {0, ahead, held[5], body, now[1], now[2], now[3], now[4]} end

local ids = without(split(head[5]), id)
ids[#ids + 1] = id
redis.call('HSET', page, '_vord', larger(head[2], ARGV[11]), '_vids', table.concat(ids, ','),
  'm:' .. id, ARGV[20], 'o:' .. id, ARGV[11], 'x:' .. id, ARGV[22])
extend(ARGV[18], ARGV[19])
catchUp(ARGV[11])
markWrite(ARGV[11])
keep()
return {1, 'ok', now[1], now[2], now[3], now[4]}`);

/**
 * ARGV: 7-10 token or '', 11 order, 12 Vary signature, 13 id, 14 variant key, 15 etag
 * or '', 16 cap of a page's lifetime. Returns how many entries it removed, and 1 when
 * the token was not current.
 *
 * With a token that is not current, nothing is written: a purge or a new generation
 * already keeps out what this answer outdates, and what is stored now came later.
 *
 * A floor is the order below which a fetch is out of date. It is kept with the page,
 * also when no variant is left: a purge instead would keep out other variants too.
 */
const SUPERSEDE = defineScript("supersede", String.raw`
local id, sig, etag = ARGV[13], ARGV[12], ARGV[15]
local now = generation()
if ARGV[7] ~= '' and not isToken(now, 7) then return {0, 1} end
if not now[1] then -- no fetch from before can be stored any more
  open()
  redis.call('DEL', page)
  return {0, 0}
end
keep()

-- An order this generation has not given out is from one that was evicted. All fetches known now count as older.
local text = ARGV[11]
if tonumber(text) > tonumber(redis.call('HGET', gen, 's') or '0') then
  redis.call('HINCRBY', gen, 's', 1)
  text = redis.call('HGET', gen, 's')
end
local order = tonumber(text)

if not isCurrent(now) then
  -- Born at the last write, not at this order: other variants fetched before this answer may still be stored.
  redis.call('DEL', page)
  redis.call('HSET', page, '_seed', now[1], '_c', now[2], '_p', now[3], '_u', now[4], '_url', ARGV[5],
    '_vsig', sig, '_vord', text, '_oord', '0', '_bornOrd', lastWrite(), '_split', '', '_vids', '')
end
markWrite(text)
local head = redis.call('HMGET', page, '_vsig', '_vord', '_oord', '_vids')

local ids, removed = {}, 0
for _, held in ipairs(split(head[4])) do
  local entry = redis.call('HMGET', page, 'o:' .. held, 'k:' .. held, 'e:' .. held)
  if tonumber(entry[1]) < order and (head[1] ~= sig or (entry[2] == ARGV[14] and (etag == '' or entry[3] ~= etag))) then
    forget(held)
    removed = removed + 1
  else
    ids[#ids + 1] = held
  end
end

local current, newest, other = head[1], larger(head[2], text), head[3]
if current ~= sig then
  if order > tonumber(head[2]) then
    -- The page varies by something else now. What the floors kept out, the last order under the old Vary does.
    for _, held in ipairs(split(redis.call('HGET', page, '_fids'))) do redis.call('HDEL', page, 'fo:' .. held, 'fe:' .. held) end
    redis.call('HDEL', page, '_fids', '_allOrd')
    current, other = sig, head[2]
  else
    newest, other = head[2], larger(other, text)
  end
end
if current == sig and order >= tonumber(redis.call('HGET', page, 'fo:' .. id) or '0') then raiseFloor(id, text, etag) end
redis.call('HSET', page, '_vsig', current, '_vord', newest, '_oord', other, '_vids', table.concat(ids, ','))
redis.call('PEXPIRE', page, ARGV[16])
return {removed, 0}`);

/**
 * ARGV: 7-10 token or ''. An answer to a fetch from before a purge or a new
 * generation says nothing about what is stored now, so with its token nothing is written.
 */
const INVALIDATE_URL = defineScript("invalidateUrl", String.raw`
if ARGV[7] ~= '' and not isToken(generation(), 7) then return 0 end
local now = open()
local removed = 0
if isCurrent(now) then removed = #split(redis.call('HGET', page, '_vids')) end
redis.call('DEL', page)
redis.call('HINCRBY', gen, ARGV[3], 1)
return removed`);

/** ARGV: 7-10 token, 11 id, 12 lineage, 13 order, 14 time. Without a usable time, nothing is valid. */
const VALIDATE = defineScript("validate", String.raw`
local now = generation()
if not isToken(now, 7) or not isCurrent(now) then return 0 end
local held = redis.call('HMGET', page, 'l:' .. ARGV[11], 'o:' .. ARGV[11], 'x:' .. ARGV[11])
if held[1] ~= ARGV[12] or held[2] ~= ARGV[13] then return 0 end
local time = tonumber(ARGV[14])
if not (time and held[3] and tonumber(held[3]) >= time) then return 0 end
return 1`);

/** ARGV: 7 id, 8 lineage or '', 9 order or ''. */
const DELETE_ENTRY = defineScript("deleteEntry", String.raw`
local id = ARGV[7]
if not isCurrent(generation()) then
  redis.call('DEL', page)
  return 0
end
local held = redis.call('HMGET', page, 'l:' .. id, 'o:' .. id, '_vids')
if not held[1] or (ARGV[8] ~= '' and held[1] ~= ARGV[8]) or (ARGV[9] ~= '' and held[2] ~= ARGV[9]) then return 0 end
local ids = without(split(held[3]), id)
if #ids == 0 then
  redis.call('DEL', page)
else
  retire(id)
  redis.call('HSET', page, '_vids', table.concat(ids, ','))
end
return 1`);

// --- Errors and replies ------------------------------------------------------------

/** Codes that may start a Redis or Valkey error reply. Only these are ever repeated. */
const REPLY_CODES = new Set([
  "OOM", "LOADING", "BUSY", "TRYAGAIN", "CLUSTERDOWN", "CROSSSLOT", "MOVED", "ASK", "NOAUTH", "WRONGPASS", "NOPERM", "WRONGTYPE",
  "READONLY", "MASTERDOWN", "MISCONF", "NOREPLICAS", "NOSCRIPT",
]);

function messageOf(error) {
  try {
    return typeof error?.message === "string" ? error.message : "";
  } catch {
    return "";
  }
}

function storeError(op, code) {
  const error = new Error(`marque: redis store ${op} failed (${code})`);
  error.name = "RedisCacheStoreError";
  error.code = code;
  return error;
}

// Before Redis 7 a script reports a command's error inside its own, with one or more locations.
const SCRIPT_ERROR = /^ERR Error running script .*?(?:@user_script: ?\d+: )+-?/;

const failureCode = error => {
  const code = /^-?([A-Z]+)(?= |$)/.exec(messageOf(error).replace(SCRIPT_ERROR, ""))?.[1];
  return REPLY_CODES.has(code) ? code : "unavailable";
};

/** Text of a reply, which some clients return as bytes, a number or a BigInt; null for anything else. */
function toText(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : null;
}

/** A non-negative integer reply; null for anything else. */
function toCount(value) {
  const text = toText(value);
  const count = text !== null && /^\d+$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(count) ? count : null;
}

/** Length of the padded base64 text of this many bytes. */
const base64Length = byteLength => Math.ceil(byteLength / 3) * 4;

const isCount = value => Number.isSafeInteger(value) && value >= 0;

/** The token in four replies in a row, or null. */
function toToken([seed, ...epochs]) {
  const [c, p, u] = epochs.map(toCount);
  const name = toText(seed);
  return name && [c, p, u].every(isCount) ? { seed: name, c, p, u } : null;
}

/** The token as script arguments, or null for anything that is no token of this store. */
function tokenArgs(token) {
  try {
    const { seed, c, p, u } = token;
    return typeof seed === "string" && seed !== "" && [c, p, u].every(isCount) ? [seed, String(c), String(p), String(u)] : null;
  } catch {
    return null;
  }
}

const NO_TOKEN = Object.freeze(["", "", "", ""]);
/** The same, for methods that also work without a token. */
const optionalTokenArgs = token => (token === undefined || token === null ? NO_TOKEN : tokenArgs(token));

// --- Options -----------------------------------------------------------------------

const isPlainObject = value =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** One way to send a command that is about `firstKey`, whichever client was given. */
function resolveSend({ client, sendCommand }) {
  const isGiven = value => value !== undefined && value !== null;
  if (isGiven(client) === isGiven(sendCommand)) throw new TypeError("marque: redis store needs either client or sendCommand");
  if (typeof sendCommand === "function") return args => sendCommand(args);
  if (isGiven(sendCommand)) throw new TypeError("marque: redis store sendCommand must be a function");
  const isObject = typeof client === "object"; // a function has a call() too, but not a client's
  // ioredis comes first: it has a sendCommand() too, which takes a Command object.
  if (isObject && typeof client.call === "function" && client.call !== Function.prototype.call) {
    return ([command, ...rest]) => client.call(command, ...rest);
  }
  if (isObject && typeof client.sendCommand === "function") {
    // Never from a replica: it may not know of a purge yet. In node-redis, a cluster's
    // sendCommand() takes a key first and a sentinel's does not, nor does that of a
    // client from its acquire(), which has a release() instead of getSentinelNode().
    const { length } = client.sendCommand;
    const isCluster = "slots" in client || "masters" in client || typeof client.getNodeClientForKey === "function" || length >= 4;
    const isSentinel = typeof client.getSentinelNode === "function" || (typeof client.release === "function" && length === 3);
    if (!isCluster && isSentinel) return args => client.sendCommand(false, args);
    return isCluster || length === 3 ? (args, firstKey) => client.sendCommand(firstKey, false, args) : args => client.sendCommand(args);
  }
  throw new TypeError("marque: redis store client must provide sendCommand(args) or call(command, ...args)");
}

function normalizeOptions(options) {
  if (!isPlainObject(options)) throw new TypeError("marque: redis store options must be a plain object");
  for (const name of Object.keys(options)) {
    if (!OPTION_NAMES.has(name)) throw new TypeError(`marque: unknown redis store option ${JSON.stringify(name)}`);
  }
  const limits = {};
  for (const [name, [min, max]] of Object.entries(OPTION_RANGES)) {
    const value = options[name] ?? DEFAULT_REDIS_STORE_OPTIONS[name];
    if (options[name] === null || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new TypeError(`marque: redis store ${name} must be an integer from ${min} to ${max}`);
    }
    limits[name] = value;
  }
  if (options.generationTtlMs === undefined) {
    limits.generationTtlMs = Math.min(MAX_KEY_TTL_MS, Math.max(limits.generationTtlMs, limits.maxTtlMs + GENERATION_MARGIN_MS));
  }
  const { keyPrefix = DEFAULT_REDIS_STORE_OPTIONS.keyPrefix, now = () => Date.now() } = options;
  if (typeof keyPrefix !== "string" || !KEY_PREFIX.test(keyPrefix)) {
    throw new TypeError('marque: redis store keyPrefix must be 1 to 64 letters, digits, ".", "_", ":" or "-"');
  }
  if (typeof now !== "function") throw new TypeError("marque: redis store now must be a function");
  return {
    ...limits, keyPrefix, now, send: resolveSend(options),
    defaultScope: normalizeScope({ namespace: options.namespace, version: options.version }),
  };
}

/** The scope's readable hash tag. The hash keeps apart what shortening and replacing make alike. */
function scopeTag(scope) {
  const [namespace, version] = [scope.namespace, scope.version].map(part => part.replaceAll(":", "-").slice(0, 23));
  return `${namespace}_${version}_${sha256Hex(scopeKey(scope)).slice(0, 16)}`;
}

/** The path of a canonical URL. Taken from there, so that no caller can count a page under another path. */
function pathOf(canonicalUrl) {
  try {
    return new URL(canonicalUrl).pathname;
  } catch {
    throw new TypeError("marque: redis store needs a canonical URL"); // the original error holds the URL
  }
}

const pathField = pathname => `p:${urlBucket(pathname, PATH_EPOCH_BUCKETS)}`;

/**
 * True only for an object createRedisCacheStore() returned, also that of another copy of this module.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRedisCacheStore(value) {
  return hasBrand(value, REDIS_STORE_BRAND) && isCacheStore(value);
}

/**
 * Create a store that shares pages and purges between instances through Redis or
 * Valkey, for the `store` option of createCompactHtmlCache(). It opens no
 * connection and sends nothing until it is used.
 *
 * Every method takes the scope in its last argument, `{ scope: { namespace,
 * version } }`, and uses the store's own when there is none. A method rejects when
 * Redis fails, does not answer in time or answers with something unusable. The
 * error's `code` says which, and nothing in it comes from Redis or the page.
 *
 * It limits each page, not their number: that is up to the server's `maxmemory`.
 * @param {object} options limits as in DEFAULT_REDIS_STORE_OPTIONS, plus:
 * @param {object} [options.client] a connected node-redis client, pool, sentinel or cluster, or an ioredis one
 * @param {(args: string[]) => Promise<unknown>} [options.sendCommand] instead of `client`: sends one command
 * @param {string} [options.keyPrefix] start of every key
 * @param {string} [options.namespace] scope for calls that name none
 * @param {string} [options.version] likewise
 * @param {() => number} [options.now] epoch milliseconds, the same clock as the cache's
 */
export function createRedisCacheStore(options) {
  const config = normalizeOptions(options);
  const { maxTtlMs, generationTtlMs, operationTimeoutMs, send } = config;

  const clock = () => {
    try {
      return config.now();
    } catch {
      return NaN;
    }
  };
  const timeArg = (nowMs = clock()) => (Number.isFinite(nowMs) ? String(nowMs) : "");

  // --- Commands --------------------------------------------------------------

  /** Run a script, sending its text only when the server does not know it. Rejects with a storeError(). */
  async function run({ name, sha, source }, keys, args) {
    const tail = [String(keys.length), ...keys, ...args];
    let isOver = false;
    const attempt = async (...command) => {
      const reply = await send([...command, ...tail], keys[0]);
      if (reply instanceof Error) throw reply;
      return { reply };
    };
    const work = attempt("EVALSHA", sha).catch(error => {
      if (isOver || !messageOf(error).includes("NOSCRIPT")) throw error;
      return attempt("EVAL", source);
    });
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(resolve, operationTimeoutMs, null);
      timer?.unref?.();
    });
    let outcome;
    try {
      outcome = await Promise.race([work, timeout]);
    } catch (error) {
      throw storeError(name, failureCode(error));
    } finally {
      isOver = true;
      clearTimeout(timer);
      work.catch(() => {}); // it may still fail after the timeout
    }
    if (outcome === null) throw storeError(name, "timeout");
    return outcome.reply;
  }

  /** The keys and leading arguments of every script about this page, or about the whole scope. */
  function target(scope, { canonicalUrl = null, pathname = null, ttlMs = 0 } = {}) {
    const tag = scopeTag(scope === undefined ? config.defaultScope : normalizeScope(scope));
    const base = `${config.keyPrefix}:{${tag}}`;
    // An option that is too short for this page is not kept to: the purges must outlive it.
    const lifetimeMs = Math.min(MAX_KEY_TTL_MS, ttlMs > generationTtlMs ? ttlMs + GENERATION_MARGIN_MS : generationTtlMs);
    const path = canonicalUrl === null ? pathname ?? "" : pathOf(canonicalUrl);
    const url = canonicalUrl ?? "";
    const bucket = urlBucket(url, URL_EPOCH_BUCKETS);
    return {
      keys: canonicalUrl === null ? [`${base}:g`] : [`${base}:g`, `${base}:u:${sha256Hex(url).slice(0, 32)}`],
      head: [randomHex(8), pathField(path), `u:${bucket}`, String(lifetimeMs), url, `w:${bucket}`],
    };
  }

  /** Run a script about a page, a path or the scope, and return what `read` makes of its reply. */
  async function ask(script, { keys, head }, args, read) {
    const reply = await run(script, keys, [...head, ...args]);
    const result = read(reply);
    if (result === null) throw storeError(script.name, "invalid_reply");
    return result;
  }

  // --- Entries ---------------------------------------------------------------

  /** An entry from its two fields, or null when it cannot be one. The cache checks everything else. */
  function decodeEntry(metaReply, bodyReply) {
    const [meta, body] = [toText(metaReply), toText(bodyReply)];
    if (meta === null || body === null || body.length > base64Length(config.maxEntryBytes)) return null;
    const bodyBytes = decodeBase64(body);
    return bodyBytes && deserializeEntry(meta, bodyBytes);
  }

  /** The entry as a record that may be stored, or the reason why not. */
  function checkEntry(entry, { token, maxEntryBytes = Infinity }) {
    const record = toEntryRecord(entry);
    if (!record) return { reason: "invalid_entry" };
    const args = optionalTokenArgs(token);
    if (!args) return { reason: "invalidated" };
    if (record.sizeBytes > Math.min(maxEntryBytes, config.maxEntryBytes)) return { reason: "too_large" };
    return { record, token: args };
  }

  /** How long Redis must keep the entry: until nobody can use it any more, not even to revalidate it. */
  function lifetimeOf({ staleUntilMs, responseTimeMs }, nowMs) {
    const remainingMs = staleUntilMs - (Number.isFinite(nowMs) ? nowMs : responseTimeMs);
    return Math.min(maxTtlMs, Math.max(1, Math.ceil(remainingMs)));
  }

  const refuse = (reason, more) => ({ stored: false, reason, evicted: 0, invalidated: 0, ...more });

  // --- Methods ---------------------------------------------------------------

  /** Supersede, and tell whether that was refused because the token is not current: `{ invalidated, isTokenStale }`. */
  async function supersedeWithToken(canonicalUrl, { scope, token, varySignature, variantKey, etag = null, order } = {}) {
    if (!isCount(order) || typeof varySignature !== "string" || typeof variantKey !== "string") {
      throw new TypeError("marque: redis store supersede needs an order, varySignature and variantKey");
    }
    const args = optionalTokenArgs(token);
    if (!args) return { invalidated: 0, isTokenStale: true };
    return ask(SUPERSEDE, target(scope, { canonicalUrl, ttlMs: maxTtlMs }), [
      ...args, String(order), varySignature, variantId(variantKey), variantKey, etag ?? "", String(maxTtlMs),
    ], reply => {
      const [invalidated, refused] = Array.isArray(reply) ? [reply[0], reply[1]].map(toCount) : [null, null];
      return invalidated === null || refused === null ? null : { invalidated, isTokenStale: refused === 1 };
    });
  }

  const store = {
    /**
     * The stored variant that `varyValues` selects, or every variant when there are
     * none. An expired one comes back too while it can be revalidated.
     */
    async getUrl(canonicalUrl, { scope, varyValues, nowMs } = {}) {
      const selection = varyValues instanceof Map ? ["1", ...[...varyValues].flat().map(String)] : ["0"];
      return ask(GET_URL, target(scope, { canonicalUrl }), [timeArg(nowMs), ...selection], reply => {
        if (!Array.isArray(reply) || reply.length < 5 || reply.length % 2 === 0) return null;
        const evicted = toCount(reply[4]);
        const token = toToken(reply);
        if (evicted === null || (token === null && (toText(reply[0]) !== "" || reply.length > 5))) return null;
        const entries = [];
        for (let i = 5; i < reply.length; i += 2) {
          const entry = decodeEntry(reply[i], reply[i + 1]);
          if (entry) entries.push(entry);
        }
        return { entries, token: token && Object.freeze(token), evicted };
      });
    },

    /** Call before every upstream fetch whose answer may be stored: gives it its place in the order. */
    async beginFetch(canonicalUrl, { scope } = {}) {
      const { keys: [generationKey], head } = target(scope, { canonicalUrl });
      return ask(BEGIN_FETCH, { keys: [generationKey], head }, [], reply => {
        const token = Array.isArray(reply) ? toToken(reply) : null;
        const order = token && toCount(reply[4]);
        return order === null ? null : Object.freeze({ ...token, order });
      });
    },

    /** Store a page, unless it was purged since `token` or something newer is known. */
    async put(entry, context = {}) {
      const { record, token, reason } = checkEntry(entry, context);
      if (!record) return refuse(reason);
      const { canonicalUrl, varySignature, variantKey, order } = record;
      const { scope, maxVariantsPerUrl = Infinity, nowMs = clock() } = context;
      if (nowMs > record.staleUntilMs) {
        // Too late to use, but it still outdates what is stored, unless that is from after a purge.
        const { invalidated, isTokenStale } = await supersedeWithToken(canonicalUrl, {
          scope, token: context.token, varySignature, variantKey, etag: null, order,
        });
        return isTokenStale ? refuse("invalidated") : refuse("expired", { invalidated });
      }
      const ttlMs = lifetimeOf(record, nowMs);
      const variantLimit = Math.max(1, Math.min(maxVariantsPerUrl, config.maxVariantsPerUrl));
      return ask(PUT, target(scope, { canonicalUrl, ttlMs }), [
        ...token, String(order), varySignature, record.splitting.join(","), variantId(variantKey), variantKey, String(variantLimit),
        String(ttlMs), String(maxTtlMs), serializeEntryMeta(record), encodeBase64(record.bodyBytes),
        record.lineageId, record.etag ?? "", String(record.staleUntilMs),
      ], reply => {
        if (!Array.isArray(reply)) return null;
        const [stored, evicted, invalidated] = [reply[0], reply[2], reply[3]].map(toCount);
        const why = toText(reply[1]);
        if (stored === 0 && why) return refuse(why);
        const current = toToken(reply.slice(4, 8));
        if (stored !== 1 || evicted === null || invalidated === null || !current) return null;
        return { stored: true, evicted, invalidated, token: Object.freeze(current) };
      });
    },

    /** Replace an entry by its renewed self, if it still is the one the origin confirmed. Its stored body stays as it is. */
    async renew(entry, context = {}) {
      const { record, token, reason } = checkEntry(entry, context);
      if (!record) return refuse(reason);
      const { scope, expectedLineageId, expectedEtag, expectedVarySignature, baseOrder, nowMs = clock() } = context;
      const { canonicalUrl, variantKey } = record;
      const ttlMs = lifetimeOf(record, nowMs);
      return ask(RENEW, target(scope, { canonicalUrl, ttlMs }), [
        ...token, String(record.order), String(expectedVarySignature), variantId(variantKey), variantKey,
        String(expectedLineageId), expectedEtag ?? "", isCount(baseOrder) ? String(baseOrder) : "",
        String(ttlMs), String(maxTtlMs), serializeEntryMeta(record), String(base64Length(record.bodyBytes.byteLength)), String(record.staleUntilMs),
      ], reply => {
        if (!Array.isArray(reply)) return null;
        const stored = toCount(reply[0]);
        const why = toText(reply[1]);
        const current = toToken(reply.slice(stored === 1 ? 2 : 4));
        if (stored === 1) return current && { stored: true, entry: record, evicted: 0, token: Object.freeze(current) };
        if (stored !== 0 || !why) return null;
        if (why !== "newer_same_lineage" && why !== "concurrent_same_lineage") return refuse(why);
        const held = decodeEntry(reply[2], reply[3]);
        return held && current && refuse(why, { entry: held, token: Object.freeze(current) });
      });
    },

    /**
     * An answer that is not stored outdates older entries and writes. Other variants and
     * newer pages stay. With the `token` of its fetch, it changes nothing after a purge.
     */
    async supersede(canonicalUrl, context) {
      const { invalidated } = await supersedeWithToken(canonicalUrl, context);
      return { invalidated };
    },

    /**
     * Forget all variants of a page. Returns how many. With the `token` of a fetch, for
     * what its answer has shown, it changes nothing when the page was purged since.
     */
    async invalidateUrl(canonicalUrl, { scope, token } = {}) {
      const args = optionalTokenArgs(token);
      return args ? ask(INVALIDATE_URL, target(scope, { canonicalUrl }), args, toCount) : 0;
    },

    /** Forget a path on every origin. Returns null: the pages are not looked for, so nobody knows how many there were. */
    async invalidatePath(pathname, { scope } = {}) {
      if (typeof pathname !== "string") throw new TypeError("marque: redis store needs a pathname");
      await ask(INVALIDATE_PATH, target(scope, { pathname }), [], toCount);
      return null;
    },

    /** Forget the whole scope. */
    async clear({ scope } = {}) {
      await ask(CLEAR, target(scope), [], toCount);
    },

    /** Whether a copy read earlier is still what is stored. */
    async validate(canonicalUrl, { scope, variantKey, token, lineageId, order, nowMs } = {}) {
      const args = tokenArgs(token);
      const time = nowMs === undefined ? clock() : nowMs;
      if (!args || typeof variantKey !== "string" || typeof lineageId !== "string" || !isCount(order) || !Number.isFinite(time)) return { valid: false };
      return ask(VALIDATE, target(scope, { canonicalUrl }), [
        ...args, variantId(variantKey), lineageId, String(order), String(time),
      ], reply => {
        const answer = toCount(reply);
        return answer === 0 || answer === 1 ? { valid: answer === 1 } : null;
      });
    },

    /** With a `lineageId` and `order`, only that exact entry is deleted, not one that has replaced it. */
    async deleteEntry(canonicalUrl, variantKey, { scope, lineageId, order } = {}) {
      const deleted = await ask(DELETE_ENTRY, target(scope, { canonicalUrl }), [
        variantId(variantKey), lineageId ?? "", order === undefined ? "" : String(order),
      ], toCount);
      return deleted === 1;
    },

    /** Always null: counting a shared store would mean looking at every key. */
    stats: () => null,
  };
  // Not enumerable, so that a changed copy of the store is not taken for it.
  Object.defineProperty(store, REDIS_STORE_BRAND, { value: true });
  return Object.freeze(store);
}
