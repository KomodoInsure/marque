// A serverless ingress: the protected function that Marque's `--analytics-http` posts to. It stores
// each event in Postgres and acknowledges it only once it is committed. forwarder.mjs sends the
// stored events on.
//
// Copy it to a Vercel project as api/marque-events.mjs, install `pg`, and import from
// "@komodoinsure/marque/analytics/ingress" and "@komodoinsure/marque/analytics/postgres" instead of the relative paths. On a host
// with (req, res) handlers, use createServerlessNodeIngress().
//
// Environment, all of it separate for Production and Preview:
//   MARQUE_ANALYTICS_PG_INGRESS_URL  URL of the ingress role, never the admin's POSTGRES_URL
//   MARQUE_PG_CA_CERT                PEM certificate of the server's CA, unless a public CA signed it
//   MARQUE_INGRESS_TOKEN             bearer tokens to accept, separated by commas or line breaks
//   MARQUE_INGRESS_PREVIOUS_TOKEN    optional: the old token during a rotation
//   MARQUE_ANALYTICS_ENV             "production" or "test"
//   MARQUE_ANALYTICS_SCHEMA          optional: "marque_analytics" or "marque_analytics_test", to match
//   MARQUE_ANALYTICS_PAGES           enrolled page IDs, separated by commas, as the events carry them
//   MARQUE_ANALYTICS_ADAPTERS        default "vercel"
//
// Logs and responses hold only fixed codes and numbers, plus the Idempotency-Key that an ACK echoes.
import { createAnalyticsIngressHandler, createNodeIngressHandler } from "../../analytics/ingress.mjs";
import { createPostgresQueue } from "../../analytics/postgres.mjs";

/** The only schema each environment may use. */
const SCHEMAS = new Map([["production", "marque_analytics"], ["test", "marque_analytics_test"]]);
/** Users of the admin URLs that Supabase and its Vercel integration hand out. */
const ADMIN_USER = /^(?:postgres|supabase_admin)(?:\.|$)/;

const logLine = entry => {
  const line = JSON.stringify({ marque: "analytics_ingress", ...entry });
  if (entry.outcome === "failed") console.error(line);
  else console.log(line);
};

/** An error that carries only a fixed code. */
const setupError = code => Object.assign(new Error(`marque: ${code}`), { setupCode: code });
const listOf = value => (value ?? "").split(/[\s,]+/).filter(Boolean);

function readTarget(env) {
  const environment = env.MARQUE_ANALYTICS_ENV;
  const schema = SCHEMAS.get(environment);
  if (schema === undefined) throw setupError("invalid_environment");
  if (env.VERCEL_ENV === "preview" && environment === "production") throw setupError("production_in_preview");
  if (env.MARQUE_ANALYTICS_SCHEMA && env.MARQUE_ANALYTICS_SCHEMA !== schema) throw setupError("schema_mismatch");
  return { environment, schema };
}

/**
 * A small `pg` pool that works behind a transaction pooler and always verifies the server.
 * @param {{ connectionString: string, ca?: string, loadPg?: () => Promise<{ default: object }> }} options
 */
export async function createVerifiedPool({ connectionString, ca, loadPg = () => import("pg") }) {
  let url;
  let user;
  try {
    url = new URL(connectionString);
    user = decodeURIComponent(url.username);
  } catch {
    throw setupError("invalid_postgres_url"); // the parser's error quotes the URL
  }
  if (!/^postgres(?:ql)?:$/.test(url.protocol)) throw setupError("invalid_postgres_url");
  if (ADMIN_USER.test(user)) throw setupError("admin_postgres_url");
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

function ingressOptions({ client, env = process.env, onLog = logLine }) {
  const { environment, schema } = readTarget(env);
  return {
    // No consumer: this queue can store events but not take them.
    store: createPostgresQueue({ client, schema, environment }),
    token: [...new Set([...listOf(env.MARQUE_INGRESS_TOKEN), ...listOf(env.MARQUE_INGRESS_PREVIOUS_TOKEN)])],
    allowedEnvironments: [environment],
    allowedAdapters: listOf(env.MARQUE_ANALYTICS_ADAPTERS || "vercel"),
    allowedPages: listOf(env.MARQUE_ANALYTICS_PAGES),
    onLog,
  };
}

/**
 * The ingress for a Web Request. Throws on a bad setting, with a message that never quotes it.
 * @param {{ client: object, env?: Record<string, string | undefined>, onLog?: (entry: object) => unknown }} options
 *   `client` is a `pg` pool, passed as it is: a bound `pool.query` does not work
 * @returns {(request: Request) => Promise<Response>}
 */
export const createServerlessIngress = options => createAnalyticsIngressHandler(ingressOptions(options));

/** The same for Node's (req, res). Mount it before any body parser. */
export const createServerlessNodeIngress = options => createNodeIngressHandler(ingressOptions(options));

let ready; // one pool for each warm instance

async function start(env) {
  readTarget(env); // before anything else, so that its code reaches the log
  const client = await createVerifiedPool({ connectionString: env.MARQUE_ANALYTICS_PG_INGRESS_URL, ca: env.MARQUE_PG_CA_CERT });
  return createServerlessIngress({ client, env });
}

/** The Vercel Function. A 503 makes the sender try again with the same key. */
export async function POST(request) {
  let handle;
  try {
    ready ??= start(process.env);
    handle = await ready;
  } catch (error) {
    ready = undefined;
    logLine({ outcome: "failed", error: "misconfigured", reason: error?.setupCode ?? "invalid_setting" });
    return Response.json({ ok: false, error: "service_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  return handle(request);
}
