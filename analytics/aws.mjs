// AWS transports for the portable queue in ./queue.mjs: SQS and SNS producers,
// and a Lambda handler for SQS batches. Opt-in, and no package is needed: pass
// your own send callback or SDK v3 client, or let the module load the client the
// Lambda runtime already includes, the first time an event is sent.
// No URL, ARN, credential, body or error text reaches an error or diagnostic.
import { createQueueDeliverer, QUEUE_ENVELOPE_SCHEMA } from "./queue.mjs";

export const AWS_QUEUE_TRANSPORTS = Object.freeze(["sqs", "sns"]);
export const DEFAULT_AWS_DURABLE_TRANSPORT = "sqs";

export const DEFAULT_SQS_BATCH_OPTIONS = Object.freeze({
  concurrency: 4,
  stopOnDefer: true,
  unwrapSnsEnvelope: false,
  minRemainingMs: 2_000,
});

const DEFAULT_MESSAGE_GROUP_ID = "marque-analytics";
/** SQS's own limit for a visibility timeout: 12 hours. */
const MAX_VISIBILITY_TIMEOUT_SECONDS = 43_200;
/** How long an aborted batch may take to report what it did deliver. */
const ABORT_GRACE_MS = 250;

// The URL parser silently drops or rewrites these.
const UNSAFE_URL_CHARS = /[\\\s\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SQS_QUEUE_PATH = /^\/\d{12}\/([A-Za-z0-9_-]{1,80}|[A-Za-z0-9_-]{1,75}\.fifo)$/;
const SNS_TOPIC_ARN = /^arn:aws[a-z-]*:sns:[a-z0-9-]+:\d{12}:([A-Za-z0-9_-]{1,256}|[A-Za-z0-9_-]{1,251}\.fifo)$/;
const REGION = /^[a-z0-9-]{1,64}$/;
const MESSAGE_GROUP_ID = /^[\x21-\x7e]{1,128}$/;

const noop = () => undefined;

/** Call a hook, containing a throw or a rejection. */
function callHook(hook, ...args) {
  if (typeof hook !== "function") return;
  try {
    Promise.resolve(hook(...args)).then(noop, noop);
  } catch {
    // Telemetry about telemetry: nothing depends on it.
  }
}

// --- Validation ----------------------------------------------------------------

/** An https: URL without credentials, query or fragment (or loopback http:), or null. */
function parseAwsUrl(value, allowLoopbackHttp) {
  if (typeof value !== "string" || UNSAFE_URL_CHARS.test(value) || /[?#]/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null; // the parser's error message quotes the URL
  }
  if (url.username !== "" || url.password !== "") return null;
  if (url.protocol === "https:") return url;
  return allowLoopbackHttp === true && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) ? url : null;
}

/**
 * True for https://<any host>/<12-digit account>/<queue name>. The host is not limited to
 * amazonaws.com: VPC endpoints and SQS-compatible services have their own.
 * @param {unknown} value
 * @param {{ allowLoopbackHttp?: boolean }} [options] also allow http: to 127.0.0.1, localhost and [::1]
 * @returns {boolean}
 */
export function isValidSqsQueueUrl(value, { allowLoopbackHttp = false } = {}) {
  const url = parseAwsUrl(value, allowLoopbackHttp);
  return url !== null && SQS_QUEUE_PATH.test(url.pathname);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSnsTopicArn(value) {
  return typeof value === "string" && SNS_TOPIC_ARN.test(value);
}

/**
 * @param {unknown} url
 * @returns {boolean}
 */
export function isFifoQueueUrl(url) {
  return typeof url === "string" && url.endsWith(".fifo");
}

/**
 * @param {unknown} arn
 * @returns {boolean}
 */
export function isFifoTopicArn(arn) {
  return typeof arn === "string" && arn.endsWith(".fifo");
}

function optionsObject(options, label) {
  if (options === null || typeof options !== "object") throw new TypeError(`marque: ${label} options must be an object`);
  return options;
}

function optionalFunction(options, name, label) {
  const value = options[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "function") throw new TypeError(`marque: ${label} option "${name}" must be a function`);
  return value;
}

function booleanOption(options, name, fallback, label) {
  const value = options[name] === undefined ? fallback : options[name];
  if (typeof value !== "boolean") throw new TypeError(`marque: ${label} option "${name}" must be a boolean`);
  return value;
}

function integerOption(options, name, fallback, min, max, label) {
  const value = options[name] === undefined ? fallback : options[name];
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`marque: ${label} option "${name}" must be an integer from ${min} to ${max}`);
  }
  return value;
}

// --- Errors ----------------------------------------------------------------------

/** Error names and codes of SQS, SNS, SDK v3, KMS and Node, by what they mean for a producer. */
const ERROR_REASONS = new Map(Object.entries({
  queue_timeout: [
    "AbortError", "TimeoutError", "RequestTimeout", "RequestTimeoutException", "ETIMEDOUT", "ESOCKETTIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  ],
  queue_overloaded: [
    "Throttling", "ThrottlingException", "Throttled", "ThrottledException", "RequestThrottled", "RequestThrottledException",
    "TooManyRequestsException", "RequestLimitExceeded", "BandwidthLimitExceeded", "LimitExceededException", "OverLimit", "SlowDown",
    "KmsThrottled", "KMSThrottling", "KMSThrottlingException",
  ],
  queue_auth_failed: [
    "AccessDenied", "AccessDeniedException", "AuthorizationError", "AuthorizationErrorException", "NotAuthorized",
    "CredentialsProviderError", "ProviderError", "TokenProviderError", "ExpiredToken", "ExpiredTokenException", "RequestExpired",
    "InvalidAccessKeyId", "InvalidClientTokenId", "InvalidSecurity", "InvalidSignatureException", "SignatureDoesNotMatch",
    "MissingAuthenticationToken", "MissingAuthenticationTokenException", "UnrecognizedClientException", "OptInRequired",
    "KmsAccessDenied", "KMSAccessDenied", "KMSAccessDeniedException",
  ],
  queue_misconfigured: [
    "QueueDoesNotExist", "NonExistentQueue", "QueueDeletedRecently", "NotFound", "NotFoundException", "ResourceNotFoundException",
    "InvalidAddress", "UnsupportedOperation", "UnknownEndpoint", "UnknownOperationException",
    "KmsDisabled", "KmsInvalidKeyUsage", "KmsInvalidState", "KmsNotFound", "KmsOptInRequired",
    "KMSDisabled", "KMSDisabledException", "KMSInvalidState", "KMSInvalidStateException", "KMSNotFound", "KMSNotFoundException",
    "KMSOptInRequired",
    "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED", "MODULE_NOT_FOUND", "ERR_INVALID_URL",
  ],
  queue_rejected: [
    "InvalidMessageContents", "InvalidAttributeName", "InvalidAttributeValue", "InvalidParameter", "InvalidParameterException",
    "InvalidParameterValue", "InvalidParameterValueException", "InvalidParameterCombination", "MissingParameter",
    "ValidationError", "ValidationException", "SerializationException", "MalformedQueryString",
  ],
  queue_unavailable: [
    "InternalError", "InternalErrorException", "InternalFailure", "InternalServerError", "ServiceUnavailable", "ServiceUnavailableException",
    "NetworkingError", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN",
    "UND_ERR_SOCKET",
  ],
}).flatMap(([reason, names]) => names.map(name => [name, reason])));

// As in ./queue.mjs. A retry reuses the event's Idempotency-Key, so an unknown failure is safe to retry.
const RETRYABLE_REASONS = new Set(["queue_timeout", "queue_overloaded", "queue_unavailable", "queue_error"]);

const failure = reason => Object.freeze({ ok: false, reason, retryable: RETRYABLE_REASONS.has(reason) });

function reasonForStatus(status) {
  if (!Number.isInteger(status)) return null;
  if (status === 408) return "queue_timeout";
  if (status === 429) return "queue_overloaded";
  if (status === 401 || status === 403) return "queue_auth_failed";
  if (status === 404) return "queue_misconfigured";
  if (status >= 500) return "queue_unavailable";
  return status >= 400 ? "queue_rejected" : null;
}

/**
 * What a failed AWS call means for the event. Reads only the error's name, code and HTTP
 * status: its message and stack can hold the queue URL, the account or a credential.
 * @param {unknown} error
 * @returns {{ ok: false, reason: string, retryable: boolean }} reason is one of QUEUE_PRODUCER_REASONS
 */
export function classifyAwsQueueError(error) {
  const read = getter => {
    try {
      return getter();
    } catch {
      return undefined;
    }
  };
  // The name first: SQS reports throttling as a 403, for example.
  for (const value of [read(() => error?.name), read(() => error?.Code), read(() => error?.code)]) {
    if (typeof value !== "string") continue;
    const reason = ERROR_REASONS.get(value.replace(/^AWS\.SimpleQueueService\./, ""));
    if (reason) return failure(reason);
  }
  return failure(reasonForStatus(read(() => error?.$metadata?.httpStatusCode)) ?? "queue_error");
}

// --- Producers ---------------------------------------------------------------------

// Lambda's Node.js runtimes include these clients. Elsewhere, install one or pass `client`,
// a send callback or `loadSdk`. The import() calls stay literal so the build can check them, and each
// is directly inside a try, so that a bundler that cannot resolve it treats it as optional.
async function loadSqsSdk() {
  try {
    return await import("@aws-sdk/client-sqs");
  } catch (error) {
    throw sdkLoadError(error);
  }
}

async function loadSnsSdk() {
  try {
    return await import("@aws-sdk/client-sns");
  } catch (error) {
    throw sdkLoadError(error);
  }
}

/** A bundle throws a plain Error for an SDK it left out: give it the code Node uses for a missing module. */
function sdkLoadError(error) {
  if (error && (error.code || error.name !== "Error")) return error;
  return Object.assign(new Error("AWS SDK client not available"), { code: "MODULE_NOT_FOUND" });
}

const SQS = Object.freeze({
  name: "sqs", label: "SQS queue", method: "sendMessage", command: "SendMessageCommand", client: "SQSClient",
  loadSdk: loadSqsSdk,
});
const SNS = Object.freeze({
  name: "sns", label: "SNS queue", method: "publish", command: "PublishCommand", client: "SNSClient",
  loadSdk: loadSnsSdk,
});

/** `(params, context) => Promise<output>` over the callback, the client or the lazily loaded SDK. */
function createSender(service, options) {
  const { label, method, command } = service;
  const callback = optionalFunction(options, method, label);
  const Command = optionalFunction(options, command, label);
  const loadSdk = optionalFunction(options, "loadSdk", label) ?? service.loadSdk;
  const { client = null, region, endpoint } = options;
  const allowLoopbackHttp = booleanOption(options, "allowLoopbackHttp", false, label);
  if (client !== null && typeof client.send !== "function" && typeof client[method] !== "function") {
    throw new TypeError(`marque: ${label} option "client" must be an AWS SDK v3 client`);
  }
  if (region !== undefined && !(typeof region === "string" && REGION.test(region))) {
    throw new TypeError(`marque: ${label} option "region" must be an AWS region name`);
  }
  if (endpoint !== undefined && parseAwsUrl(endpoint, allowLoopbackHttp) === null) {
    throw new TypeError(`marque: ${label} option "endpoint" must be an https: URL without credentials, a query or a fragment`);
  }

  if (callback) return (params, { signal, timeoutMs }) => callback(params, { signal, timeoutMs });

  const viaCommand = (target, CommandClass) => (params, { signal }) =>
    target.send(new CommandClass(params), signal ? { abortSignal: signal } : {});
  if (client !== null) {
    if (Command && typeof client.send === "function") return viaCommand(client, Command);
    if (typeof client[method] === "function") {
      return (params, { signal }) => client[method](params, signal ? { abortSignal: signal } : {});
    }
  }

  let loading = null;
  const load = () => {
    loading ??= Promise.resolve(loadSdk()).then(sdk => {
      // With no region or endpoint here, the SDK reads AWS_REGION, AWS_ENDPOINT_URL and so on itself.
      const target = client ?? new sdk[service.client]({ ...(region ? { region } : {}), ...(endpoint ? { endpoint } : {}) });
      return viaCommand(target, Command ?? sdk[command]);
    }).catch(error => {
      loading = null; // one failed load must not disable the queue for good
      throw error;
    });
    return loading;
  };
  return async (params, context) => {
    const send = await load();
    // The caller stopped waiting while the SDK loaded.
    if (context.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return send(params, context);
  };
}

/** `target` as a getter that returns a valid target or null. A fixed one is checked now, without quoting it. */
function targetReader(target, isValid, message) {
  if (typeof target !== "function") {
    if (!isValid(target)) throw new TypeError(message);
    return () => target;
  }
  return () => {
    const value = target();
    return isValid(value) ? value : null;
  };
}

function createDriver(service, options, readTarget, isFifo, buildParams) {
  const send = createSender(service, options);
  const messageGroupId = options.messageGroupId === undefined ? DEFAULT_MESSAGE_GROUP_ID : options.messageGroupId;
  if (typeof messageGroupId !== "string" || !MESSAGE_GROUP_ID.test(messageGroupId)) {
    throw new TypeError(`marque: ${service.label} option "messageGroupId" must be 1 to 128 visible ASCII characters`);
  }

  return Object.freeze({
    name: service.name,
    /** Send one queue item. Never throws. Only a response with a MessageId counts as sent. */
    async enqueue(item, context) {
      try {
        let target;
        try {
          target = readTarget();
        } catch {
          target = null;
        }
        if (target === null) return failure("queue_misconfigured");
        const output = await send({
          ...buildParams(target, item.body),
          MessageAttributes: { "marque.schema": { DataType: "String", StringValue: QUEUE_ENVELOPE_SCHEMA } },
          ...(isFifo(target) ? { MessageGroupId: messageGroupId, MessageDeduplicationId: item.idempotencyKey } : {}),
        }, context ?? {});
        const messageId = output?.MessageId;
        return typeof messageId === "string" && messageId !== "" ? { ok: true, messageId } : failure("queue_unconfirmed_ack");
      } catch (error) {
        return classifyAwsQueueError(error);
      }
    },
  });
}

/**
 * An SQS driver for createQueueSink(). Sends through, in this order: `sendMessage`, `client`, or
 * the SDK v3 client that `loadSdk` returns. Throws a TypeError on a bad configuration, with a
 * fixed message.
 * @param {object} options
 * @param {string | (() => string)} options.queueUrl a function is read for each event, and a
 *   missing or invalid value then fails that event with queue_misconfigured
 * @param {boolean} [options.allowLoopbackHttp] also allow http: to loopback, for local tests
 * @param {(params: object, context: { signal: AbortSignal, timeoutMs: number }) => Promise<{ MessageId: string }>} [options.sendMessage]
 *   must resolve to SQS's response: without a MessageId the event fails with queue_unconfirmed_ack
 * @param {object} [options.client] an SDK v3 SQSClient or SQS
 * @param {Function} [options.SendMessageCommand] for `client`; default: from the SDK
 * @param {() => Promise<object>} [options.loadSdk] default: import("@aws-sdk/client-sqs")
 * @param {string} [options.region]
 * @param {string} [options.endpoint]
 * @param {string} [options.messageGroupId] FIFO queues only; default "marque-analytics"
 * @returns {{ name: "sqs", enqueue: (item: object, context: object) => Promise<object> }}
 */
export function createSqsQueue(options) {
  const { queueUrl } = optionsObject(options, SQS.label);
  const allowLoopbackHttp = booleanOption(options, "allowLoopbackHttp", false, SQS.label);
  const readTarget = targetReader(
    queueUrl,
    value => isValidSqsQueueUrl(value, { allowLoopbackHttp }),
    'marque: SQS queue option "queueUrl" must be an https: SQS queue URL, or a function',
  );
  return createDriver(SQS, options, readTarget, isFifoQueueUrl, (QueueUrl, MessageBody) => ({ QueueUrl, MessageBody }));
}

/**
 * An SNS driver for createQueueSink(). Like createSqsQueue(), with `topicArn`, `publish` and
 * `PublishCommand`. Subscribe the SQS queue with RawMessageDelivery, so that it holds the body
 * the producer sent.
 * @param {object} options
 * @param {string | (() => string)} options.topicArn
 * @param {boolean} [options.allowLoopbackHttp] also allow an http: loopback `endpoint`
 * @param {(params: object, context: { signal: AbortSignal, timeoutMs: number }) => Promise<{ MessageId: string }>} [options.publish]
 * @param {object} [options.client] an SDK v3 SNSClient or SNS
 * @param {Function} [options.PublishCommand]
 * @param {() => Promise<object>} [options.loadSdk] default: import("@aws-sdk/client-sns")
 * @param {string} [options.region]
 * @param {string} [options.endpoint]
 * @param {string} [options.messageGroupId] FIFO topics only; default "marque-analytics"
 * @returns {{ name: "sns", enqueue: (item: object, context: object) => Promise<object> }}
 */
export function createSnsQueue(options) {
  const { topicArn } = optionsObject(options, SNS.label);
  const readTarget = targetReader(
    topicArn, isValidSnsTopicArn, 'marque: SNS queue option "topicArn" must be an SNS topic ARN, or a function',
  );
  return createDriver(SNS, options, readTarget, isFifoTopicArn, (TopicArn, Message) => ({ TopicArn, Message }));
}

/**
 * The driver for `options.transport`: "sqs" (default) or "sns". The other options are those of
 * createSqsQueue() or createSnsQueue().
 * @param {object} options
 */
export function createAwsQueue(options) {
  const { transport = DEFAULT_AWS_DURABLE_TRANSPORT } = optionsObject(options, "AWS queue");
  if (!AWS_QUEUE_TRANSPORTS.includes(transport)) throw new TypeError('marque: AWS queue option "transport" must be "sqs" or "sns"');
  return transport === "sns" ? createSnsQueue(options) : createSqsQueue(options);
}

// --- Consumer ------------------------------------------------------------------------

/**
 * The published message inside an SNS notification, for a subscription without
 * RawMessageDelivery. The topic check catches a wrong subscription. It is not a signature
 * check: only the queue policy decides who may send.
 * @param {unknown} rawBody an SQS record body
 * @param {{ expectedTopicArn?: string }} [options]
 * @returns {string | { ok: false, reason: "invalid_sns_envelope" }}
 */
export function unwrapSnsNotificationBody(rawBody, { expectedTopicArn } = {}) {
  let notification = null;
  try {
    notification = typeof rawBody === "string" ? JSON.parse(rawBody) : null;
  } catch {
    // Reported below.
  }
  const valid = notification?.Type === "Notification" && typeof notification.Message === "string" &&
    (expectedTopicArn === undefined || notification.TopicArn === expectedTopicArn);
  return valid ? notification.Message : Object.freeze({ ok: false, reason: "invalid_sns_envelope" });
}

const nonNegativeInteger = value => (/^\d{1,15}$/.test(value ?? "") ? Number(value) : undefined);

const validRecords = event =>
  (Array.isArray(event?.Records) ? event.Records : []).filter(record => typeof record?.messageId === "string" && record.messageId !== "");

const batchResponse = ids => ({ batchItemFailures: [...new Set(ids)].map(itemIdentifier => ({ itemIdentifier })) });

/**
 * A Lambda handler for an SQS event source with ReportBatchItemFailures. It reports every record
 * that was not confirmed as delivered, so SQS keeps it, retries it after the visibility timeout,
 * and moves it to the dead-letter queue after the RedrivePolicy's maxReceiveCount.
 *
 * It stops `minRemainingMs` before the Lambda timeout: records that are not finished by then are
 * reported too. One that was still in flight can be delivered twice, with the same Idempotency-Key.
 * @param {object} options needs `sink` or `deliverer`
 * @param {(event: object, options: object) => Promise<object>} [options.sink] such as createHttpSink()
 * @param {{ deliverBatch: Function }} [options.deliverer] createQueueDeliverer(), with `maxDeliveries: null`
 * @param {number} [options.concurrency] 1 to 10
 * @param {boolean} [options.stopOnDefer] stop the batch when the collector cannot take events now
 * @param {boolean} [options.unwrapSnsEnvelope] for an SNS subscription without RawMessageDelivery
 * @param {string} [options.expectedTopicArn] with unwrapSnsEnvelope: the only topic to accept
 * @param {number} [options.maxBatchDurationMs]
 * @param {number} [options.minRemainingMs]
 * @param {number} [options.defaultRetryDelayMs] for the deliverer: first backoff, doubled for each delivery
 * @param {number} [options.maxRetryDelayMs] for the deliverer: cap on the backoff and on Retry-After
 * @param {(request: { receiptHandle: string, visibilityTimeoutSeconds: number, message: object, decision: object }, context: { signal: AbortSignal }) => unknown} [options.changeVisibility]
 *   apply a retry's own delay instead of the queue's visibility timeout: the backoff, or the collector's
 *   Retry-After if that is longer, up to maxRetryDelayMs, in whole seconds rounded up and at most SQS's
 *   12 hours. Without it, both delay options have no effect on when SQS retries
 * @param {() => number} [options.now] epoch milliseconds, for the deliverer
 * @param {Function} [options.onDelivery] for the deliverer
 * @param {(summary: { reason: string, total: number, acknowledged: number, failed: number, result: object | null }) => unknown} [options.onBatchResult]
 *   reason: completed, no_time_remaining, deadline_exceeded or batch_error
 * @param {Function} [options.onError] for the deliverer; also `{ ok: false, reason }` for a batch that did not complete
 * @returns {(event: object, context?: object) => Promise<{ batchItemFailures: { itemIdentifier: string }[] }>}
 */
export function createSqsBatchHandler(options) {
  const label = "SQS batch handler";
  const { sink, expectedTopicArn } = optionsObject(options, label);
  const concurrency = integerOption(options, "concurrency", DEFAULT_SQS_BATCH_OPTIONS.concurrency, 1, 10, label);
  const minRemainingMs = integerOption(options, "minRemainingMs", DEFAULT_SQS_BATCH_OPTIONS.minRemainingMs, 0, 900_000, label);
  const maxBatchDurationMs = integerOption(options, "maxBatchDurationMs", undefined, 1, 900_000, label);
  const stopOnDefer = booleanOption(options, "stopOnDefer", DEFAULT_SQS_BATCH_OPTIONS.stopOnDefer, label);
  const unwrapSnsEnvelope = booleanOption(options, "unwrapSnsEnvelope", DEFAULT_SQS_BATCH_OPTIONS.unwrapSnsEnvelope, label);
  if (expectedTopicArn !== undefined && !isValidSnsTopicArn(expectedTopicArn)) {
    throw new TypeError(`marque: ${label} option "expectedTopicArn" must be an SNS topic ARN`);
  }
  const changeVisibility = optionalFunction(options, "changeVisibility", label);
  const onBatchResult = optionalFunction(options, "onBatchResult", label);
  const onDelivery = optionalFunction(options, "onDelivery", label);
  const onError = optionalFunction(options, "onError", label);
  const now = optionalFunction(options, "now", label);

  let { deliverer } = options;
  if (deliverer === undefined || deliverer === null) {
    if (typeof sink !== "function") throw new TypeError(`marque: ${label} needs a "sink" function or a "deliverer"`);
    deliverer = createQueueDeliverer({
      sink,
      maxDeliveries: null, // the queue's RedrivePolicy counts deliveries and dead-letters
      defaultRetryDelayMs: options.defaultRetryDelayMs,
      maxRetryDelayMs: options.maxRetryDelayMs,
      now,
      onDelivery,
      onError,
    });
  } else if (typeof deliverer.deliverBatch !== "function") {
    throw new TypeError(`marque: ${label} option "deliverer" must have deliverBatch()`);
  }

  /** Milliseconds this batch may take, or Infinity. */
  const budgetFor = context => {
    let remainingMs;
    try {
      remainingMs = context?.getRemainingTimeInMillis?.();
    } catch {
      // Not a Lambda context.
    }
    return Math.min(Number.isFinite(remainingMs) ? remainingMs - minRemainingMs : Infinity, maxBatchDurationMs ?? Infinity);
  };

  const toMessage = record => ({
    id: record.messageId,
    body: record.body,
    deliveryCount: nonNegativeInteger(record.attributes?.ApproximateReceiveCount),
    receipt: record.receiptHandle,
    enqueuedAt: nonNegativeInteger(record.attributes?.SentTimestamp),
  });

  return async function handleSqsEvent(event, context = undefined) {
    const records = validRecords(event);
    const ids = records.map(record => record.messageId);
    if (ids.length === 0) return batchResponse([]);

    const messages = records.map(toMessage);
    // The messages themselves, not their IDs: if SQS ever repeats an ID, one ACK must not cover both.
    const acknowledged = new Set();
    const unacknowledged = () => messages.filter(message => !acknowledged.has(message)).map(({ id }) => id);

    const finish = (reason, failedIds, result = null) => {
      const response = batchResponse(failedIds);
      const failed = response.batchItemFailures.length;
      if (reason !== "completed") callHook(onError, Object.freeze({ ok: false, reason }));
      callHook(onBatchResult, Object.freeze({ reason, total: ids.length, acknowledged: ids.length - failed, failed, result }));
      return response;
    };

    const budgetMs = budgetFor(context);
    if (budgetMs <= 0) return finish("no_time_remaining", ids);

    const controller = new AbortController();
    const { signal } = controller;
    const timers = [];
    const after = ms => new Promise(resolve => { timers.push(setTimeout(resolve, ms)); });
    try {
      const batch = Promise.resolve(deliverer.deliverBatch(messages, {
        concurrency,
        signal,
        stopOnDefer,
        // Lambda deletes what the response does not report, so an ACK only has to be remembered.
        onAck: message => {
          acknowledged.add(message);
          return { ok: true };
        },
        ...(unwrapSnsEnvelope ? { parseBody: body => unwrapSnsNotificationBody(body, { expectedTopicArn }) } : {}),
        ...(changeVisibility ? {
          onRetry: async (message, decision) => {
            const delayMs = decision?.delayMs;
            if (!(delayMs > 0) || !message?.receipt) return;
            const visibilityTimeoutSeconds = Math.min(MAX_VISIBILITY_TIMEOUT_SECONDS, Math.max(0, Math.ceil(delayMs / 1000)));
            try {
              await changeVisibility({ receiptHandle: message.receipt, visibilityTimeoutSeconds, message, decision }, { signal });
            } catch {
              // The record is reported as failed either way: SQS then uses the queue's own timeout.
            }
          },
        } : {}),
      }));
      batch.catch(noop); // a custom deliverer can still fail after the deadline has won
      const deadline = budgetMs === Infinity ? new Promise(noop) : after(budgetMs).then(() => {
        controller.abort();
        // A delivery that ignores the signal must not hold the response past the Lambda timeout.
        return after(Math.min(ABORT_GRACE_MS, Math.floor(minRemainingMs / 2)));
      }).then(() => null);
      const result = await Promise.race([batch, deadline]);
      if (result === null) return finish("deadline_exceeded", unacknowledged());

      const failedIds = new Set(result?.failedIds);
      const delivered = new Set([...(result?.acknowledgedIds ?? [])].filter(id => !failedIds.has(id)));
      return finish(signal.aborted ? "deadline_exceeded" : "completed", ids.filter(id => !delivered.has(id)), result);
    } catch {
      // Only the deadline aborts the signal before this: a deliverer that then rejects was cut off.
      const reason = signal.aborted ? "deadline_exceeded" : "batch_error";
      controller.abort();
      return finish(reason, unacknowledged());
    } finally {
      timers.forEach(clearTimeout);
    }
  };
}
