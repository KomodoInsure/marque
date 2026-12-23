#!/usr/bin/env node
// Drains the durable queue: takes events from a Redis or Valkey stream and POSTs
// each one to your collector, with the Idempotency-Key it was stored with. An
// event leaves the stream only when the collector confirmed it, or together with
// the write of its dead letter.
//
// Run as many workers as you like. No token, URL, header, event, key or error
// text reaches a log entry or an error message.
import { hostname } from "node:os";
import { createHttpSink, HTTP_SINK_DEFAULTS, isValidBearerToken } from "../../analytics/http.mjs";
import { createQueueWorker, QUEUE_WORKER_DEFAULTS } from "../../analytics/queue.mjs";
import { createRedisQueue, REDIS_QUEUE_DEFAULTS } from "../../analytics/redis.mjs";
import { CollectorError, readTokenFile } from "../analytics-collector/collector.mjs";
import {
  checkOptions, connectRedisClient, EXIT_CODES, isMain, notifyReady, parseFlags, parseInteger, parseRedisTarget, parseTokenSource,
  reportFailure, stopRequest, UsageError,
} from "./redis-client.mjs";

/**
 * The library's defaults, except for the retries: those ride out a blip, while this
 * command keeps trying through roughly a day of exponential backoff before it
 * dead-letters a temporary failure.
 */
export const DEFAULT_WORKER_CLI_OPTIONS = Object.freeze({
  stream: REDIS_QUEUE_DEFAULTS.stream,
  group: REDIS_QUEUE_DEFAULTS.group,
  batchSize: QUEUE_WORKER_DEFAULTS.batchSize,
  concurrency: QUEUE_WORKER_DEFAULTS.concurrency,
  waitTimeMs: QUEUE_WORKER_DEFAULTS.waitTimeMs,
  claimIdleMs: QUEUE_WORKER_DEFAULTS.claimIdleMs,
  claimIntervalMs: QUEUE_WORKER_DEFAULTS.claimIntervalMs,
  maxDeliveries: 106,
  defaultRetryDelayMs: 1_000,
  maxRetryDelayMs: 900_000,
  httpMaxTotalMs: HTTP_SINK_DEFAULTS.maxTotalMs,
  shutdownTimeoutMs: 15_000,
});

const MAX_SHUTDOWN_TIMEOUT_MS = 3_600_000;
/** A batch gets this long to start deliveries, or half a shorter lease. Otherwise a tight one would never deliver a claimed event. */
const MIN_START_WINDOW_MS = 1_000;

/** How long a batch may start deliveries: until one could outlast the lease, and never past the lease itself. */
function startWindowMs(claimIdleMs, httpMaxTotalMs) {
  const floor = Math.min(MIN_START_WINDOW_MS, Math.max(1, Math.floor(claimIdleMs / 2)));
  return Math.min(claimIdleMs, Math.max(floor, claimIdleMs - httpMaxTotalMs));
}

const noop = () => undefined;

/** Call each hook, whatever the ones before it did. A throw or a rejection is contained. */
const chainHooks = (...hooks) => value => {
  for (const hook of hooks) {
    try {
      Promise.resolve(hook(value)).catch(noop);
    } catch {
      // The hook's own problem.
    }
  }
};

/**
 * A polling worker that delivers a queue to an HTTPS collector. It throws a
 * TypeError with a fixed message on bad options.
 *
 * One delivery can take as long as the HTTP sink's `maxTotalMs`. `claimIdleMs`,
 * after which another worker may claim the event, must therefore be longer. Make it
 * at least twice as long: a batch starts no delivery that could outlast its lease,
 * and leaves the events it did not get to for a later claim.
 * @param {object} options
 * @param {object} options.queue driver, such as createRedisQueue()
 * @param {string | URL | (() => string | URL)} options.url the collector
 * @param {string | (() => string | null | undefined)} options.token the collector's bearer token
 * @param {boolean} [options.allowLoopbackHttp] also allow http: to 127.0.0.1, localhost and [::1]
 * @param {boolean} [options.requireAckHeader] default true
 * @param {object} [options.httpOptions] further createHttpSink() options
 * @param {object} [options.workerOptions] further createQueueWorker() options. Its `onDelivery`
 *   and `onError` run after `onLog`, not instead of it
 * @param {boolean} [options.allowUnsafeLease] skip the check of `claimIdleMs`, for tests
 * @param {(entry: object) => unknown} [options.onLog] each problem, as fixed codes and numbers. `event` is:
 *   - `delivery_failed`: the collector did not take an event. `action` says what happens to it
 *   - `settle_failed`: the queue did not record the outcome, so the event stays there
 *   - `queue_error`: the queue could not be read
 * @returns {{ start: Function, stop: Function, drainOnce: Function, stats: Function }}
 */
export function createDrainWorker(options) {
  if (options === null || typeof options !== "object") throw new TypeError("marque: drain worker options must be an object");
  const { queue, url, token, allowLoopbackHttp, requireAckHeader, httpOptions, workerOptions, allowUnsafeLease = false, onLog } = options;
  if (onLog !== undefined && typeof onLog !== "function") throw new TypeError('marque: drain worker option "onLog" must be a function');
  const sink = createHttpSink({ url, token, allowLoopbackHttp, requireAckHeader, ...httpOptions });

  const claimIdleMs = workerOptions?.claimIdleMs ?? QUEUE_WORKER_DEFAULTS.claimIdleMs;
  const httpMaxTotalMs = httpOptions?.maxTotalMs ?? HTTP_SINK_DEFAULTS.maxTotalMs;
  const isSafeLease = claimIdleMs > httpMaxTotalMs;
  if (!isSafeLease && allowUnsafeLease !== true) {
    throw new TypeError('marque: drain worker option "claimIdleMs" must be greater than the HTTP sink\'s "maxTotalMs"');
  }
  const canClaim = typeof queue?.claimPending === "function";
  /** `own`, then the caller's hook of that name. createQueueWorker() refuses one that is not a function. */
  const withCallerHook = (name, own) => {
    const given = workerOptions?.[name] ?? noop;
    return typeof given === "function" ? chainHooks(own, given) : given;
  };

  // A decision reaches onDelivery and then onError. Only what onDelivery did not see is news there.
  const decisions = new WeakSet();
  const logDecision = (event, { action, reason, status, deliveryCount, exhausted, poison, delayMs }) =>
    onLog?.(Object.freeze({ event, action, reason, status, deliveryCount, exhausted, poison, delayMs }));

  return createQueueWorker({
    ...(isSafeLease && canClaim ? { leaseMs: startWindowMs(claimIdleMs, httpMaxTotalMs) } : {}),
    ...workerOptions,
    onDelivery: withCallerHook("onDelivery", decision => {
      decisions.add(decision);
      return decision.ok ? undefined : logDecision("delivery_failed", decision);
    }),
    onError: withCallerHook("onError", problem => {
      if (problem.operation !== undefined) {
        return onLog?.(Object.freeze({ event: "queue_error", operation: problem.operation, reason: problem.reason }));
      }
      return decisions.has(problem) ? undefined : logDecision("settle_failed", problem);
    }),
    queue,
    sink,
  });
}

// ---------------------------------------------------------------------------
// CLI

const HELP = `Usage:
  MARQUE_ANALYTICS_URL=<url> MARQUE_ANALYTICS_TOKEN=<token> MARQUE_QUEUE_REDIS_URL=<url> \\
    node worker.mjs [options]

Delivers events from a Redis or Valkey stream to your HTTPS collector.

Collector:
  --collector-url <url>       https: URL (or MARQUE_ANALYTICS_URL)
  --token-file <path>         read the token from a file instead of MARQUE_ANALYTICS_TOKEN
  --allow-loopback-http       also allow http: to 127.0.0.1, localhost and [::1]
  --http-max-total-ms <n>     longest one delivery may take; default ${DEFAULT_WORKER_CLI_OPTIONS.httpMaxTotalMs}

Queue:
  --redis-url <url>           redis: or rediss: (or MARQUE_QUEUE_REDIS_URL, which keeps a
                              password off the command line)
  --redis-socket <path>       a Unix socket instead of a URL (or MARQUE_QUEUE_REDIS_SOCKET)
  --stream <name>             default ${DEFAULT_WORKER_CLI_OPTIONS.stream}
  --group <name>              default ${DEFAULT_WORKER_CLI_OPTIONS.group}
  --consumer <name>           unique to this worker; default <hostname>-<process ID>
  --dlq-stream <name|none>    dead-letter stream; default <stream>:dlq
  --dlq-max-len <n|none>      refuse dead letters at this length; default ${REDIS_QUEUE_DEFAULTS.deadLetterMaxLen}
  --max-len <n|none>          limit for new events. Only a producer applies it, not this worker
  --keep-on-ack               keep finished events in the stream, which you must then trim

Delivery:
  --batch-size <n>            events per read; default ${DEFAULT_WORKER_CLI_OPTIONS.batchSize}
  --concurrency <n>           deliveries at once; default ${DEFAULT_WORKER_CLI_OPTIONS.concurrency}
  --wait-time-ms <n>          how long a read waits for new events; default ${DEFAULT_WORKER_CLI_OPTIONS.waitTimeMs}
  --claim-idle-ms <n>         take over an event another worker has held this long; default
                              ${DEFAULT_WORKER_CLI_OPTIONS.claimIdleMs}, always more than --http-max-total-ms
  --claim-interval-ms <n>     time between looking for such events; default ${DEFAULT_WORKER_CLI_OPTIONS.claimIntervalMs}
  --max-deliveries <n|unlimited>
                              dead-letter a temporary failure at this delivery; default
                              ${DEFAULT_WORKER_CLI_OPTIONS.maxDeliveries}, roughly a day. Bad events are dead-lettered at once
  --retry-delay-ms <n>        first retry delay, then doubled; default ${DEFAULT_WORKER_CLI_OPTIONS.defaultRetryDelayMs}
  --max-retry-delay-ms <n>    longest retry delay; default ${DEFAULT_WORKER_CLI_OPTIONS.maxRetryDelayMs}

Process:
  --once                      deliver one batch, then exit
  --shutdown-timeout-ms <n>   how long to wait for deliveries in flight; default ${DEFAULT_WORKER_CLI_OPTIONS.shutdownTimeoutMs}
  -h, --help                  Show this help

Needs version 5 or later of the optional "redis" package. MARQUE_NODE_REDIS_MODULE can name its location.

Exit codes:
  0 ok   4 error, or deliveries abandoned at shutdown   5 usage
`;

/** Options that are a plain number. The library checks their ranges. */
const INTEGER_FLAGS = new Map([
  ["--http-max-total-ms", "httpMaxTotalMs"],
  ["--batch-size", "batchSize"],
  ["--concurrency", "concurrency"],
  ["--wait-time-ms", "waitTimeMs"],
  ["--claim-idle-ms", "claimIdleMs"],
  ["--claim-interval-ms", "claimIntervalMs"],
  ["--retry-delay-ms", "defaultRetryDelayMs"],
  ["--max-retry-delay-ms", "maxRetryDelayMs"],
  ["--shutdown-timeout-ms", "shutdownTimeoutMs"],
]);

const FLAGS = Object.freeze({
  options: new Map([
    ["--collector-url", "url"],
    ["--token-file", "tokenFile"],
    ["--redis-url", "redisUrl"],
    ["--redis-socket", "redisSocket"],
    ["--stream", "stream"],
    ["--group", "group"],
    ["--consumer", "consumer"],
    ["--dlq-stream", "deadLetterStream"],
    ["--dlq-max-len", "deadLetterMaxLen"],
    ["--max-len", "maxLen"],
    ["--max-deliveries", "maxDeliveries"],
    ...INTEGER_FLAGS,
  ]),
  switches: new Map([
    ["--keep-on-ack", "keepOnAck"],
    ["--allow-loopback-http", "allowLoopbackHttp"],
    ["--once", "once"],
  ]),
});

/** Unique to this process, in characters that Redis tools print unescaped. */
const defaultConsumer = () => `${hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 200)}-${process.pid}`;

/**
 * Parse the command line and environment. Errors never repeat an argument.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @param {{ hasClient?: boolean }} [context] whether the caller brings a Redis client, so that no address is needed
 */
export function parseWorkerArgs(argv, env = {}, { hasClient = false } = {}) {
  const given = parseFlags(argv, FLAGS);
  if (given === null) return { help: true };
  const url = given.url ?? (env.MARQUE_ANALYTICS_URL || null);
  if (url === null) throw new UsageError("missing_collector_url", "set MARQUE_ANALYTICS_URL or --collector-url");
  const tokenSource = parseTokenSource(env.MARQUE_ANALYTICS_TOKEN, given.tokenFile, "MARQUE_ANALYTICS_TOKEN");
  const redisUrl = given.redisUrl ?? (env.MARQUE_QUEUE_REDIS_URL || null);
  const redisSocket = given.redisSocket ?? (env.MARQUE_QUEUE_REDIS_SOCKET || null);
  if (!hasClient) parseRedisTarget({ url: redisUrl, socketPath: redisSocket });

  /** A number, or null for one of the words that turn the limit off. */
  const limit = (name, flag, ...words) => (words.includes(given[name]) ? null : parseInteger(given[name], flag, 1, 9_999_999_999));
  const numbers = Object.fromEntries([...INTEGER_FLAGS].map(([flag, name]) => [
    name,
    given[name] === undefined ? DEFAULT_WORKER_CLI_OPTIONS[name] : parseInteger(given[name], flag, 0, 9_999_999_999),
  ]));
  if (numbers.shutdownTimeoutMs > MAX_SHUTDOWN_TIMEOUT_MS) {
    throw new UsageError("invalid_option", `--shutdown-timeout-ms must be an integer from 0 to ${MAX_SHUTDOWN_TIMEOUT_MS}`);
  }
  if (numbers.claimIdleMs <= numbers.httpMaxTotalMs) {
    throw new UsageError("unsafe_lease", "--claim-idle-ms must be greater than --http-max-total-ms, or workers take over each other's deliveries");
  }
  const config = {
    help: false,
    url,
    ...tokenSource,
    allowLoopbackHttp: given.allowLoopbackHttp === true,
    redisUrl,
    redisSocket,
    stream: given.stream ?? DEFAULT_WORKER_CLI_OPTIONS.stream,
    group: given.group ?? DEFAULT_WORKER_CLI_OPTIONS.group,
    consumer: given.consumer ?? defaultConsumer(),
    deleteOnAck: given.keepOnAck !== true,
    // Without one of these three, createRedisQueue() chooses: its defaults depend on other options.
    ...(given.deadLetterStream === undefined ? {} : { deadLetterStream: given.deadLetterStream === "none" ? null : given.deadLetterStream }),
    ...(given.deadLetterMaxLen === undefined ? {} : { deadLetterMaxLen: limit("deadLetterMaxLen", "--dlq-max-len", "none") }),
    ...(given.maxLen === undefined ? {} : { maxLen: limit("maxLen", "--max-len", "none") }),
    ...numbers,
    maxDeliveries: given.maxDeliveries === undefined
      ? DEFAULT_WORKER_CLI_OPTIONS.maxDeliveries
      : limit("maxDeliveries", "--max-deliveries", "unlimited", "none"),
    once: given.once === true,
  };
  checkOptions(() => createFromConfig(config, { sendCommand: noop, token: "unused" }));
  return config;
}

/** The worker that the command line describes. */
function createFromConfig(config, { sendCommand, token, onLog }) {
  const { stream, group, consumer, deadLetterStream, deadLetterMaxLen, maxLen, deleteOnAck } = config;
  const { batchSize, concurrency, waitTimeMs, claimIdleMs, claimIntervalMs, maxDeliveries, defaultRetryDelayMs, maxRetryDelayMs } = config;
  return createDrainWorker({
    queue: createRedisQueue({ sendCommand, stream, group, consumer, deadLetterStream, deadLetterMaxLen, maxLen, deleteOnAck }),
    url: config.url,
    token,
    allowLoopbackHttp: config.allowLoopbackHttp,
    httpOptions: { maxTotalMs: config.httpMaxTotalMs },
    workerOptions: { batchSize, concurrency, waitTimeMs, claimIdleMs, claimIntervalMs, maxDeliveries, defaultRetryDelayMs, maxRetryDelayMs },
    onLog,
  });
}

const formatStats = ({ received, reclaimed, delivered, retried, deferred, deadLettered, failed, driverErrors }) =>
  `received ${received}, reclaimed ${reclaimed}, delivered ${delivered}, retried ${retried}, deferred ${deferred}, ` +
  `dead-lettered ${deadLettered}, attempts that failed ${failed}, queue errors ${driverErrors}`;

/**
 * CLI entry usable in-process. Drains until SIGINT, SIGTERM or `io.signal`, or for
 * one batch with --once. Then it finishes the deliveries in flight before it
 * closes the Redis connection.
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, stdout?: { write(s: string): unknown },
 *   stderr?: { write(s: string): unknown }, signal?: AbortSignal, client?: object,
 *   onReady?: (info: { consumer: string, stream: string, group: string }) => unknown }} [io]
 *   `client` is a connected node-redis or ioredis client to use instead of an address; it stays open
 * @returns {Promise<number>} exit code. With --once it is an error when the queue
 *   could not be read, but not when the collector refused an event
 */
export async function runWorker(argv, io = {}) {
  const { env = process.env, stdout = process.stdout, stderr = process.stderr, signal, client, onReady } = io;
  const { stopped, dispose } = stopRequest(signal);
  const log = entry => stderr.write(`${JSON.stringify(entry)}\n`);
  let redis = null;
  try {
    const config = parseWorkerArgs(argv, env, { hasClient: Boolean(client) });
    if (config.help) {
      stdout.write(HELP);
      return EXIT_CODES.ok;
    }
    const token = config.tokenFile === null ? config.token : await readTokenFile(config.tokenFile);
    if (!isValidBearerToken(token)) throw new CollectorError("invalid_token");

    redis = await connectRedisClient({
      client,
      url: config.redisUrl,
      socketPath: config.redisSocket,
      env,
      onError: code => log({ event: "redis_error", code }),
    });
    const worker = createFromConfig(config, { sendCommand: redis.sendCommand, token, onLog: log });
    const { consumer, stream, group, once, shutdownTimeoutMs } = config;
    const running = once ? worker.drainOnce() : worker.start();
    if (!once) stdout.write("marque worker: started\n");
    notifyReady(onReady, { consumer, stream, group });
    await Promise.race([running, stopped]);

    const { ok } = await worker.stop({ timeoutMs: shutdownTimeoutMs });
    stdout.write(`marque worker: stopped: ${formatStats(worker.stats())}\n`);
    if (!ok) stderr.write("marque worker: shutdown_timeout: abandoned deliveries in flight; their events stay in the queue\n");
    // stop() has settled the batch, also when a stop request won the race above. It may hold an error all the same.
    const batch = once ? await running : null;
    return ok && batch?.ok !== false ? EXIT_CODES.ok : EXIT_CODES.error;
  } catch (error) {
    return reportFailure(error, { label: "marque worker", stderr, known: [CollectorError] });
  } finally {
    await redis?.close();
    dispose();
  }
}

if (isMain(import.meta.url)) process.exitCode = await runWorker(process.argv.slice(2));
