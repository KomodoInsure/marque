// Connects ingress.mjs and worker.mjs to Redis or Valkey through node-redis 5 or
// later, an optional package that you install yourself, or through a client you
// pass in. It is loaded only when a connection is opened. Version 4 can crash the
// process when a server that had stopped answering comes back.
//
// The connection fails fast. While Redis is down no command waits in memory,
// where a crash would lose an event that looked stored.
//
// No URL, socket path, host, password or error text reaches a message made here.
// Errors that Redis itself sends do pass through sendCommand(), because
// analytics/redis.mjs classifies them. Do not log those.
import { createRequire } from "node:module";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_REDIS_CLIENT_OPTIONS = Object.freeze({
  connectTimeoutMs: 3_000,
  commandTimeoutMs: 5_000,
  maxReconnectDelayMs: 5_000,
});

const MAX_TIMEOUT_MS = 600_000;
const FIRST_RECONNECT_DELAY_MS = 100;
/** How long close() waits for commands in flight before it drops the connection. */
const CLOSE_TIMEOUT_MS = 2_000;
/** Node's timers can fire this much before a precise clock says so. */
const TIMER_SLACK_MS = 50;

// The URL parser silently drops or rewrites these.
const UNSAFE_URL_CHARS = /[\\\s\u0000-\u001f\u007f]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const AUTH_ERROR = /^(?:NOAUTH|WRONGPASS|NOPERM)\b|invalid password|without any password|invalid username-password/i;

const noop = () => undefined;

// ---------------------------------------------------------------------------
// Errors

/** Mistakes in how the connection was asked for, with their fixed messages. */
const TARGET_ERRORS = Object.freeze({
  missing_redis_target: "set MARQUE_QUEUE_REDIS_URL, --redis-url, MARQUE_QUEUE_REDIS_SOCKET or --redis-socket",
  ambiguous_redis_target: "set either a Redis URL or a Redis socket, not both",
  invalid_redis_url: "the Redis URL must be a redis: or rediss: URL with a host",
  invalid_redis_socket: "the Redis socket must be an absolute path",
});
const RUNTIME_ERRORS = Object.freeze({
  invalid_redis_options: "a Redis client option is invalid",
  redis_client_missing:
    'could not load node-redis; install version 5 or later of the optional "redis" package, name its location in MARQUE_NODE_REDIS_MODULE, ' +
    "or pass a connected client from your own code",
  redis_auth_failed: "Redis refused the username or password",
  redis_connect_failed: "could not connect to Redis in time",
  // analytics/redis.mjs reads both as queue_timeout, by their first words.
  redis_command_timeout: "command timed out",
  redis_command_aborted: "command timed out: its caller stopped waiting",
  redis_connection_error: "the Redis connection failed; reconnecting",
  redis_client_error: "the Redis client failed",
});

/** An expected failure. Its code and message are fixed and safe to print. */
export class RedisClientError extends Error {
  constructor(code) {
    const known = Object.hasOwn(TARGET_ERRORS, code) || Object.hasOwn(RUNTIME_ERRORS, code) ? code : "redis_client_error";
    super(TARGET_ERRORS[known] ?? RUNTIME_ERRORS[known]);
    this.name = "RedisClientError";
    this.code = known;
    /** Whether the command line or environment is wrong, rather than the connection. */
    this.isUsage = Object.hasOwn(TARGET_ERRORS, known);
  }
}

// ---------------------------------------------------------------------------
// Options

/**
 * Check where to connect. Throws a RedisClientError that never quotes the value.
 * @param {{ url?: string | null, socketPath?: string | null }} target exactly one of the two
 * @returns {{ url: string } | { socketPath: string }}
 */
export function parseRedisTarget({ url, socketPath }) {
  const [hasUrl, hasSocket] = [url, socketPath].map(value => value !== undefined && value !== null && value !== "");
  if (hasUrl && hasSocket) throw new RedisClientError("ambiguous_redis_target");
  if (hasSocket) {
    if (typeof socketPath !== "string" || !isAbsolute(socketPath) || CONTROL_CHARS.test(socketPath)) {
      throw new RedisClientError("invalid_redis_socket");
    }
    return { socketPath };
  }
  if (!hasUrl) throw new RedisClientError("missing_redis_target");
  let parsed = null;
  try {
    if (typeof url === "string" && !UNSAFE_URL_CHARS.test(url)) parsed = new URL(url);
  } catch {
    // The parser's error message quotes the URL.
  }
  if (parsed === null || !["redis:", "rediss:"].includes(parsed.protocol) || parsed.hostname === "") {
    throw new RedisClientError("invalid_redis_url");
  }
  return { url };
}

function readTimeouts(options) {
  return Object.fromEntries(Object.entries(DEFAULT_REDIS_CLIENT_OPTIONS).map(([name, fallback]) => {
    const value = options[name] ?? fallback;
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) throw new RedisClientError("invalid_redis_options");
    return [name, value];
  }));
}

/** createClient() of node-redis, from a package name, a file: URL or a path to the installed package. */
async function loadCreateClient(specifier) {
  let createClient;
  try {
    const isPath = isAbsolute(specifier) || /^\.\.?[\\/]/.test(specifier);
    // require.resolve() also accepts the package's folder, which import() does not.
    const target = isPath ? pathToFileURL(createRequire(import.meta.url).resolve(resolvePath(specifier))).href : specifier;
    const module = await import(target);
    createClient = module.createClient ?? module.default?.createClient;
  } catch {
    // Reported below. The loader's error message holds local paths.
  }
  if (typeof createClient !== "function") throw new RedisClientError("redis_client_missing");
  return createClient;
}

// ---------------------------------------------------------------------------
// Commands

/** How long a command asks Redis to block. A consumer group may itself be called "BLOCK". */
function blockMsOf(args) {
  if (!Array.isArray(args) || String(args[0]).toUpperCase() !== "XREADGROUP") return 0;
  const words = args.slice(4).map(word => String(word).toUpperCase()); // after XREADGROUP GROUP <group> <consumer>
  const at = words.slice(0, words.indexOf("STREAMS")).indexOf("BLOCK");
  const ms = at === -1 ? 0 : Number(words[at + 1]);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

/**
 * Give each command a time limit and an abort signal. A command that was already
 * sent may still run in Redis, so its outcome is then unknown. `onGivenUp` hears
 * how long the command was allowed to take.
 */
function createSendCommand(send, commandTimeoutMs, onGivenUp = noop) {
  return async function sendCommand(args, { signal } = {}) {
    if (signal?.aborted) throw new RedisClientError("redis_command_aborted");
    const limitMs = commandTimeoutMs + blockMsOf(args);
    const controller = new AbortController(); // takes a command that was not sent yet out of node-redis
    let timer;
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      const cancel = code => {
        reject(new RedisClientError(code));
        onGivenUp(limitMs);
        controller.abort();
      };
      timer = setTimeout(cancel, limitMs, "redis_command_timeout");
      onAbort = () => cancel("redis_command_aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([send(args, controller.signal), cancelled]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

// Not `signal`, the option of node-redis 4: aborting a command that was already sent corrupts that version's queue.
const sendWith = (client, args, abortSignal) => client.sendCommand(args, { abortSignal });

/** One way to send a command through the caller's node-redis or ioredis client. */
function resolveInjectedSend(client) {
  const canCall = typeof client?.call === "function";
  // ioredis also has a sendCommand(), but it takes a Command object, not an array.
  const isIoredis = canCall && typeof client.defineCommand === "function";
  if (typeof client?.sendCommand === "function" && !isIoredis) {
    return (args, signal) => sendWith(client, args, signal);
  }
  if (canCall) return ([command, ...rest]) => client.call(command, ...rest);
  throw new RedisClientError("invalid_redis_options");
}

/** Wait at most `ms` for `promise`. False when it failed or took longer. */
async function finishedWithin(promise, ms) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); });
  const isFinished = await Promise.race([Promise.resolve(promise).then(() => true, () => false), timeout]);
  clearTimeout(timer);
  return isFinished;
}

// ---------------------------------------------------------------------------
// Connection

/**
 * Open one connection for createRedisQueue(), which takes the returned
 * `sendCommand`. Rejects with a RedisClientError.
 *
 * The first connection gets one try, so that a wrong address or password shows at
 * once. After that a lost connection is reopened until close(). So is one that has
 * stopped answering without being closed, as after a network failure.
 * @param {object} options
 * @param {string} [options.url] redis: or rediss:, which uses TLS
 * @param {string} [options.socketPath] a Unix socket instead of a URL
 * @param {object} [options.client] your own connected node-redis or ioredis client, instead of
 *   either. Its settings are yours: turn its offline queue off. close() leaves it open
 * @param {string} [options.moduleSpecifier] where node-redis is: a package name, a path or a file: URL
 * @param {number} [options.connectTimeoutMs]
 * @param {number} [options.commandTimeoutMs] for one command, on top of the time it asks Redis to block
 * @param {number} [options.maxReconnectDelayMs] longest wait between two attempts to reconnect
 * @param {(code: string) => unknown} [options.onError] a fixed code for each connection failure
 * @param {Record<string, string | undefined>} [options.env]
 * @returns {Promise<{ sendCommand: (args: string[], options?: { signal?: AbortSignal }) => Promise<unknown>,
 *   close: () => Promise<void>, rawClient: object }>}
 */
export async function connectRedisClient(options) {
  if (options === null || typeof options !== "object") throw new RedisClientError("invalid_redis_options");
  const { url, socketPath, client, moduleSpecifier, onError, env = process.env } = options;
  const { connectTimeoutMs, commandTimeoutMs, maxReconnectDelayMs } = readTimeouts(options);
  if (client !== undefined && client !== null) {
    return Object.freeze({
      sendCommand: createSendCommand(resolveInjectedSend(client), commandTimeoutMs),
      close: async () => undefined,
      rawClient: client,
    });
  }
  const target = parseRedisTarget({ url, socketPath });
  const createClient = await loadCreateClient(
    // The second name is an earlier spelling, still read so that existing setups keep working.
    moduleSpecifier ?? (env.MARQUE_NODE_REDIS_MODULE || env.MARQUE_REDIS_NODE_MODULE || "redis"),
  );

  let isConnected = false;
  let closing = null;
  let isClosing = false;
  const reconnectStrategy = retries =>
    isClosing || !isConnected ? false : Math.min(maxReconnectDelayMs, FIRST_RECONNECT_DELAY_MS * 2 ** Math.min(retries, 16));

  let rawClient;
  try {
    rawClient = createClient({
      ...(target.url === undefined ? {} : { url: target.url }),
      disableOfflineQueue: true,
      socket: {
        ...(target.socketPath === undefined ? {} : { path: target.socketPath }),
        connectTimeout: connectTimeoutMs,
        reconnectStrategy,
      },
    });
  } catch {
    throw new RedisClientError(target.url === undefined ? "invalid_redis_socket" : "invalid_redis_url"); // such as a bad database number
  }
  const reportConnectionError = () => {
    if (isClosing) return;
    try {
      Promise.resolve(onError?.("redis_connection_error")).catch(noop);
    } catch {
      // Logging must not affect the connection.
    }
  };
  // Without a listener Node turns the first lost connection into a crash.
  rawClient.on("error", reportConnectionError);

  const callClient = name => {
    try {
      Promise.resolve(rawClient[name]?.()).catch(noop);
    } catch {
      // Already closed.
    }
  };
  /** Drop the connection without waiting for anything. */
  const terminate = () => callClient(typeof rawClient.destroy === "function" ? "destroy" : "disconnect");

  // How many commands wait for an answer, and since when nothing at all was answered.
  let unanswered = 0;
  let silentSince = 0;
  async function send(args, signal) {
    if (unanswered++ === 0) silentSince = performance.now();
    try {
      const reply = await sendWith(rawClient, args, signal);
      silentSince = performance.now();
      return reply;
    } catch (error) {
      // An error reply is an answer too. A command that was given up before it was sent is not: callers
      // that keep giving up on a dead connection would otherwise make it look alive.
      if (!signal.aborted && error?.name !== "AbortError") silentSince = performance.now();
      throw error;
    } finally {
      unanswered -= 1;
    }
  }
  /** Replace a connection that looks open but has been silent for longer than a command may take. */
  function replaceIfSilent(limitMs) {
    const isSilent = unanswered > 0 && performance.now() - silentSince >= limitMs - TIMER_SLACK_MS;
    if (!isSilent || isClosing || rawClient.isReady === false) return; // node-redis is already reconnecting when not ready
    reportConnectionError();
    terminate();
    callClient("connect");
  }

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RedisClientError("redis_connect_failed")), connectTimeoutMs);
  });
  try {
    await Promise.race([rawClient.connect(), timeout]);
    isConnected = true;
  } catch (error) {
    isClosing = true;
    terminate();
    throw new RedisClientError(AUTH_ERROR.test(String(error?.message)) ? "redis_auth_failed" : "redis_connect_failed");
  } finally {
    clearTimeout(timer);
  }

  return Object.freeze({
    sendCommand: createSendCommand(send, commandTimeoutMs, replaceIfSilent),
    /** Finish what was sent, then disconnect. Never rejects, and never waits long for a dead connection. */
    close() {
      isClosing = true;
      closing ??= (async () => {
        const quit = (async () => rawClient.quit())(); // a synchronous throw becomes a rejection
        if (await finishedWithin(quit, CLOSE_TIMEOUT_MS)) return;
        terminate();
        callClient("unref"); // node-redis 5.0 refuses to destroy a client during its quit(): at least let the process exit
      })();
      return closing;
    },
    rawClient,
  });
}

// ---------------------------------------------------------------------------
// Command-line helpers shared by ingress.mjs and worker.mjs

export const EXIT_CODES = Object.freeze({ ok: 0, error: 4, usage: 5 });

/** A mistake on the command line or in the environment. The message never repeats an argument. */
export class UsageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "UsageError";
    this.code = code;
    this.isUsage = true;
  }
}

/**
 * Read `--name value`, `--name=value` and switches. Returns null for --help.
 * @param {string[]} argv
 * @param {{ options: Map<string, string>, switches?: Map<string, string> }} names flag to property name
 * @returns {Record<string, string | true> | null}
 */
export function parseFlags(argv, { options, switches = new Map() }) {
  // First, so that no other error hides it.
  if (argv.some(arg => arg === "--token" || arg.startsWith("--token="))) {
    throw new UsageError("token_on_command_line", "a token on the command line is visible to other users; use the environment or --token-file");
  }
  const given = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--help" || argv[i] === "-h") return null;
    if (switches.has(argv[i])) {
      given[switches.get(argv[i])] = true;
      continue;
    }
    const equals = argv[i].indexOf("=");
    const name = options.get(equals === -1 ? argv[i] : argv[i].slice(0, equals));
    if (name === undefined) throw new UsageError("unknown_option", "unknown option or argument");
    const value = equals === -1 ? argv[++i] : argv[i].slice(equals + 1);
    if (!value || (equals === -1 && value.startsWith("-"))) throw new UsageError("missing_value", "an option is missing its value");
    given[name] = value;
  }
  return given;
}

/** A whole number from the command line. `flag` is the option's own name, for the message. */
export function parseInteger(text, flag, min, max) {
  const value = /^\d{1,10}$/.test(text) ? Number(text) : NaN;
  if (!(value >= min && value <= max)) throw new UsageError("invalid_option", `${flag} must be an integer from ${min} to ${max}`);
  return value;
}

/** Exactly one of a token in the environment and a token file. */
export function parseTokenSource(token, tokenFile, variable) {
  if (!token && !tokenFile) throw new UsageError("missing_token", `set ${variable} or --token-file`);
  if (token && tokenFile) throw new UsageError("ambiguous_token", `set either ${variable} or --token-file, not both`);
  return { token: token || null, tokenFile: tokenFile || null };
}

/**
 * Run one of Marque's factories to check its options. They throw a TypeError whose
 * message names the option and its rule, never the value.
 */
export function checkOptions(create) {
  try {
    create();
  } catch (error) {
    const isOurs = error instanceof TypeError && error.message.startsWith("marque: ");
    throw isOurs ? new UsageError("invalid_option", error.message.slice("marque: ".length)) : error;
  }
}

/** Resolves on SIGINT, SIGTERM or the caller's abort signal. dispose() removes every listener. */
export function stopRequest(signal) {
  const names = ["SIGINT", "SIGTERM"];
  let stop;
  const stopped = new Promise(resolve => { stop = () => resolve(); });
  for (const name of names) process.once(name, stop);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  const dispose = () => {
    for (const name of names) process.off(name, stop);
    signal?.removeEventListener("abort", stop);
  };
  return { stopped, dispose };
}

/** Tell the caller that the process is up. What the callback does cannot stop it. */
export function notifyReady(onReady, info) {
  try {
    Promise.resolve(onReady?.(Object.freeze(info))).catch(noop);
  } catch {
    // The caller's own problem.
  }
}

/**
 * Print a failure and return its exit code. The text of any error that is not
 * one of `known` could hold a URL or a credential, so it is replaced.
 */
export function reportFailure(error, { label, stderr, known = [] }) {
  const isKnown = [RedisClientError, UsageError, ...known].some(type => error instanceof type);
  const { code, message, isUsage = false } = isKnown ? error : { code: "internal_error", message: "internal error" };
  stderr.write(`${label}: ${isUsage ? "usage error" : code}: ${message}\n${isUsage ? "Run with --help for usage.\n" : ""}`);
  return isUsage ? EXIT_CODES.usage : EXIT_CODES.error;
}

/** Whether the module at `url` is the program that was started. */
export function isMain(url) {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}
