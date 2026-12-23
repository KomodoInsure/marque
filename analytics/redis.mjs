// A Redis or Valkey Streams driver for ./queue.mjs. Standard Web APIs only: you
// bring the client. Needs Redis 6.2 or later, or any Valkey, and permission to
// run EVAL.
//
// A message's receipt names the consumer and delivery count that hold it. Every
// ack, nack and dead letter checks both in the same script that makes the change,
// so a worker that stalled past its lease cannot touch the message once another
// has claimed it, even one with the same consumer name.
// Nothing is ever trimmed: MAXLEN would silently evict messages that were already
// confirmed as stored. A full stream refuses the next message instead.
// Redis error text is matched against known codes and never passed on: it can
// hold addresses, credentials and data.
import { formatTimestamp } from "./schema.mjs";
import { serializeQueueEnvelope } from "./queue.mjs";

/** `deadLetterStream` and `retryKey` are not here: their defaults follow `stream` and `group`. */
export const REDIS_QUEUE_DEFAULTS = Object.freeze({
  stream: "marque:analytics:events",
  group: "marque-analytics-workers",
  consumer: null,
  maxLen: 100_000,
  deadLetterMaxLen: 10_000,
  deleteOnAck: true,
  fieldName: "body",
  maxBlockMs: 5_000,
});

/** UTF-8 bytes of a message body kept in its dead letter. */
export const MAX_DLQ_BODY_BYTES = 16_384;

// Visible ASCII, like the names Redis tools print unescaped.
const REDIS_NAME = /^[\x21-\x7e]{1,256}$/;
const FIELD_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const STREAM_ID = /^\d+-\d+$/;
const START_ID = /^(?:-|\(?\d+(?:-\d+)?)$/;
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,128}$/;

const DLQ_FIELDS = Object.freeze([
  "truncated", "reason", "status", "deliveryCount", "exhausted", "poison", "idempotencyKey", "originalStream", "originalId", "deadLetteredAt",
]);

const MAX_MESSAGES = 1_000;
const MAX_DELAY_MS = 12 * 3_600_000;
const MIN_RETRY_TTL_MS = 3_600_000;
/** Pending entries one claim looks at: this many pages of this size. */
const SCAN_PAGE = 100;
const SCAN_PAGES = 10;

// --- Scripts -------------------------------------------------------------------
// Lua 5.1. KEYS: the stream, the retry schedule, then the dead-letter stream.

/** Return early unless the receipt still holds the message. ARGV: group, id, consumer, delivery count. */
const FENCE = `
local held = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)[1]
if not held then return {0, 'not_pending'} end
if held[2] ~= ARGV[3] or tonumber(held[4]) ~= tonumber(ARGV[4]) then return {0, 'lease_lost'} end
`;

/** Refuse a message when the stream is full. ARGV: length cap, then the entry's fields and values. */
const ENQUEUE_SCRIPT = `-- marque:enqueue
if redis.call('XLEN', KEYS[1]) >= tonumber(ARGV[1]) then return {0, 'overloaded'} end
return {1, redis.call('XADD', KEYS[1], '*', unpack(ARGV, 2))}`;

// Redis does not roll a script back. HDEL comes first so that a failure at any
// later step leaves the message pending, to be claimed when its lease ends.
const ACK_SCRIPT = `-- marque:ack${FENCE}
redis.call('HDEL', KEYS[2], ARGV[2])
local acked = redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
if ARGV[5] == '1' then redis.call('XDEL', KEYS[1], ARGV[2]) end
return {acked, 'acked'}`;

/** ARGV[5]: delete the original. ARGV[6]: length cap or ''. Then the entry's fields and values. */
const DEAD_LETTER_SCRIPT = `-- marque:dead_letter${FENCE}
if ARGV[6] ~= '' and redis.call('XLEN', KEYS[3]) >= tonumber(ARGV[6]) then return {0, 'dlq_full'} end
redis.call('HDEL', KEYS[2], ARGV[2])
local stored = redis.call('XADD', KEYS[3], '*', unpack(ARGV, 7))
redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
if ARGV[5] == '1' then redis.call('XDEL', KEYS[1], ARGV[2]) end
return {1, stored}`;

/**
 * ARGV[5]: when the retry is due, as `i:<delay>` or as epoch milliseconds. ARGV[6]:
 * how long the schedule must live. A shorter delay never shortens it. A delay is
 * stored as `i:<idle time at which it ends>`: the server alone counts idle time, so
 * no worker's clock matters.
 */
const NACK_SCRIPT = `-- marque:nack${FENCE}
local schedule = ARGV[5]
if string.sub(schedule, 1, 2) == 'i:' then
  local idle = math.max(0, tonumber(held[3]) or 0)
  schedule = 'i:' .. tostring(idle + tonumber(string.sub(schedule, 3)))
end
redis.call('HSET', KEYS[2], ARGV[2], schedule)
if redis.call('PTTL', KEYS[2]) < tonumber(ARGV[6]) then redis.call('PEXPIRE', KEYS[2], ARGV[6]) end
return {1, 'scheduled'}`;

/**
 * Claim messages whose scheduled retry is due, and unscheduled ones whose lease
 * has ended. One that is scheduled for later is not touched, so its delivery
 * count does not grow. A schedule is an idle time (`i:<ms>`) or, from an earlier
 * version or a `now` hook, epoch milliseconds. One that cannot be read counts as none.
 * A message someone deleted from the stream has lost its body and is removed. ARGV: group, consumer, lease, now, start, limit, page size, pages.
 */
const CLAIM_SCRIPT = `-- marque:claim
local group, consumer = ARGV[1], ARGV[2]
local lease, now = tonumber(ARGV[3]), tonumber(ARGV[4])
local cursor, limit = ARGV[5], tonumber(ARGV[6])
local size, pages = tonumber(ARGV[7]), tonumber(ARGV[8])
local wrapped = cursor == '-'
local claimed, seen = {}, {}
while #claimed < limit and pages > 0 do
  pages = pages - 1
  local pending = redis.call('XPENDING', KEYS[1], group, cursor, '+', size)
  for _, entry in ipairs(pending) do
    if #claimed >= limit then break end
    local id = entry[1]
    cursor = '(' .. id
    local idle = tonumber(entry[3]) or 0
    local raw = redis.call('HGET', KEYS[2], id)
    local threshold = raw and string.sub(raw, 1, 2) == 'i:' and tonumber(string.sub(raw, 3)) or nil
    local due = raw and threshold == nil and tonumber(raw) or nil
    local ready
    if threshold then
      ready = idle >= threshold
    elseif due then
      ready = due <= now
    else
      ready = idle >= lease
    end
    if ready and not seen[id] then
      seen[id] = true
      local item = redis.call('XCLAIM', KEYS[1], group, consumer, 0, id)[1]
      redis.call('HDEL', KEYS[2], id)
      if item and item[2] then
        claimed[#claimed + 1] = {id, tonumber(entry[4]) + 1, item[2]}
      else
        redis.call('XACK', KEYS[1], group, id)
      end
    end
  end
  if #claimed < limit and #pending < size then
    cursor = '-'
    if wrapped then break end
    wrapped = true
  end
end
return {cursor, claimed}`;

// --- Errors --------------------------------------------------------------------

/** Reasons for the code that starts a Redis or Valkey error reply. */
const REASON_BY_PREFIX = new Map([
  ...["OOM", "LOADING", "BUSY", "TRYAGAIN", "CLUSTERDOWN", "MAXCLIENTS"].map(prefix => [prefix, "queue_overloaded"]),
  ...["NOAUTH", "WRONGPASS", "NOPERM"].map(prefix => [prefix, "queue_auth_failed"]),
  ...["WRONGTYPE", "CROSSSLOT", "MOVED", "ASK"].map(prefix => [prefix, "queue_misconfigured"]),
  ...["READONLY", "MASTERDOWN", "MISCONF", "NOREPLICAS", "NOGROUP"].map(prefix => [prefix, "queue_unavailable"]),
]);
/** The same for replies that start with the generic ERR, or did before a script's locations were removed. */
const REASON_BY_TEXT = [
  [/max number of clients/i, "queue_overloaded"],
  [/invalid password|without any password|invalid username-password/i, "queue_auth_failed"],
  // A command in a script that the user may not run: Redis 7 and later, then 6.2.
  [/acl failure|no permissions|user executing the script can't/i, "queue_auth_failed"],
  [/syntax error|unknown (?:sub)?command|wrong number of arguments/i, "queue_misconfigured"],
];
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT"]);
const CONNECTION_CODES = new Set([
  "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EPIPE", "NR_CLOSED",
]);
// Clients report a lost connection as a plain Error with a sentence of their own.
const CONNECTION_TEXT = /\b(?:connection|socket|stream isn't writeable|max retries per request|client is (?:closed|offline))\b/i;
// Before Redis 7 a script reports a command's error inside its own, with one or more locations.
const SCRIPT_ERROR = /^ERR Error running script .*?(?:@user_script: ?\d+: )+-?/;

const RETRYABLE_REASONS = new Set(["queue_timeout", "queue_overloaded", "queue_unavailable", "queue_error"]);

/** Read one property of an untrusted value. */
function read(value, name) {
  try {
    return value?.[name];
  } catch {
    return undefined;
  }
}

/** A fixed reason for a client's error, and the reply code that started it. The text goes no further. */
function classifyRedisError(error) {
  const [name, code, raw] = [read(error, "name"), read(error, "code"), read(error, "message")];
  const text = typeof raw === "string" ? raw.replace(SCRIPT_ERROR, "") : "";
  const prefix = /^-?([A-Z]+)(?= |$)/.exec(text)?.[1] ?? null;
  const isGeneric = prefix === "ERR" || (prefix === null && text !== raw);
  const byText = isGeneric ? REASON_BY_TEXT.find(([pattern]) => pattern.test(text))?.[1] : undefined;
  let reason = REASON_BY_PREFIX.get(prefix) ?? byText;
  if (reason === undefined) {
    if (name === "TimeoutError" || name === "AbortError" || TIMEOUT_CODES.has(code) || /^command timed out/i.test(text)) {
      reason = "queue_timeout";
    } else {
      const isConnection = CONNECTION_CODES.has(code) || (prefix === null && CONNECTION_TEXT.test(text));
      reason = isConnection ? "queue_unavailable" : "queue_error";
    }
  }
  return { reason, prefix };
}

const refused = (reason, retryable = RETRYABLE_REASONS.has(reason)) => ({ ok: false, reason, retryable });

/** An error that only says which fixed reason applies. The worker reads its `code`. */
function driverError(reason) {
  const error = new Error("marque: Redis queue command failed");
  error.name = "RedisQueueError";
  error.code = reason;
  return error;
}

// --- Replies -------------------------------------------------------------------

/** Text of a reply, which some clients return as bytes; null for anything else. */
function toText(value) {
  if (typeof value === "string") return value;
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : null;
}

/** A non-negative integer reply, which some clients return as text or a BigInt; null for anything else. */
function toCount(value) {
  const text = typeof value === "number" || typeof value === "bigint" ? String(value) : toText(value);
  const count = text !== null && /^\d+$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(count) ? count : null;
}

const toStreamId = value => {
  const id = toText(value);
  return id !== null && STREAM_ID.test(id) ? id : null;
};

/** A script's `{status, detail}` reply, with nulls for anything else. */
const readStatus = reply => (Array.isArray(reply) ? [toCount(reply[0]), toText(reply[1])] : [null, null]);

/** Key-value pairs of a RESP3 map, as a Map or an object, or of a RESP2 array, nested or flat. */
function toPairs(value) {
  if (value instanceof Map) return [...value];
  if (Array.isArray(value)) {
    if (value.every(Array.isArray)) return value;
    return value.flatMap((key, i) => (i % 2 === 0 ? [[key, value[i + 1]]] : []));
  }
  return value !== null && typeof value === "object" ? Object.entries(value) : [];
}

// --- Options -------------------------------------------------------------------

function fail(name, rule) {
  throw new TypeError(`marque: Redis queue option "${name}" must be ${rule}`);
}

function matching(options, name, pattern, fallback = REDIS_QUEUE_DEFAULTS[name]) {
  const value = options[name] ?? fallback;
  if (typeof value !== "string" || !pattern.test(value)) {
    fail(name, pattern === FIELD_NAME ? "1 to 64 letters, digits, dots, dashes or underscores" : "1 to 256 visible ASCII characters");
  }
  return value;
}

function boundedInteger(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(name, `an integer from ${min} to ${max}`);
  return value;
}

/** A stream length cap, or null for none. */
function lengthCap(options, name, fallback = REDIS_QUEUE_DEFAULTS[name]) {
  const value = options[name] === undefined ? fallback : options[name];
  return value === null ? null : boundedInteger(value, name, 1, Number.MAX_SAFE_INTEGER);
}

/**
 * One way to send a command, whichever client was given: `(args, signal, firstKey)`.
 * Always to a primary: a replica can lag behind an ACK or a claim.
 */
function resolveSend({ sendCommand, client }) {
  if (typeof sendCommand === "function") return (args, signal) => sendCommand(args, { signal });
  if (sendCommand == null && client !== null && typeof client === "object") {
    const canCall = typeof client.call === "function";
    // ioredis also has a sendCommand(), but it takes a Command object, not an array.
    const isIoredis = canCall && typeof client.defineCommand === "function";
    if (typeof client.sendCommand === "function" && !isIoredis) {
      // node-redis has three signatures. The false means "not read-only"; Sentinel takes no key.
      // A lease from sentinel.acquire() has no getSentinelNode(), only release() and Sentinel's signature.
      const isSentinel =
        typeof client.getSentinelNode === "function" ||
        (typeof client.release === "function" && !("slots" in client) && !("masters" in client) && client.sendCommand.length === 3);
      if (isSentinel) return args => client.sendCommand(false, args);
      const isCluster = "slots" in client || "masters" in client || client.sendCommand.length >= 3;
      return isCluster ? (args, _, firstKey) => client.sendCommand(firstKey, false, args) : args => client.sendCommand(args);
    }
    if (canCall) return ([command, ...rest]) => client.call(command, ...rest);
  }
  throw new TypeError('marque: Redis queue needs a "sendCommand" function, or a "client" with sendCommand or call');
}

/**
 * A queue driver on a Redis or Valkey stream and consumer group, for
 * createQueueSink() and createQueueWorker(). It throws on a bad configuration,
 * with a fixed message.
 *
 * `enqueue`, `ack`, `nack` and `deadLetter` never reject: they resolve to
 * `{ ok: true, ... }` or `{ ok: false, reason }`. The others throw an error whose
 * `code` is the reason. A message settled with a stale receipt fails as
 * `queue_lease_lost` and changes nothing.
 *
 * - Pass a node-redis client from createClient(), createCluster() or
 *   createSentinel(), or an ioredis client, as it is. Commands go to primaries only.
 * - Give the worker its own client: `receive` blocks its connection.
 * - Give each running worker its own `consumer` name, such as its host name.
 * - On Redis Cluster, put a hash tag in the stream name, such as
 *   `{marque}:events`, so that the stream, the retry schedule and the dead-letter
 *   stream share a slot. A `retryKey` or `deadLetterStream` of your own needs the
 *   same tag. The default stream name has none: consuming from it on a cluster fails
 *   as `queue_misconfigured`.
 * - Size `maxLen` for the longest outage you want to survive, and use the
 *   `noeviction` memory policy. Past either limit, events fail as `queue_overloaded`.
 * @param {object} options
 * @param {(args: string[], options: { signal?: AbortSignal }) => Promise<unknown>} [options.sendCommand]
 * @param {object} [options.client] instead of sendCommand: a connected node-redis or ioredis client
 * @param {string} [options.stream]
 * @param {string} [options.group]
 * @param {string | null} [options.consumer] required to receive, not to enqueue
 * @param {string | null | false} [options.deadLetterStream] default `<stream>:dlq`; null
 *   or false turns dead letters off, and such messages then stay pending
 * @param {string} [options.retryKey] hash with the retry times; default `<stream>:retry:<group>`
 * @param {number | null} [options.maxLen] refuse new messages at this stream length;
 *   null for no cap, which is the default when `deleteOnAck` is false
 * @param {number | null} [options.deadLetterMaxLen] at this length dead letters are
 *   refused, and such messages stay pending; null for no cap
 * @param {boolean} [options.deleteOnAck] delete finished entries. Set it to false if the
 *   stream has another consumer group, and trim the stream yourself
 * @param {string} [options.fieldName] entry field that holds the envelope
 * @param {number} [options.maxBlockMs] cap on how long `receive` blocks
 * @param {() => number} [options.now] epoch milliseconds, for tests. Retries are then due by
 *   this clock, which all workers must share, and not by the server's idle time
 * @returns {object}
 */
export function createRedisQueue(options) {
  if (options === null || typeof options !== "object") throw new TypeError("marque: Redis queue options must be an object");
  const send = resolveSend(options);
  const stream = matching(options, "stream", REDIS_NAME);
  const group = matching(options, "group", REDIS_NAME);
  const consumer = options.consumer == null ? null : matching(options, "consumer", REDIS_NAME);
  const hasDeadLetters = options.deadLetterStream !== null && options.deadLetterStream !== false;
  const deadLetterStream = hasDeadLetters ? options.deadLetterStream ?? `${stream}:dlq` : null;
  if (hasDeadLetters && options.deadLetterStream !== undefined) matching(options, "deadLetterStream", REDIS_NAME);
  const retryKey = options.retryKey == null ? `${stream}:retry:${group}` : matching(options, "retryKey", REDIS_NAME);
  if (new Set([stream, deadLetterStream, retryKey]).size !== 3) fail("stream", "different from the dead-letter stream and the retry key");
  const deadLetterMaxLen = lengthCap(options, "deadLetterMaxLen");
  const { deleteOnAck = REDIS_QUEUE_DEFAULTS.deleteOnAck, now } = options;
  if (typeof deleteOnAck !== "boolean") fail("deleteOnAck", "a boolean");
  // Finished entries that are kept would count towards the cap until it refused every event.
  const maxLen = lengthCap(options, "maxLen", deleteOnAck ? REDIS_QUEUE_DEFAULTS.maxLen : null);
  if (now != null && typeof now !== "function") fail("now", "a function");
  const fieldName = matching(options, "fieldName", FIELD_NAME);
  if (fieldName === "v" || DLQ_FIELDS.includes(fieldName)) fail("fieldName", "different from the entry's other fields");
  const maxBlockMs = boundedInteger(options.maxBlockMs ?? REDIS_QUEUE_DEFAULTS.maxBlockMs, "maxBlockMs", 1, 30_000);

  const hasClock = typeof now === "function";

  /** Where the next claim starts, so that a long pending list is read to its end. */
  let claimCursor = "-";

  const safeNow = () => {
    let ms;
    try {
      ms = now?.();
    } catch {
      // A broken clock hook means the system's.
    }
    return Math.round(Number.isFinite(ms) ? ms : Date.now());
  };

  /**
   * Send one command. Resolves to `{ reply }`, or to `{ reason, prefix }` when it
   * failed. Never rejects. `firstKey` picks the Cluster node. It is the stream for
   * scripts too, because all their keys have to share its slot.
   */
  async function run(args, signal, firstKey = stream) {
    if (read(signal, "aborted") === true) return { reason: "queue_timeout", prefix: null };
    try {
      const reply = await send(args, signal, firstKey);
      return reply instanceof Error ? classifyRedisError(reply) : { reply };
    } catch (error) {
      return classifyRedisError(error);
    }
  }

  /** Run a script. EVAL rather than EVALSHA: it needs no load step after a restart or failover. */
  const evaluate = (script, keys, args, signal) => run(["EVAL", script, String(keys.length), ...keys, ...args.map(String)], signal);

  function requireConsumer() {
    if (consumer !== null) return;
    const error = new TypeError('marque: Redis queue option "consumer" is required to receive messages');
    error.code = "queue_misconfigured";
    throw error;
  }

  const bodyOf = fields => toText(toPairs(fields).find(([key]) => toText(key) === fieldName)?.[1]);

  const createMessage = (id, fields, deliveryCount, reclaimed) => ({
    id, body: bodyOf(fields), deliveryCount, receipt: Object.freeze({ id, consumer, deliveryCount }), reclaimed,
  });

  /** The script arguments that prove a message is still held, or null without a usable receipt. */
  function fenceOf(message) {
    const receipt = read(message, "receipt");
    const [id, owner, deliveryCount] = ["id", "consumer", "deliveryCount"].map(name => read(receipt, name));
    const isUsable = toStreamId(id) !== null && id === read(message, "id") &&
      typeof owner === "string" && REDIS_NAME.test(owner) && Number.isSafeInteger(deliveryCount) && deliveryCount >= 1;
    return isUsable ? [group, id, owner, deliveryCount] : null;
  }

  /** Run a fenced script. Resolves to `{ value }` on success, else to the `{ failure }` to report. */
  async function settle(script, keys, message, args, signal) {
    const fence = fenceOf(message);
    if (fence === null) return { failure: refused("queue_rejected") };
    const { reply, reason } = await evaluate(script, keys, [...fence, ...args], signal);
    if (reason) return { failure: refused(reason) };
    const [status, detail] = readStatus(reply);
    if (status === 0 && detail === "lease_lost") return { failure: refused("queue_lease_lost") };
    return { status, detail };
  }

  /** Create the stream and the group. Safe to repeat. */
  async function init({ signal } = {}) {
    const { reason, prefix } = await run(["XGROUP", "CREATE", stream, group, "0", "MKSTREAM"], signal);
    if (reason && prefix !== "BUSYGROUP") throw driverError(reason);
    return { ok: true };
  }

  /**
   * Store one envelope. Fails as `queue_overloaded` when the stream is full.
   * @param {{ envelope?: object, body?: string }} item from createQueueSink()
   * @returns {Promise<{ ok: true, messageId: string } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function enqueue(item, { signal } = {}) {
    const given = read(item, "body");
    const body = typeof given === "string" ? given : serializeQueueEnvelope(read(item, "envelope"));
    if (body === null) return refused("invalid_event");
    const entry = ["v", "1", fieldName, body];
    const { reply, reason } = maxLen === null
      ? await run(["XADD", stream, "*", ...entry], signal)
      : await evaluate(ENQUEUE_SCRIPT, [stream], [maxLen, ...entry], signal);
    if (reason) return refused(reason);
    const [status, detail] = maxLen === null ? [1, reply] : readStatus(reply);
    if (status === 0 && detail === "overloaded") return refused("queue_overloaded");
    const messageId = status === 1 ? toStreamId(detail) : null;
    return messageId === null ? refused("queue_unconfirmed_ack") : { ok: true, messageId };
  }

  /**
   * Take new messages. Creates a missing group and tries once more.
   * @param {{ maxMessages?: number, waitTimeMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<object[]>}
   */
  async function receive({ maxMessages = 10, waitTimeMs = 1_000, signal } = {}) {
    requireConsumer();
    boundedInteger(maxMessages, "maxMessages", 1, MAX_MESSAGES);
    boundedInteger(waitTimeMs, "waitTimeMs", 0, Number.MAX_SAFE_INTEGER);
    const block = waitTimeMs === 0 ? [] : ["BLOCK", String(Math.min(maxBlockMs, waitTimeMs))];
    const command = ["XREADGROUP", "GROUP", group, consumer, "COUNT", String(maxMessages), ...block, "STREAMS", stream, ">"];
    let result = await run(command, signal);
    if (result.prefix === "NOGROUP") {
      await init({ signal });
      result = await run(command, signal);
    }
    if (result.reason) throw driverError(result.reason);
    if (result.reply == null) return [];
    if (typeof result.reply !== "object") throw driverError("queue_error");
    // An entry whose ID cannot be read stays pending, to be claimed later.
    return toPairs(result.reply).flatMap(([, entries]) => toPairs(entries)).flatMap(([rawId, fields]) => {
      const id = toStreamId(rawId);
      return id === null ? [] : [createMessage(id, fields, 1, false)]; // a new entry's first delivery
    });
  }

  /**
   * Claim messages whose scheduled retry is due, and those a consumer has held
   * for `minIdleMs` without settling, for example because it crashed. Each call
   * continues where the last one stopped.
   * @param {{ maxMessages?: number, minIdleMs?: number, startId?: string, signal?: AbortSignal }} [options]
   *   `startId` reads from there instead, once
   * @returns {Promise<object[]>}
   */
  async function claimPending({ maxMessages = 10, minIdleMs = 30_000, startId, signal } = {}) {
    requireConsumer();
    boundedInteger(maxMessages, "maxMessages", 1, MAX_MESSAGES);
    boundedInteger(minIdleMs, "minIdleMs", 0, Number.MAX_SAFE_INTEGER);
    if (startId !== undefined && (typeof startId !== "string" || !START_ID.test(startId))) fail("startId", "a stream ID");
    const args = [group, consumer, minIdleMs, safeNow(), startId ?? claimCursor, maxMessages, SCAN_PAGE, SCAN_PAGES];
    const { reply, reason, prefix } = await evaluate(CLAIM_SCRIPT, [stream, retryKey], args, signal);
    if (prefix === "NOGROUP") {
      await init({ signal });
      claimCursor = "-";
      return [];
    }
    if (reason) throw driverError(reason);
    const cursor = Array.isArray(reply) ? toText(reply[0]) : null;
    if (cursor === null || !START_ID.test(cursor) || !Array.isArray(reply[1])) throw driverError("queue_error");
    if (startId === undefined) claimCursor = cursor;
    return reply[1].flatMap(entry => {
      const [id, deliveryCount] = Array.isArray(entry) ? [toStreamId(entry[0]), toCount(entry[1])] : [null, null];
      return id === null || deliveryCount === null ? [] : [createMessage(id, entry[2], deliveryCount, true)];
    });
  }

  /**
   * Remove a delivered message. `ackedCount` is 0 when it was already finished.
   * @returns {Promise<{ ok: true, ackedCount: number } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function ack(message, { signal } = {}) {
    const { failure, status, detail } = await settle(ACK_SCRIPT, [stream, retryKey], message, [deleteOnAck ? 1 : 0], signal);
    if (failure) return failure;
    if (status === null || (detail !== "acked" && detail !== "not_pending")) return refused("queue_unconfirmed_ack");
    return { ok: true, ackedCount: status };
  }

  /**
   * Schedule a retry. The message stays pending, and no consumer can claim it
   * before it is due.
   * @returns {Promise<{ ok: true } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function nack(message, { delayMs = 0, signal } = {}) {
    const delay = Number.isFinite(delayMs) ? Math.min(MAX_DELAY_MS, Math.max(0, Math.ceil(delayMs))) : 0;
    const args = [hasClock ? safeNow() + delay : `i:${delay}`, Math.max(delay * 4, MIN_RETRY_TTL_MS)];
    const { failure, status, detail } = await settle(NACK_SCRIPT, [stream, retryKey], message, args, signal);
    if (failure) return failure;
    if (detail === "not_pending") return refused("queue_lease_lost");
    return status === 1 && detail === "scheduled" ? { ok: true } : refused("queue_unconfirmed_ack");
  }

  /**
   * Move a message to the dead-letter stream and acknowledge it, in one step.
   * A body over MAX_DLQ_BODY_BYTES is cut at a character boundary. When the
   * dead-letter stream is full, this fails as `queue_overloaded` and changes nothing.
   * @returns {Promise<{ ok: true, messageId: string, acked: true } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function deadLetter(message, info, { signal } = {}) {
    if (deadLetterStream === null) return refused("dead_letter_disabled");
    const given = read(message, "body");
    const body = typeof given === "string" ? given : "";
    const { read: kept } = new TextEncoder().encodeInto(body, new Uint8Array(MAX_DLQ_BODY_BYTES));
    const text = (name, pattern, fallback) => {
      const value = read(info, name);
      return typeof value === "string" && pattern.test(value) ? value : fallback;
    };
    const flag = name => (read(info, name) === true ? 1 : 0);
    const values = {
      truncated: kept < body.length ? 1 : 0,
      reason: text("reason", REASON_CODE, "unknown"),
      status: toCount(read(info, "status")) ?? "",
      deliveryCount: toCount(read(info, "deliveryCount")) ?? toCount(read(message, "deliveryCount")) ?? "",
      exhausted: flag("exhausted"),
      poison: flag("poison"),
      idempotencyKey: text("idempotencyKey", IDEMPOTENCY_KEY, ""),
      originalStream: stream,
      originalId: read(message, "id"),
      deadLetteredAt: formatTimestamp(read(info, "deadLetteredAt") ?? safeNow()),
    };
    const entry = ["v", 1, fieldName, body.slice(0, kept), ...DLQ_FIELDS.flatMap(name => [name, values[name]])];
    const args = [deleteOnAck ? 1 : 0, deadLetterMaxLen ?? "", ...entry];
    const { failure, status, detail } = await settle(DEAD_LETTER_SCRIPT, [stream, retryKey, deadLetterStream], message, args, signal);
    if (failure) return failure;
    if (status === 0 && detail === "not_pending") return refused("queue_lease_lost"); // finished by another consumer
    if (status === 0 && detail === "dlq_full") return refused("queue_overloaded");
    const messageId = status === 1 ? toStreamId(detail) : null;
    return messageId === null ? refused("queue_unconfirmed_ack") : { ok: true, messageId, acked: true };
  }

  /**
   * Queue depths, for monitoring.
   * @returns {Promise<object>} frozen; `deadLetterLength` is null when dead letters are off
   */
  async function inspect({ signal } = {}) {
    const count = async (args, pick = reply => reply) => {
      const { reply, reason, prefix } = await run(args, signal, args[1]);
      if (prefix === "NOGROUP") return 0; // nothing was ever received
      const value = reason ? null : toCount(pick(reply));
      if (value === null) throw driverError(reason ?? "queue_error");
      return value;
    };
    return Object.freeze({
      stream,
      streamLength: await count(["XLEN", stream]),
      pendingCount: await count(["XPENDING", stream, group], reply => read(reply, 0)),
      deadLetterStream,
      deadLetterLength: deadLetterStream === null ? null : await count(["XLEN", deadLetterStream]),
    });
  }

  return Object.freeze({ name: "redis", init, enqueue, receive, claimPending, ack, nack, deadLetter, inspect });
}
