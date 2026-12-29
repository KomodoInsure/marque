// A scheduled serverless forwarder: takes the events that ingress-handler.mjs stored in Postgres and
// sends them to PostHog, or to an HTTPS collector. Each call is one short, bounded run, and calls may
// overlap. It repeats a few helpers of ingress-handler.mjs, so that each function can be copied alone.
//
// Copy it to a Vercel project as api/marque-forward.mjs, install `pg`, and import from
// "@komodoinsure/marque/analytics/..." instead of the relative paths. Vercel Cron calls it with CRON_SECRET.
//
// Environment, all of it separate for Production and Preview:
//   CRON_SECRET                      at least 16 characters, and not an ingress token
//   MARQUE_ANALYTICS_PG_WORKER_URL   URL of the worker role, never the admin's POSTGRES_URL
//   MARQUE_PG_CA_CERT                PEM certificate of the server's CA, unless a public CA signed it
//   MARQUE_ANALYTICS_ENV             "production" or "test"
//   MARQUE_ANALYTICS_SCHEMA          optional: "marque_analytics" or "marque_analytics_test", to match
//   MARQUE_ANALYTICS_SINK            "posthog" (default) or "http"
//     posthog: POSTHOG_HOST, POSTHOG_PROJECT_TOKEN, MARQUE_SITE_ID, and for test MARQUE_TEST_RUN_ID
//     http:    MARQUE_COLLECTOR_URL, MARQUE_COLLECTOR_TOKEN
//
// Logs and responses hold only fixed codes, counts, and the environment, schema and table names.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createHttpSink } from "../../analytics/http.mjs";
import { createPostgresForwarder, createPostgresQueue } from "../../analytics/postgres.mjs";
import { createPostHogSink } from "../../analytics/posthog.mjs";

/** The only schema each environment may use. */
const SCHEMAS = new Map([["production", "marque_analytics"], ["test", "marque_analytics_test"]]);
/** Users of the admin URLs that Supabase and its Vercel integration hand out. */
const ADMIN_USER = /^(?:postgres|supabase_admin)(?:\.|$)/;

/** How long a run holds an event. It must exceed SINK_MAX_TOTAL_MS, or createPostgresForwarder() throws. */
const LEASE_MS = 60_000;
const SINK_MAX_TOTAL_MS = 5_000;
/** One attempt for each run: the table keeps the retry schedule. */
const SINK_LIMITS = Object.freeze({ maxRetries: 0, timeoutMs: 3_000, maxTotalMs: SINK_MAX_TOTAL_MS });

const logLine = entry => {
  const line = JSON.stringify({ marque: "analytics_forwarder", ...entry });
  if (entry.healthy) console.log(line);
  else console.error(line);
};

/** An error that carries only a fixed code. */
const setupError = code => Object.assign(new Error(`marque: ${code}`), { setupCode: code });
const listOf = value => (value ?? "").split(/[\s,]+/).filter(Boolean);
const sha256 = text => createHash("sha256").update(text).digest();
const reply = (status, body, headers) => Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

/** The environment and its schema. Throws unless they belong together. */
export function readTarget(env) {
  const environment = env.MARQUE_ANALYTICS_ENV;
  const schema = SCHEMAS.get(environment);
  if (schema === undefined) throw setupError("invalid_environment");
  if (env.VERCEL_ENV === "preview" && environment === "production") throw setupError("production_in_preview");
  if (env.MARQUE_ANALYTICS_SCHEMA && env.MARQUE_ANALYTICS_SCHEMA !== schema) throw setupError("schema_mismatch");
  return { environment, schema };
}

/**
 * A small `pg` pool that works behind a transaction pooler and always verifies the server.
 * @param {object} options
 * @param {string} options.connectionString
 * @param {string} [options.ca] PEM
 * @param {boolean} [options.allowAdmin] for maintenance.mjs only, never for a function
 * @param {() => Promise<{ default: object }>} [options.loadPg]
 */
export async function createVerifiedPool({ connectionString, ca, allowAdmin = false, loadPg = () => import("pg") }) {
  let url;
  let user;
  try {
    url = new URL(connectionString);
    user = decodeURIComponent(url.username);
  } catch {
    throw setupError("invalid_postgres_url"); // the parser's error quotes the URL
  }
  if (!/^postgres(?:ql)?:$/.test(url.protocol)) throw setupError("invalid_postgres_url");
  if (!allowAdmin && ADMIN_USER.test(user)) throw setupError("admin_postgres_url");
  // `pg` lets the URL's query win over `ssl` below: sslmode=verify-full would drop the CA, and
  // sslmode=no-verify would turn the check off.
  url.search = "";
  const { default: pg } = await loadPg();
  const pool = new pg.Pool({
    connectionString: url.href,
    ssl: { rejectUnauthorized: true, ...(ca ? { ca: ca.replaceAll("\\n", "\n") } : {}) },
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 2_000,
    allowExitOnIdle: true,
  });
  // Without a listener, a connection that breaks while idle ends the process.
  pool.on("error", () => console.error(JSON.stringify({ marque: "analytics_postgres", error: "idle_connection_lost" })));
  return pool;
}

/** The destination. The outbox knows neither: any function that resolves to such a diagnostic works. */
export function createSinkFromEnv(env, environment) {
  if (env.MARQUE_ANALYTICS_SINK === "http") {
    return createHttpSink({ url: env.MARQUE_COLLECTOR_URL, token: env.MARQUE_COLLECTOR_TOKEN, ...SINK_LIMITS });
  }
  if (env.MARQUE_ANALYTICS_SINK && env.MARQUE_ANALYTICS_SINK !== "posthog") throw setupError("invalid_sink");
  return createPostHogSink({
    host: env.POSTHOG_HOST,
    token: env.POSTHOG_PROJECT_TOKEN,
    siteId: env.MARQUE_SITE_ID,
    environment,
    ...(environment === "test" && env.MARQUE_TEST_RUN_ID ? { testRunId: env.MARQUE_TEST_RUN_ID } : {}),
    ...SINK_LIMITS,
  });
}

/** The digest of the only Authorization header to accept. */
function readCronDigest(env) {
  const secret = env.CRON_SECRET ?? "";
  if (secret.length < 16) throw setupError("invalid_cron_secret");
  const ingressTokens = [env.MARQUE_INGRESS_TOKEN, env.MARQUE_INGRESS_PREVIOUS_TOKEN, env.MARQUE_ANALYTICS_TOKEN].flatMap(listOf);
  if (ingressTokens.includes(secret)) throw setupError("shared_cron_secret");
  return sha256(`Bearer ${secret}`);
}

/**
 * The forwarder for a Web Request. Throws on a bad setting, with a message that never quotes it.
 *
 * It answers 200 after a healthy run. It answers 503 when the database failed, deliveries were
 * abandoned, or the destination refused the setup, for example its token: those events wait.
 * @param {object} options
 * @param {object} options.client a `pg` pool, passed as it is: a bound `pool.query` does not work
 * @param {Function} [options.sink] default createSinkFromEnv()
 * @param {Record<string, string | undefined>} [options.env]
 * @param {(entry: object) => unknown} [options.onLog]
 * @returns {(request: Request) => Promise<Response>}
 */
export function createServerlessForwarder({ client, sink, env = process.env, onLog = logLine }) {
  const { environment, schema } = readTarget(env);
  const expected = readCronDigest(env);
  const deliver = sink ?? createSinkFromEnv(env, environment);

  /** A forwarder for one run, under a consumer name of its own. Counts each failure's reason in `reasons`. */
  const createRun = reasons => createPostgresForwarder({
    queue: createPostgresQueue({
      client, schema, environment, leaseMs: LEASE_MS,
      consumer: `vercel-cron-${randomUUID()}`, // required here: createPostgresForwarder() throws without one
    }),
    sink: deliver,
    environment,
    sinkMaxTotalMs: SINK_MAX_TOTAL_MS,
    maxBatches: 5,
    batchSize: 25,
    concurrency: 4,
    maxDurationMs: 20_000,
    includeInspect: true,
    onError: ({ reason }) => { reasons[reason] = (reasons[reason] ?? 0) + 1; }, // always a fixed code
  });
  createRun({}); // a bad client or sink throws now, not on the first call

  return async function forward(request) {
    if (request.method !== "GET" && request.method !== "POST") {
      return reply(405, { healthy: false, error: "method_not_allowed" }, { Allow: "GET, POST" });
    }
    if (!timingSafeEqual(sha256(request.headers.get("authorization") ?? ""), expected)) {
      onLog({ healthy: false, error: "unauthorized" });
      return reply(401, { healthy: false, error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
    }
    const reasons = {};
    const run = await createRun(reasons).runOnce();
    const summary = { healthy: run.ok && run.deferred === 0, ...run, reasons };
    onLog(summary);
    return reply(summary.healthy ? 200 : 503, summary);
  };
}

let ready; // one pool for each warm instance

async function start(env) {
  readTarget(env); // before anything else, so that its code reaches the log
  const client = await createVerifiedPool({ connectionString: env.MARQUE_ANALYTICS_PG_WORKER_URL, ca: env.MARQUE_PG_CA_CERT });
  return createServerlessForwarder({ client, env });
}

/** The Vercel Function. Cron sends a GET with `Authorization: Bearer <CRON_SECRET>`. */
export async function GET(request) {
  try {
    ready ??= start(process.env);
    return await (await ready)(request);
  } catch (error) {
    ready = undefined;
    logLine({ healthy: false, error: "misconfigured", reason: error?.setupCode ?? "invalid_setting" });
    return reply(503, { healthy: false, error: "service_unavailable" });
  }
}

export const POST = GET;
