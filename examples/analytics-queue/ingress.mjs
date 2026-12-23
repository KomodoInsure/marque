#!/usr/bin/env node
// An HTTP way into the durable queue, for hosts that cannot reach Redis, such as
// Edge functions. It takes the same authenticated POST as the reference collector
// and stores the event in the queue. worker.mjs then delivers it to your collector.
//
// Durability starts here. A 201 with the Idempotency-Key means that the queue has
// the event. Any other outcome is a 503 without the key. An event that never
// reaches this process is lost: the sender retries only briefly.
//
// No token, URL, header, body, key or error text reaches a response or a log entry.
import { isValidBearerToken } from "../../analytics/http.mjs";
import { createQueueSink, QUEUE_PRODUCER_REASONS } from "../../analytics/queue.mjs";
import { createRedisQueue, REDIS_QUEUE_DEFAULTS } from "../../analytics/redis.mjs";
import { isSafeRoutePath } from "../../analytics/schema.mjs";
import { CollectorError, createCollectorServer, readTokenFile } from "../analytics-collector/collector.mjs";
import {
  checkOptions, connectRedisClient, DEFAULT_REDIS_CLIENT_OPTIONS, EXIT_CODES, isMain, notifyReady, parseFlags, parseInteger, parseRedisTarget,
  parseTokenSource, reportFailure, stopRequest, UsageError,
} from "./redis-client.mjs";

export const DEFAULT_INGRESS_OPTIONS = Object.freeze({
  host: "127.0.0.1",
  port: 8788,
  ingestPath: "/v1/events",
  healthPath: "/healthz",
  maxBodyBytes: 4096,
  requestTimeoutMs: 5000,
  enqueueTimeoutMs: 2000,
  maxRetries: 0,
  maxTotalMs: 3000,
});

const noop = () => undefined;

/** The queue could not be prepared. The reason is reported to onError. */
export class IngressError extends Error {
  constructor() {
    super("could not prepare the queue");
    this.name = "IngressError";
    this.code = "queue_unavailable";
  }
}

/**
 * The collector's HTTP server in front of a queue. It throws on bad options: a
 * CollectorError for the server's, a TypeError for the queue's, both with fixed messages.
 * @param {object} options
 * @param {{ enqueue: Function, init?: Function }} options.queue driver, such as createRedisQueue()
 * @param {string} options.token the bearer token that senders must present
 * @param {string} [options.host]
 * @param {number} [options.port] 0 picks a free port
 * @param {string} [options.ingestPath]
 * @param {string | null} [options.healthPath] null disables the health check
 * @param {number} [options.maxBodyBytes]
 * @param {number} [options.requestTimeoutMs] limit for receiving one request body, and for how long
 *   close() waits for requests in progress; at least maxTotalMs by default
 * @param {number} [options.enqueueTimeoutMs] limit for one attempt to enqueue. Keep it below the
 *   sender's own timeout, which is 3 seconds for createHttpSink()
 * @param {number} [options.maxRetries] attempts after the first
 * @param {number} [options.maxTotalMs] limit for all attempts; at least enqueueTimeoutMs by default
 * @param {(entry: object) => unknown} [options.onLog] every request, as for createCollectorServer()
 * @param {(problem: object) => unknown} [options.onError] createQueueSink()'s diagnostic for each
 *   event that was not stored, and `{ ok: false, operation: "init", reason }`
 * @returns {{ server: import("node:http").Server, listen: Function, close: Function }}
 */
export function createQueueIngressServer(options) {
  const { queue, onError, ...config } = { ...DEFAULT_INGRESS_OPTIONS, ...options };
  const { enqueueTimeoutMs, maxRetries } = config;
  const maxTotalMs = options?.maxTotalMs ?? Math.max(DEFAULT_INGRESS_OPTIONS.maxTotalMs, enqueueTimeoutMs);
  // close() cuts the connections that are still open after this long. An event must be stored and answered by then.
  const requestTimeoutMs = options?.requestTimeoutMs ?? Math.max(DEFAULT_INGRESS_OPTIONS.requestTimeoutMs, maxTotalMs);
  const queueSink = createQueueSink({ queue, timeoutMs: enqueueTimeoutMs, maxRetries, maxTotalMs, onError });

  const inFlight = new Set();
  let isClosed = false;

  async function enqueue(key, event) {
    const result = await queueSink(event, { idempotencyKey: key });
    // The sender forgets the event after an ACK, so every field must agree that it is stored.
    const isStored = result.ok === true && result.outcome === "enqueued" && result.idempotencyKey === key;
    return { status: isStored ? "created" : "failed" };
  }

  /** @type {import("../analytics-collector/collector.mjs").CollectorStore} */
  const store = {
    async open() {
      let reason = "queue_error";
      try {
        if ((await queue.init?.())?.ok !== false) return;
      } catch (error) {
        if (QUEUE_PRODUCER_REASONS.includes(error?.code)) reason = error.code;
      }
      try {
        Promise.resolve(onError?.(Object.freeze({ ok: false, operation: "init", reason }))).catch(noop);
      } catch {
        // Logging must not hide the failure itself.
      }
      throw new IngressError();
    },
    async commit(key, _canonicalLine, event) {
      if (isClosed) return { status: "failed" };
      const commit = enqueue(key, event);
      inFlight.add(commit);
      try {
        return await commit;
      } finally {
        inFlight.delete(commit);
      }
    },
    /** Runs once the server has finished its requests. A commit can outlive its connection. */
    async close() {
      isClosed = true;
      await Promise.allSettled(inFlight);
    },
  };

  const { host, port, ingestPath, healthPath, maxBodyBytes, token, onLog } = config;
  const collector = createCollectorServer({ store, token, host, port, ingestPath, healthPath, maxBodyBytes, requestTimeoutMs, onLog });
  let listening = null;
  let closing = null;

  return {
    server: collector.server,

    /** Prepare the queue, then start listening. A second call returns the same promise. */
    listen() {
      if (closing !== null) return Promise.reject(new CollectorError("listen_failed"));
      listening ??= collector.listen().then(({ origin, url, port: boundPort }) => ({ origin, url, port: boundPort }), error => {
        // The collector's own message for this speaks of a data directory.
        throw error?.code === "storage_error" ? new IngressError() : error;
      });
      return listening;
    },

    /** Stop accepting requests, and wait until those in progress are stored and answered. */
    close() {
      closing ??= (async () => {
        await listening?.catch(noop);
        await collector.close();
      })();
      return closing;
    },
  };
}

// ---------------------------------------------------------------------------
// CLI

const HELP = `Usage:
  MARQUE_INGRESS_TOKEN=<token> MARQUE_QUEUE_REDIS_URL=<url> node ingress.mjs [options]

Receives marque.response.v1 events over HTTP and stores them in a Redis or Valkey
stream, from which worker.mjs delivers them.

Options:
  --token-file <path>        read the token from a file instead of MARQUE_INGRESS_TOKEN
  --redis-url <url>          redis: or rediss: (or MARQUE_QUEUE_REDIS_URL, which keeps a
                             password off the command line)
  --redis-socket <path>      a Unix socket instead of a URL (or MARQUE_QUEUE_REDIS_SOCKET)
  --stream <name>            default ${REDIS_QUEUE_DEFAULTS.stream}
  --group <name>             default ${REDIS_QUEUE_DEFAULTS.group}
  --max-len <n|none>         refuse events at this stream length; default ${REDIS_QUEUE_DEFAULTS.maxLen}
  --host <host>              default ${DEFAULT_INGRESS_OPTIONS.host}
  --port <port>              default ${DEFAULT_INGRESS_OPTIONS.port}
  --path <path>              default ${DEFAULT_INGRESS_OPTIONS.ingestPath}
  --enqueue-timeout-ms <n>   default ${DEFAULT_INGRESS_OPTIONS.enqueueTimeoutMs}
  --max-body-bytes <n>       default ${DEFAULT_INGRESS_OPTIONS.maxBodyBytes}
  -h, --help                 Show this help

Needs version 5 or later of the optional "redis" package. MARQUE_NODE_REDIS_MODULE can name its location.

Exit codes:
  0 ok   4 error   5 usage
`;

const FLAGS = Object.freeze({
  options: new Map([
    ["--token-file", "tokenFile"],
    ["--redis-url", "redisUrl"],
    ["--redis-socket", "redisSocket"],
    ["--stream", "stream"],
    ["--group", "group"],
    ["--max-len", "maxLen"],
    ["--host", "host"],
    ["--port", "port"],
    ["--path", "ingestPath"],
    ["--enqueue-timeout-ms", "enqueueTimeoutMs"],
    ["--max-body-bytes", "maxBodyBytes"],
  ]),
});

/**
 * Parse the command line and environment. Errors never repeat an argument.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @param {{ hasClient?: boolean }} [context] whether the caller brings a Redis client, so that no address is needed
 */
export function parseIngressArgs(argv, env = {}, { hasClient = false } = {}) {
  const given = parseFlags(argv, FLAGS);
  if (given === null) return { help: true };
  const defaults = DEFAULT_INGRESS_OPTIONS;
  const tokenSource = parseTokenSource(env.MARQUE_INGRESS_TOKEN, given.tokenFile, "MARQUE_INGRESS_TOKEN");
  const redisUrl = given.redisUrl ?? (env.MARQUE_QUEUE_REDIS_URL || null);
  const redisSocket = given.redisSocket ?? (env.MARQUE_QUEUE_REDIS_SOCKET || null);
  if (!hasClient) parseRedisTarget({ url: redisUrl, socketPath: redisSocket });

  const ingestPath = given.ingestPath ?? defaults.ingestPath;
  if (!isSafeRoutePath(ingestPath) || ingestPath === defaults.healthPath) {
    throw new UsageError("invalid_path", "--path must be a plain absolute path other than the health path");
  }
  const integer = (name, flag, min, max) =>
    given[name] === undefined ? defaults[name] : parseInteger(given[name], flag, min, max);
  const maxLen = given.maxLen === undefined ? REDIS_QUEUE_DEFAULTS.maxLen : given.maxLen;
  const config = {
    help: false,
    ...tokenSource,
    redisUrl,
    redisSocket,
    stream: given.stream ?? REDIS_QUEUE_DEFAULTS.stream,
    group: given.group ?? REDIS_QUEUE_DEFAULTS.group,
    maxLen: maxLen === "none" ? null : parseInteger(String(maxLen), "--max-len", 1, 9_999_999_999),
    host: given.host ?? defaults.host,
    port: integer("port", "--port", 0, 65_535),
    ingestPath,
    enqueueTimeoutMs: integer("enqueueTimeoutMs", "--enqueue-timeout-ms", 1, 30_000),
    maxBodyBytes: integer("maxBodyBytes", "--max-body-bytes", 1, 1024 * 1024),
  };
  checkOptions(() => createQueue(config, noop));
  return config;
}

const createQueue = ({ stream, group, maxLen }, sendCommand) => createRedisQueue({ sendCommand, stream, group, maxLen });

/**
 * CLI entry usable in-process. Serves until SIGINT, SIGTERM or `io.signal`, then
 * finishes the requests in progress before it closes the Redis connection.
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, stdout?: { write(s: string): unknown },
 *   stderr?: { write(s: string): unknown }, signal?: AbortSignal, client?: object,
 *   onReady?: (info: { origin: string, url: string, port: number }) => unknown }} [io]
 *   `client` is a connected node-redis or ioredis client to use instead of an address; it stays open
 * @returns {Promise<number>} exit code
 */
export async function runIngress(argv, io = {}) {
  const { env = process.env, stdout = process.stdout, stderr = process.stderr, signal, client, onReady } = io;
  const { stopped, dispose } = stopRequest(signal);
  const log = entry => stderr.write(`${JSON.stringify(entry)}\n`);
  let redis = null;
  let ingress = null;
  try {
    const config = parseIngressArgs(argv, env, { hasClient: Boolean(client) });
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
      // Or a longer --enqueue-timeout-ms would be cut short, and a healthy connection replaced.
      commandTimeoutMs: Math.max(DEFAULT_REDIS_CLIENT_OPTIONS.commandTimeoutMs, config.enqueueTimeoutMs),
      onError: code => log({ event: "redis_error", code }),
    });
    const { host, port, ingestPath, enqueueTimeoutMs, maxBodyBytes } = config;
    ingress = createQueueIngressServer({
      queue: createQueue(config, redis.sendCommand),
      token,
      host,
      port,
      ingestPath,
      enqueueTimeoutMs,
      maxBodyBytes,
      onLog: entry => { if (entry.error !== null) log({ event: "request_failed", ...entry }); },
      onError: ({ operation = "enqueue", reason, attempts, durationMs }) => log({ event: "queue_error", operation, reason, attempts, durationMs }),
    });
    const info = await ingress.listen();
    stdout.write(`marque ingress: listening on ${info.url}\n`);
    notifyReady(onReady, info);
    await stopped;
    return EXIT_CODES.ok;
  } catch (error) {
    return reportFailure(error, { label: "marque ingress", stderr, known: [CollectorError, IngressError] });
  } finally {
    await ingress?.close();
    await redis?.close();
    dispose();
  }
}

if (isMain(import.meta.url)) process.exitCode = await runIngress(process.argv.slice(2));
