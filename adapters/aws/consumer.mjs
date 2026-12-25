// Marque AWS analytics consumer: an SQS-triggered Lambda that delivers queued
// marque.queue.v1 events to one destination: your HTTPS collector (../../analytics/http.mjs), or
// a PostHog project (../../analytics/posthog.mjs) with MARQUE_ANALYTICS_DESTINATION=posthog.
// Runtime: nodejs22.x / nodejs24.x, ESM, no dependencies.
//
// Lambda handler string: consumer.handler (zip root). The event source mapping needs
// FunctionResponseTypes: [ReportBatchItemFailures].
//
// Every record that is not confirmed by the destination is reported as failed, so SQS keeps it,
// also when the configuration or the token is missing. No URL, token, ARN, header, body or
// error text is ever logged or thrown.

const RESOLUTION_ERRORS = new Set([
  "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_INVALID_PACKAGE_TARGET",
]);

/** From the packaged zip ("#marque/*", package.json "imports") or the repository checkout. */
async function loadModules() {
  try {
    return await Promise.all([import("#marque/analytics/http"), import("#marque/analytics/queue"), import("#marque/analytics/aws")]);
  } catch (packaged) {
    if (!RESOLUTION_ERRORS.has(packaged?.code)) throw packaged;
    return Promise.all([import("../../analytics/http.mjs"), import("../../analytics/queue.mjs"), import("../../analytics/aws.mjs")]);
  }
}

/** Loaded only when PostHog is the destination. */
async function loadPostHog() {
  try {
    return await import("#marque/analytics/posthog");
  } catch (packaged) {
    if (!RESOLUTION_ERRORS.has(packaged?.code)) throw packaged;
    return import("../../analytics/posthog.mjs");
  }
}

const [{ createHttpSink, isValidBearerToken }, { createQueueDeliverer }, { createSqsBatchHandler }] = await loadModules();

export const CONSUMER_DEFAULTS = Object.freeze({
  httpTimeoutMs: 3_000,
  httpMaxRetries: 1,
  httpMaxTotalMs: 6_000,
  posthogMaxRetries: 0, // SQS is the retry loop
  concurrency: 4,
  minRemainingMs: 2_000,
  cacheTtlMs: 300_000,
  refreshCooldownMs: 10_000,
});

/** Longest wait for the token, however much Lambda time is left. */
const MAX_TOKEN_WAIT_MS = 5_000;

const SECRET_ARN = /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]{1,512}$/;
const REGION = /^[a-z0-9-]{1,64}$/;
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The URL parser silently drops or rewrites the first ones. An endpoint has no query or fragment. */
const UNSAFE_ENDPOINT_CHARS = /[\\\s\u0000-\u001f\u007f?#]/;

const noop = () => {};

const fail = (name, rule) => {
  throw new TypeError(`marque: analytics consumer option "${name}" must be ${rule}`);
};

function optionalFunction(options, name) {
  const value = options[name];
  if (value === undefined || value === null) return undefined;
  return typeof value === "function" ? value : fail(name, "a function");
}

function durationOption(options, name) {
  const value = options[name] ?? CONSUMER_DEFAULTS[name];
  return Number.isSafeInteger(value) && value >= 0 ? value : fail(name, "a non-negative integer");
}

/** The same rule as for the endpoints of ../../analytics/aws.mjs. */
function checkEndpoint(endpoint, allowLoopbackHttp) {
  let url = null;
  try {
    if (typeof endpoint === "string" && !UNSAFE_ENDPOINT_CHARS.test(endpoint)) url = new URL(endpoint);
  } catch {
    // The parser's error message quotes the URL.
  }
  const allowed = url !== null && url.username === "" && url.password === "" &&
    (url.protocol === "https:" || (allowLoopbackHttp && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)));
  if (!allowed) fail("endpoint", "an https: URL without credentials, a query or a fragment");
}

/**
 * Settle with `promise`, or with undefined after `ms`. A later rejection is contained. The timer is
 * ref'd, so Lambda keeps waiting.
 */
async function within(ms, promise, onTimeout = noop) {
  promise.catch(noop);
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => { onTimeout(); resolve(undefined); }, ms); });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reject as soon as `signal` aborts, also when `promise` ignores it. A later rejection is contained. */
function orAborted(promise, signal) {
  if (!signal) return promise;
  promise.catch(noop);
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

// ---------------------------------------------------------------------------
// Destination token from Secrets Manager
// ---------------------------------------------------------------------------

/** The import() is directly inside a try, so that a bundler that cannot resolve it treats it as optional. */
async function loadSecretsManagerSdk() {
  try {
    return await import("@aws-sdk/client-secrets-manager");
  } catch {
    throw new Error("AWS Secrets Manager SDK not available"); // reported as secret_unavailable
  }
}

/**
 * Reads the destination's token from a secret whose plain SecretString is the token. It is
 * used exactly as stored: one with a trailing newline or a space is invalid, never repaired.
 *
 * The token is cached for `cacheTtlMs`. If it cannot be read again after that, it stays in use:
 * the destination has not refused it. invalidate() (after a 401 or 403) makes the next getToken() read
 * the secret again, so a rotated token is picked up. If that read fails, the refused token is
 * dropped. Secrets Manager is called at most once per `refreshCooldownMs`.
 * @param {object} options
 * @param {string} options.secretArn
 * @param {object} [options.secretsClient] an SDK v3 SecretsManagerClient or SecretsManager
 * @param {Function} [options.GetSecretValueCommand] for a `secretsClient` without getSecretValue(); default: from the SDK
 * @param {() => Promise<object>} [options.loadSecretsSdk] default: import("@aws-sdk/client-secrets-manager"),
 *   which the Lambda runtime includes
 * @param {string} [options.region] default: the SDK's own, from AWS_REGION
 * @param {string} [options.endpoint] default: the SDK's own, from AWS_ENDPOINT_URL and so on
 * @param {boolean} [options.allowLoopbackHttp] also allow an http: loopback `endpoint`
 * @param {(value: unknown) => boolean} [options.isValidToken] default: a bearer token
 * @param {number} [options.cacheTtlMs]
 * @param {number} [options.refreshCooldownMs]
 * @param {() => number} [options.now] epoch milliseconds
 * @returns {{ getToken: (context?: { signal?: AbortSignal }) => Promise<string | undefined>, invalidate: () => void, lastReason: () => string | null }}
 *   getToken() never rejects. After undefined, lastReason() is secret_unavailable, missing_token or invalid_token.
 */
export function createSecretsManagerTokenProvider(options) {
  if (options === null || typeof options !== "object") throw new TypeError("marque: secret token options must be an object");
  const { secretArn, secretsClient = null, region, endpoint, allowLoopbackHttp = false } = options;
  if (typeof secretArn !== "string" || !SECRET_ARN.test(secretArn)) fail("secretArn", "a Secrets Manager secret ARN");
  if (secretsClient !== null && typeof secretsClient.send !== "function" && typeof secretsClient.getSecretValue !== "function") {
    fail("secretsClient", "an AWS SDK v3 client");
  }
  if (region !== undefined && !(typeof region === "string" && REGION.test(region))) fail("region", "an AWS region name");
  if (endpoint !== undefined) checkEndpoint(endpoint, allowLoopbackHttp === true);
  const Command = optionalFunction(options, "GetSecretValueCommand");
  const loadSdk = optionalFunction(options, "loadSecretsSdk") ?? loadSecretsManagerSdk;
  const isValidToken = optionalFunction(options, "isValidToken") ?? isValidBearerToken;
  const cacheTtlMs = durationOption(options, "cacheTtlMs");
  const refreshCooldownMs = durationOption(options, "refreshCooldownMs");
  const now = optionalFunction(options, "now") ?? (() => Date.now());

  let token;
  let fetchedAt = -Infinity;
  let attemptedAt = -Infinity;
  let stale = false;
  let reason = null;
  let pending = null;
  let client = secretsClient;

  /** True while less than `ms` have passed since `at`. A clock that went back does not count. */
  const isWithin = (at, ms) => {
    const elapsed = now() - at;
    return elapsed >= 0 && elapsed < ms;
  };

  async function fetchSecret(signal) {
    const sendOptions = signal ? { abortSignal: signal } : {};
    const params = { SecretId: secretArn };
    if (client !== null) {
      // First, because the SDK's SecretsManager has both methods, and send() needs a command class.
      if (typeof client.getSecretValue === "function") return client.getSecretValue(params, sendOptions);
      if (Command) return client.send(new Command(params), sendOptions);
    }
    const sdk = await loadSdk();
    client ??= new sdk.SecretsManagerClient({ ...(region ? { region } : {}), ...(endpoint ? { endpoint } : {}) });
    return client.send(new (Command ?? sdk.GetSecretValueCommand)(params), sendOptions);
  }

  /** A failed read. A token the destination refused is never used again. */
  function keepOnlyUnrefused(failure) {
    reason = failure;
    if (stale) token = undefined;
  }

  async function refresh(signal) {
    attemptedAt = now();
    let secret;
    try {
      secret = (await orAborted(fetchSecret(signal), signal))?.SecretString;
    } catch {
      return keepOnlyUnrefused("secret_unavailable"); // never the error: its message holds the ARN
    }
    if (!isValidToken(secret)) {
      return keepOnlyUnrefused(secret === undefined || secret === null || secret === "" ? "missing_token" : "invalid_token");
    }
    token = secret;
    fetchedAt = now();
    stale = false;
    reason = null;
  }

  return Object.freeze({
    async getToken({ signal } = {}) {
      const isFresh = token !== undefined && !stale && isWithin(fetchedAt, cacheTtlMs);
      if (!isFresh && (pending || !isWithin(attemptedAt, refreshCooldownMs))) {
        pending ??= refresh(signal).finally(() => { pending = null; });
        await pending;
      }
      return token;
    },
    invalidate() { stale = true; },
    lastReason: () => reason,
  });
}

// ---------------------------------------------------------------------------
// Handler factory
// ---------------------------------------------------------------------------

const recordIds = (event) => (Array.isArray(event?.Records) ? event.Records : [])
  .map((record) => record?.messageId).filter((id) => typeof id === "string" && id !== "");

/** The response that keeps every record in the queue. */
const keepAll = (ids) => ({ batchItemFailures: [...new Set(ids)].map((itemIdentifier) => ({ itemIdentifier })) });

/** One JSON line of fixed codes and counts, or of setting names. */
function writeLog(onLog, code, fields = {}) {
  try {
    Promise.resolve(onLog(JSON.stringify({ source: "marque-analytics-consumer", level: "error", code, ...fields }))).catch(noop);
  } catch {
    // A logger cannot affect delivery.
  }
}

const defaultLog = (line) => console.error(line);

/**
 * Integer counts for one log line, from a createSqsBatchHandler() summary. When a batch was cut off
 * (no `result`), the records it did not finish are only in `failed`. An unreadable record is there
 * too, and in `reasons`: SQS dead-letters it later, by its redrive policy.
 */
function countsOf({ total, failed, acknowledged = 0, result = null }) {
  const count = (value) => (Number.isSafeInteger(value) ? value : 0);
  return {
    total, delivered: acknowledged, failed,
    retried: count(result?.retried), deferred: count(result?.deferred), deadLettered: count(result?.deadLettered),
  };
}

/**
 * Production factory. Validates once and throws a TypeError with a fixed message, which never
 * quotes a URL, token or ARN.
 * @param {object} deps
 * @param {string | URL | (() => string)} [deps.collectorUrl] HTTPS, without credentials or a fragment. Required
 *   without createSink, and refused with it: a consumer has one destination
 * @param {(options: object) => Function} [deps.createSink] another destination. Gets the token(), limits, clock and
 *   onError that createHttpSink() would, and returns the sink:
 *   `(options) => createPostHogSink({ ...options, host, siteId })`
 * @param {(value: unknown) => boolean} [deps.isValidToken] what a token of that destination looks like, such as
 *   isValidPostHogProjectToken. Default: a bearer token
 * @param {string} [deps.secretArn] one of secretArn, token or getToken is required. `token` wins over
 *   `getToken`, which wins over `secretArn`
 * @param {string} [deps.token]
 * @param {(context: { signal: AbortSignal }) => string | Promise<string>} [deps.getToken] called for each batch
 * @param {boolean} [deps.allowLoopbackHttp] also allow http: to loopback, for local tests
 * @param {boolean} [deps.requireAckHeader] default true: the collector must echo the Idempotency-Key. Not for createSink
 * @param {number} [deps.httpTimeoutMs] the sink's timeoutMs; httpMaxRetries, httpMaxTotalMs,
 *   httpBaseDelayMs and httpMaxDelayMs likewise
 * @param {number} [deps.concurrency] and stopOnDefer, unwrapSnsEnvelope, expectedTopicArn, maxBatchDurationMs,
 *   minRemainingMs, defaultRetryDelayMs, maxRetryDelayMs, changeVisibility, onBatchResult: createSqsBatchHandler()
 *   options. changeVisibility also needs sqs:ChangeMessageVisibility, which template.yaml does not grant
 * @param {object} [deps.secretsClient] and GetSecretValueCommand, loadSecretsSdk, region, endpoint, cacheTtlMs, refreshCooldownMs:
 *   createSecretsManagerTokenProvider() options
 * @param {typeof fetch} [deps.fetch] and now, sleep, random: for tests
 * @param {(decision: object) => unknown} [deps.onDelivery] every decision
 * @param {(problem: object) => unknown} [deps.onError] failed decisions, and `{ ok: false, reason }` for a whole batch
 * @param {(line: string) => unknown} [deps.onLog] one JSON line per batch with a failure; default console.error
 * @returns {(event: object, context?: object) => Promise<{ batchItemFailures: { itemIdentifier: string }[] }>}
 */
export function createConsumerHandler(deps) {
  if (deps === null || typeof deps !== "object") throw new TypeError("marque: analytics consumer options must be an object");
  const { collectorUrl, token: fixedToken, allowLoopbackHttp = false, concurrency = CONSUMER_DEFAULTS.concurrency } = deps;
  const createSink = optionalFunction(deps, "createSink");
  if (createSink && collectorUrl !== undefined && collectorUrl !== null) fail("collectorUrl", 'left out with "createSink"');
  const isValidToken = optionalFunction(deps, "isValidToken") ?? isValidBearerToken;
  const minRemainingMs = durationOption(deps, "minRemainingMs");
  const now = optionalFunction(deps, "now");
  const onDelivery = optionalFunction(deps, "onDelivery");
  const onError = optionalFunction(deps, "onError");
  const onBatchResult = optionalFunction(deps, "onBatchResult");
  const onLog = optionalFunction(deps, "onLog") ?? defaultLog;

  let getToken = optionalFunction(deps, "getToken");
  let provider = null;
  if (fixedToken !== undefined && fixedToken !== null) {
    if (!isValidToken(fixedToken)) fail("token", "a valid token: visible ASCII without spaces");
    getToken = () => fixedToken;
  } else if (!getToken) {
    provider = createSecretsManagerTokenProvider({ ...deps, now });
    getToken = provider.getToken;
  }

  let currentToken; // the sink reads it synchronously, so each batch resolves it first
  const sinkOptions = {
    token: () => currentToken,
    allowLoopbackHttp,
    timeoutMs: deps.httpTimeoutMs ?? CONSUMER_DEFAULTS.httpTimeoutMs,
    maxRetries: deps.httpMaxRetries ?? CONSUMER_DEFAULTS.httpMaxRetries,
    maxTotalMs: deps.httpMaxTotalMs ?? CONSUMER_DEFAULTS.httpMaxTotalMs,
    baseDelayMs: deps.httpBaseDelayMs,
    maxDelayMs: deps.httpMaxDelayMs,
    fetch: deps.fetch,
    now,
    sleep: deps.sleep,
    random: deps.random,
    onError: ({ reason }) => { if (reason === "auth_failed") provider?.invalidate(); },
  };
  const sink = createSink
    ? createSink(sinkOptions)
    : createHttpSink({ ...sinkOptions, url: collectorUrl, requireAckHeader: deps.requireAckHeader ?? true });
  const deliverer = createQueueDeliverer({
    sink,
    maxDeliveries: null, // the queue's RedrivePolicy counts deliveries and dead-letters
    defaultRetryDelayMs: deps.defaultRetryDelayMs,
    maxRetryDelayMs: deps.maxRetryDelayMs,
    now,
    onDelivery,
    onError,
  });

  const handleSqsEvent = createSqsBatchHandler({
    deliverer,
    concurrency,
    minRemainingMs,
    stopOnDefer: deps.stopOnDefer,
    unwrapSnsEnvelope: deps.unwrapSnsEnvelope,
    expectedTopicArn: deps.expectedTopicArn,
    maxBatchDurationMs: deps.maxBatchDurationMs,
    changeVisibility: deps.changeVisibility,
    onError,
    onBatchResult(summary) {
      if (summary.failed > 0) {
        const reasons = {};
        for (const { ok, reason } of summary.result?.results ?? []) {
          if (!ok && REASON_CODE.test(reason)) reasons[reason] = (reasons[reason] ?? 0) + 1;
        }
        writeLog(onLog, summary.reason === "completed" ? "delivery_failed" : summary.reason, { ...countsOf(summary), reasons });
      }
      return onBatchResult?.(summary);
    },
  });

  /** The token, or the reason there is none. Never rejects, and leaves minRemainingMs of Lambda time. */
  async function resolveToken(context) {
    let remainingMs;
    try {
      remainingMs = context?.getRemainingTimeInMillis?.();
    } catch {
      // Not a Lambda context.
    }
    const waitMs = Math.min(MAX_TOKEN_WAIT_MS, Number.isFinite(remainingMs) ? remainingMs - minRemainingMs : Infinity);
    if (waitMs <= 0) return { reason: "no_time_remaining" };
    const controller = new AbortController();
    let expired = false;
    try {
      const value = await within(waitMs, Promise.resolve(getToken({ signal: controller.signal })), () => {
        expired = true;
        controller.abort();
      });
      if (expired) return { reason: "secret_unavailable" };
      if (isValidToken(value)) return { token: value };
      if (value !== undefined && value !== null && value !== "") return { reason: "invalid_token" };
      return { reason: provider?.lastReason() ?? "missing_token" };
    } catch {
      return { reason: "secret_unavailable" };
    }
  }

  return async function marqueAnalyticsConsumer(event, context = undefined) {
    const ids = recordIds(event);
    if (ids.length === 0) return keepAll([]);
    const { token, reason } = await resolveToken(context);
    if (token === undefined) {
      writeLog(onLog, reason, countsOf({ total: ids.length, failed: ids.length }));
      try { Promise.resolve(onError?.(Object.freeze({ ok: false, reason }))).catch(noop); } catch { /* a hook cannot affect delivery */ }
      return keepAll(ids);
    }
    currentToken = token;
    return handleSqsEvent(event, context);
  };
}

// ---------------------------------------------------------------------------
// Lambda entrypoint
// ---------------------------------------------------------------------------

/** A whole number within the bounds, else undefined for the default. */
function integerEnv(value, min, max) {
  if (typeof value !== "string" || !/^\d{1,9}$/.test(value)) return undefined;
  const number = Number(value);
  return number >= min && number <= max ? number : undefined;
}

/** Each destination and the variables it requires. */
const DESTINATION_ENV = Object.freeze({
  collector: ["MARQUE_ANALYTICS_COLLECTOR_URL", "MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN"],
  posthog: ["MARQUE_ANALYTICS_POSTHOG_HOST", "MARQUE_ANALYTICS_POSTHOG_SITE_ID", "MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN"],
});

/** The destination, null for an unknown one, with the variables it lacks and those that belong to another. */
function readDestination(env) {
  const name = env.MARQUE_ANALYTICS_DESTINATION || "collector";
  if (!Object.hasOwn(DESTINATION_ENV, name)) return { destination: null, missing: [], conflicting: [] };
  const { [name]: own, ...others } = DESTINATION_ENV;
  return { destination: name, missing: own.filter((key) => !env[key]), conflicting: Object.values(others).flat().filter((key) => env[key]) };
}

/**
 * The consumer's options from the environment. A number that is out of range takes its default. An unknown
 * destination, or a setting of the one not chosen, throws a TypeError: events never go to a destination by guess.
 *   MARQUE_ANALYTICS_DESTINATION                 "collector" (default) or "posthog"
 *   MARQUE_ANALYTICS_COLLECTOR_URL               collector: required, https://
 *   MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN  collector: required; the secret's plain text is the bearer token
 *   MARQUE_ANALYTICS_POSTHOG_HOST                posthog: required, such as https://us.i.posthog.com
 *   MARQUE_ANALYTICS_POSTHOG_SITE_ID             posthog: required, an ID you chose, such as example.com
 *   MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN    posthog: required; the secret's plain text is the project token
 *   MARQUE_ANALYTICS_HTTP_TIMEOUT_MS             default 3000, one attempt
 *   MARQUE_ANALYTICS_HTTP_MAX_RETRIES            default 1, or 0 for posthog, where SQS alone retries; 0..5
 *   MARQUE_ANALYTICS_HTTP_MAX_TOTAL_MS           default 6000, all attempts for one event
 *   MARQUE_ANALYTICS_CONSUMER_CONCURRENCY        default 4, 1..10
 *   MARQUE_ANALYTICS_MIN_REMAINING_MS            default 2000, Lambda time kept back to report failures
 *   MARQUE_ANALYTICS_UNWRAP_SNS                  exactly "true": SNS without RawMessageDelivery
 *   MARQUE_ANALYTICS_EXPECTED_TOPIC_ARN          optional, only with MARQUE_ANALYTICS_UNWRAP_SNS
 *   MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP         exactly "true": http: to loopback, for local tests
 *   MARQUE_ANALYTICS_AWS_REGION                  optional, for Secrets Manager
 *   MARQUE_ANALYTICS_AWS_ENDPOINT                optional, for Secrets Manager
 * @returns {object} createConsumerHandler() options, with `posthog: { host, siteId }` in place of `collectorUrl` for PostHog
 */
export function consumerConfigFromEnv(env = process.env) {
  const { destination, conflicting } = readDestination(env);
  if (destination === null) throw new TypeError('marque: MARQUE_ANALYTICS_DESTINATION must be "collector" or "posthog"');
  if (conflicting.length > 0) throw new TypeError(`marque: analytics destination "${destination}" does not use ${conflicting.join(", ")}`);
  const unwrapSnsEnvelope = env.MARQUE_ANALYTICS_UNWRAP_SNS === "true";
  return {
    ...(destination === "posthog" ? {
      posthog: { host: env.MARQUE_ANALYTICS_POSTHOG_HOST || undefined, siteId: env.MARQUE_ANALYTICS_POSTHOG_SITE_ID || undefined },
      secretArn: env.MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN || undefined,
    } : {
      collectorUrl: env.MARQUE_ANALYTICS_COLLECTOR_URL || undefined,
      secretArn: env.MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN || undefined,
    }),
    httpTimeoutMs: integerEnv(env.MARQUE_ANALYTICS_HTTP_TIMEOUT_MS, 1, 30_000) ?? CONSUMER_DEFAULTS.httpTimeoutMs,
    httpMaxRetries: integerEnv(env.MARQUE_ANALYTICS_HTTP_MAX_RETRIES, 0, 5) ??
      (destination === "posthog" ? CONSUMER_DEFAULTS.posthogMaxRetries : CONSUMER_DEFAULTS.httpMaxRetries),
    httpMaxTotalMs: integerEnv(env.MARQUE_ANALYTICS_HTTP_MAX_TOTAL_MS, 1, 60_000) ?? CONSUMER_DEFAULTS.httpMaxTotalMs,
    concurrency: integerEnv(env.MARQUE_ANALYTICS_CONSUMER_CONCURRENCY, 1, 10) ?? CONSUMER_DEFAULTS.concurrency,
    minRemainingMs: integerEnv(env.MARQUE_ANALYTICS_MIN_REMAINING_MS, 0, 900_000) ?? CONSUMER_DEFAULTS.minRemainingMs,
    unwrapSnsEnvelope,
    expectedTopicArn: unwrapSnsEnvelope ? env.MARQUE_ANALYTICS_EXPECTED_TOPIC_ARN || undefined : undefined,
    allowLoopbackHttp: env.MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP === "true",
    region: env.MARQUE_ANALYTICS_AWS_REGION || undefined,
    endpoint: env.MARQUE_ANALYTICS_AWS_ENDPOINT || undefined,
  };
}

async function createHandlerFromEnv(env) {
  const { posthog, ...config } = consumerConfigFromEnv(env);
  if (!posthog) return createConsumerHandler(config);
  const { createPostHogSink, isValidPostHogProjectToken } = await loadPostHog();
  return createConsumerHandler({
    ...config,
    isValidToken: isValidPostHogProjectToken,
    createSink: (options) => createPostHogSink({ ...options, ...posthog }),
  });
}

const ENV_KEYS = [
  "MARQUE_ANALYTICS_DESTINATION", ...Object.values(DESTINATION_ENV).flat(), "MARQUE_ANALYTICS_HTTP_TIMEOUT_MS", "MARQUE_ANALYTICS_HTTP_MAX_RETRIES",
  "MARQUE_ANALYTICS_HTTP_MAX_TOTAL_MS", "MARQUE_ANALYTICS_CONSUMER_CONCURRENCY", "MARQUE_ANALYTICS_MIN_REMAINING_MS",
  "MARQUE_ANALYTICS_UNWRAP_SNS", "MARQUE_ANALYTICS_EXPECTED_TOPIC_ARN", "MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP",
  "MARQUE_ANALYTICS_AWS_REGION", "MARQUE_ANALYTICS_AWS_ENDPOINT",
];
let cached = { key: null, handler: null };

/**
 * Lambda entrypoint (`consumer.handler`). Configuration is read from process.env on first use, and
 * again only if it changes. A bad one never throws and never deletes a message: each batch logs one
 * config_invalid line, with the names of missing and conflicting variables, and stays in the queue.
 */
export async function handler(event, context = undefined) {
  const key = JSON.stringify(ENV_KEYS.map((name) => process.env[name] ?? null));
  if (cached.key !== key) {
    cached = { key, handler: createHandlerFromEnv(process.env).catch(() => null) }; // null is reported below, for every batch
  }
  const consume = await cached.handler;
  if (!consume) {
    const ids = recordIds(event);
    const { missing, conflicting } = readDestination(process.env);
    writeLog(defaultLog, "config_invalid", {
      ...countsOf({ total: ids.length, failed: ids.length }), missing, ...(conflicting.length > 0 ? { conflicting } : {}),
    });
    return keepAll(ids);
  }
  return consume(event, context);
}
