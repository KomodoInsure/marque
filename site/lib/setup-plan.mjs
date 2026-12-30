// The setup configurator, without a page: four choices in, files and commands out.
//
// Every name and flag here comes from integration/ADAPTER_ROUTES.md and the adapter
// guides. site.test.mjs builds every combination and checks the imports, the JSON and
// the command-line flags against the code in this repository. Nothing here is a claim
// that a deployment was tried.

export const REPO = "https://github.com/KomodoInsure/marque";
export const guideUrl = path => `${REPO}/blob/main/${path}`;

export const HOSTS = Object.freeze([
  { id: "cloudflare", name: "Cloudflare Workers", icon: "cloudflare", how: "A Worker on the exact routes you list", guide: "adapters/cloudflare/README.md" },
  { id: "nextjs", name: "Next.js on Vercel", icon: "nextjs", how: "Rewrites send assistants to a route handler", guide: "adapters/vercel/README.md" },
  { id: "vercel", name: "Vercel static overlay", icon: "vercel", how: "Compact pages added to an existing build", guide: "adapters/vercel/README.md" },
  { id: "aws", name: "AWS CloudFront + Lambda", icon: "aws", how: "CloudFront sends assistants to a regional Lambda", guide: "adapters/aws/README.md" },
  { id: "nginx", name: "nginx", icon: "nginx", how: "Pages built ahead, picked by a map", guide: "adapters/static/README.md" },
  { id: "caddy", name: "Caddy", icon: "caddy", how: "Pages built ahead, picked by a matcher", guide: "adapters/static/README.md" },
  { id: "node", name: "Node.js static server", icon: "nodejs", how: "Pages built ahead, served by a small handler", guide: "adapters/static/README.md" },
  { id: "custom", name: "Custom Web handler", icon: null, how: "Your code calls optimize()", guide: "core/README.md" },
].map(Object.freeze));

export const FORMATS = Object.freeze([
  { id: "markdown", name: "Markdown + compact HTML", how: "Recommended: named assistants get Markdown when they ask, or compact HTML as fallback" },
  { id: "accept", name: "Markdown for any client that asks", how: "Unnamed clients that prefer Markdown get it too; named assistants fall back to compact HTML" },
  { id: "html", name: "Compact HTML only", how: "The three named readers get smaller HTML without Markdown" },
].map(Object.freeze));

export const SINKS = Object.freeze([
  { id: "off", name: "Off", how: "Nothing is recorded" },
  { id: "jsonl", name: "JSON lines", how: "One line per visit, in the host's own log" },
  { id: "http", name: "HTTP collector", how: "Each event is posted to a service you run" },
  { id: "redis", name: "Redis or Valkey queue", how: "Events wait in a stream until delivered" },
  { id: "postgres", name: "Postgres outbox", how: "One table is the event log and the queue" },
  { id: "aws", name: "AWS SQS or SNS", how: "A queue with a dead-letter queue behind it" },
  { id: "posthog", name: "PostHog direct", how: "Sent straight to a project, a few tries" },
].map(Object.freeze));

const LOG_ONLY = "nginx and Caddy write a log and send nothing. Read the log with marque report, or choose Node.js.";
const NO_MARKDOWN = "nginx and Caddy serve compact HTML only. Choosing a format by Accept needs the Node.js handler.";
const NO_SQS = {
  cloudflare: "The guides cover SQS and SNS from AWS or from your own Node code. From a Worker, use an HTTP collector.",
  nextjs: "The Next.js guide covers HTTP collectors and PostHog, not SQS or SNS. The route runs on Node.js, so marque/analytics/aws can load there, but Marque has no tested setup for it.",
  vercel: "The overlay adds an edge function, and it has flags for an HTTP collector and PostHog only.",
};
const AWS_QUEUE = "On AWS a Lambda can freeze once it answers, so the stack puts SQS in front of your collector instead. Choose AWS SQS or SNS.";

/** Why a choice is not available on a host, or null. */
export function unavailable(host, kind, id) {
  const isServerSnippet = host === "nginx" || host === "caddy";
  if (kind === "format") return isServerSnippet && id !== "html" ? NO_MARKDOWN : null;
  if (kind !== "sink" || id === "off" || id === "jsonl") return null;
  if (isServerSnippet) return LOG_ONLY;
  if (host === "aws") return id === "aws" ? null : AWS_QUEUE;
  return id === "aws" ? NO_SQS[host] ?? null : null;
}

export const DEFAULTS = Object.freeze({ host: "cloudflare", format: "markdown", actions: false, sink: "off", path: "/pricing", origin: "https://example.com" });

/** Default format for a host: Markdown where supported, compact HTML on nginx and Caddy. */
export const defaultFormat = host => (unavailable(host, "format", DEFAULTS.format) ? "html" : DEFAULTS.format);

/** Read setup choices from a URL query string (such as location.search). */
export function choicesFromQuery(search) {
  const query = new URLSearchParams(search);
  return {
    ...Object.fromEntries(["host", "format", "sink", "path", "origin"].filter(key => query.has(key)).map(key => [key, query.get(key)])),
    actions: query.get("actions") === "on",
  };
}

/** Serialize setup choices back into minimal URL query parameters. */
export function queryFromChoices(choices) {
  const next = new URLSearchParams();
  for (const key of ["host", "sink", "path", "origin"]) if (choices[key] !== DEFAULTS[key]) next.set(key, choices[key]);
  if (choices.format !== defaultFormat(choices.host)) next.set("format", choices.format);
  if (choices.actions) next.set("actions", "on");
  return next;
}

// nginx, Caddy and the Node.js handler: adapters/static builds their pages, and refuses a path that ends in a slash.
const PREBUILT = new Set(["nginx", "caddy", "node"]);

// One slash at the end is fine: many sites serve /pricing/ and redirect /pricing.
const PATH = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/;
export const isPath = value => typeof value === "string" && value.length <= 120 && PATH.test(value) && !/\/\.\.?(?:\/|$)/.test(value) && !value.startsWith("/api/");
export function isOrigin(value) {
  if (typeof value !== "string" || value.length > 120) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !/\.invalid$/.test(url.hostname) && /^[a-z0-9.-]+$/.test(url.hostname) && url.hostname.includes(".");
  } catch {
    return false;
  }
}

/**
 * Known values only, with anything a host cannot do moved to what it can. `adjusted` says,
 * in a sentence each, what was asked for and not used. It never repeats the input, which may
 * come from a link someone else wrote.
 */
export function normalize(input = {}) {
  const adjusted = [];
  const nameOf = (list, id) => list.find(item => item.id === id).name;
  const pick = (list, key, what) => {
    const fallback = DEFAULTS[key];
    if (input[key] === undefined || list.some(item => item.id === input[key])) return input[key] ?? fallback;
    adjusted.push(`That ${what} isn't on the list. This plan uses the default, ${nameOf(list, fallback)}.`);
    return fallback;
  };
  const check = (key, isValid, problem) => {
    if (input[key] === undefined || isValid(input[key])) return input[key] ?? DEFAULTS[key];
    adjusted.push(`${problem} This plan uses the sample, ${DEFAULTS[key]}.`);
    return DEFAULTS[key];
  };
  const host = pick(HOSTS, "host", "host");
  const fallbackFormat = defaultFormat(host);
  let format;
  if (input.format === undefined) {
    format = fallbackFormat;
  } else if (FORMATS.some(item => item.id === input.format)) {
    format = input.format;
  } else {
    adjusted.push(`That format isn't on the list. This plan uses the default, ${nameOf(FORMATS, fallbackFormat)}.`);
    format = fallbackFormat;
  }
  let sink = pick(SINKS, "sink", "analytics choice");
  let path = check("path", isPath, "That page isn't one exact path, such as /pricing.");
  const origin = check("origin", isOrigin, "That site isn't an https origin without a path.");
  const formatProblem = unavailable(host, "format", format);
  if (formatProblem) { format = "html"; adjusted.push(`${formatProblem} This plan uses ${nameOf(FORMATS, format)}.`); }
  const sinkProblem = unavailable(host, "sink", sink);
  if (sinkProblem) { sink = host === "aws" ? "aws" : "jsonl"; adjusted.push(`${sinkProblem} This plan uses ${nameOf(SINKS, sink)}.`); }
  if (PREBUILT.has(host) && path !== "/" && path.endsWith("/")) {
    path = path.slice(0, -1);
    adjusted.push(`The static build refuses a path that ends in a slash. This plan enrolls ${path}, so a request for ${path}/ never gets a compact copy.`);
  }
  return { host, format, sink, adjusted, actions: input.actions === true, path, origin };
}

const exampleAction = path => ({
  path,
  title: "Check availability",
  endpoint: "/api/availability",
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
    { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
  ],
});

const quote = JSON.stringify;
const lines = (...parts) => parts.flat(Infinity).filter(part => typeof part === "string").join("\n");
const file = (name, lang, code, note) => ({ name, lang, code: `${code.trimEnd()}\n`, ...(note ? { note } : {}) });

/** The module that makes `sink`, for hosts that take one. `from` gives an import path for "http", "posthog" and so on. */
function sinkModule(sink, { from, siteId, secret, exported = true }) {
  const onError = "  onError: ({ reason, status }) => console.warn(\"marque analytics\", reason, status),";
  const head = exported ? "export const sink = " : "const sink = ";
  if (sink === "posthog") {
    return {
      imports: [`import { createPostHogSink, POSTHOG_HOSTS } from ${quote(from("posthog"))};`],
      body: lines(`${head}createPostHogSink({`, "  host: POSTHOG_HOSTS.us, // or POSTHOG_HOSTS.eu", `  token: () => ${secret("POSTHOG_PROJECT_TOKEN")},`, `  siteId: ${quote(siteId)},`, "  environment: \"production\",", onError, "});"),
    };
  }
  return {
    imports: [`import { createHttpSink } from ${quote(from("http"))};`],
    body: lines(`${head}createHttpSink({`, `  url: () => ${secret("MARQUE_ANALYTICS_URL")},`, `  token: () => ${secret("MARQUE_ANALYTICS_TOKEN")},`, onError, "});"),
  };
}

/** Where a file on `host` finds an analytics module: a checkout in ./marque, or the installed package. */
const analyticsFrom = host => (host === "node" ? name => `./marque/analytics/${name}.mjs` : name => `@komodoinsure/marque/analytics/${name}`);

/** A Node sink that writes to a queue itself, for hosts that can hold a connection open. */
function queueModule(sink, from) {
  if (sink === "redis") {
    return lines(
      'import { createClient } from "redis"; // node-redis 5 or later, your own dependency',
      `import { createQueueSink } from ${quote(from("queue"))};`, `import { createRedisQueue } from ${quote(from("redis"))};`, "",
      "const client = createClient({ url: process.env.MARQUE_QUEUE_REDIS_URL, disableOfflineQueue: true });",
      'client.on("error", () => console.warn("marque queue: Redis connection failed")); // without this, Node exits', "await client.connect();", "",
      "export const sink = createQueueSink({", "  queue: createRedisQueue({ client }),", '  onError: ({ reason }) => console.warn("marque queue", reason),', "});",
    );
  }
  if (sink === "postgres") {
    return lines(
      'import pg from "pg"; // your own dependency',
      `import { createPostgresQueue } from ${quote(from("postgres"))};`, `import { createQueueSink } from ${quote(from("queue"))};`, "",
      "const client = new pg.Pool({ connectionString: process.env.MARQUE_POSTGRES_INGRESS_URL });",
      'client.on("error", () => console.warn("marque queue: Postgres connection failed")); // without this, Node exits', "",
      "export const sink = createQueueSink({", '  queue: createPostgresQueue({ client, environment: "production" }),', '  onError: ({ reason }) => console.warn("marque queue", reason),', "});",
    );
  }
  return lines(
    '// Needs @aws-sdk/client-sqs, your own dependency.',
    `import { createSqsQueue } from ${quote(from("aws"))}; // or createSnsQueue({ topicArn }), with @aws-sdk/client-sns`, `import { createQueueSink } from ${quote(from("queue"))};`, "",
    "export const sink = createQueueSink({", "  queue: createSqsQueue({ queueUrl: () => process.env.MARQUE_QUEUE_URL }),", '  onError: ({ reason }) => console.warn("marque queue", reason),', "});",
  );
}

const COLLECTOR_SINK = "url: () => process.env.MARQUE_COLLECTOR_URL, token: () => process.env.MARQUE_COLLECTOR_TOKEN";

/** sink.mjs on a host that runs Node itself. */
function nodeSink(sink, { from, siteId }) {
  if (["redis", "postgres", "aws"].includes(sink)) return queueModule(sink, from);
  const { imports, body } = sinkModule(sink, { from, siteId, secret: name => `process.env.${name}` });
  return lines(imports, "", body);
}

/** What takes events out of the queue that `queueModule` fills, as a file beside the site. Redis has its own worker. */
function deliveryFile(sink, from) {
  if (sink === "postgres") {
    return file("forward.mjs", "js", lines(
      "// One short run, for cron. Runs may overlap.",
      'import pg from "pg"; // your own dependency',
      `import { createHttpSink } from ${quote(from("http"))};`, `import { createPostgresForwarder, createPostgresQueue } from ${quote(from("postgres"))};`, "",
      "const client = new pg.Pool({ connectionString: process.env.MARQUE_POSTGRES_WORKER_URL });",
      'client.on("error", () => console.warn("marque forwarder: Postgres connection failed")); // without this, Node exits', "",
      "const forwarder = createPostgresForwarder({",
      '  queue: createPostgresQueue({ client, consumer: "cron", environment: "production" }),',
      "  // One try per run: the table keeps the retry schedule.",
      `  sink: createHttpSink({ ${COLLECTOR_SINK}, maxRetries: 0, maxTotalMs: 5_000 }),`,
      '  environment: "production",', "});",
      "const { ok } = await forwarder.runOnce();", "await client.end();", "if (!ok) process.exitCode = 1;",
    ), "Takes stored events to your collector.");
  }
  if (sink === "aws") {
    return file("consumer.mjs", "js", lines(
      `import { createSqsBatchHandler } from ${quote(from("aws"))};`, `import { createHttpSink } from ${quote(from("http"))};`, "",
      `const sink = createHttpSink({ ${COLLECTOR_SINK} });`, "", "export const handler = createSqsBatchHandler({ sink });",
    ), "A Lambda function that takes events from the queue to your collector.");
  }
  return null;
}

// A step with at: "checkout" runs from the root of a Marque checkout, wherever the site is.
const REDIS_INGRESS = {
  title: "Run the ingress", at: "checkout",
  note: "From the root of a Marque checkout, on a server that can reach Redis. It speaks plain HTTP on 127.0.0.1:8788, and the site only sends to https:, so put a TLS proxy in front of it. On the site, set MARQUE_ANALYTICS_URL to the proxy's address with /v1/events at the end, and MARQUE_ANALYTICS_TOKEN to the token made here.",
  code: lines(
    "(umask 077; openssl rand -hex 32 > ~/marque-ingress.token)",
    "export MARQUE_NODE_REDIS_MODULE=/path/to/node_modules/redis   # node-redis 5 or later",
    "export MARQUE_QUEUE_REDIS_URL=redis://127.0.0.1:6379",
    "node examples/analytics-queue/ingress.mjs --token-file ~/marque-ingress.token",
  ),
};
const redisWorker = viaHttp => ({
  title: "Run the worker", at: "checkout",
  note: `From the root of a Marque checkout. It delivers stored events to your collector, with the collector's own token.${viaHttp ? " Never use the ingress token for both, or anyone who has the site's token can write to the collector." : ""}`,
  code: lines(
    "export MARQUE_NODE_REDIS_MODULE=/path/to/node_modules/redis   # node-redis 5 or later",
    "export MARQUE_QUEUE_REDIS_URL=redis://127.0.0.1:6379",
    "node examples/analytics-queue/worker.mjs --token-file ~/marque-collector.token \\",
    "  --collector-url https://collector.example.com/v1/events",
  ),
});
const printSql = name => `node --input-type=module -e 'import { ${name} } from "@komodoinsure/marque/analytics/postgres"; console.log(${name}())'`;
const PSQL = 'psql "$OWNER_DATABASE_URL" -v ON_ERROR_STOP=1';
const POSTGRES_SETUP = [
  { title: "Create the table", at: "checkout", note: "From the root of a Marque checkout. Review the SQL, then run it as the database owner.", code: lines(`${printSql("createPostgresSchemaSql")} > ~/marque-schema.sql`, `${PSQL} -f ~/marque-schema.sql`) },
  { title: "Create the roles", at: "checkout", note: "From the root of a Marque checkout. The site gets a role that can only add events, and the forwarder one that can only deliver them. In the copy, replace each placeholder with its own openssl rand -hex 32, and delete the test part unless you made that schema. A placeholder left in stops the script. Never commit the copy, and delete it afterwards.", code: lines(
    "(umask 077; cp examples/analytics-postgres/roles.sql ~/marque-roles.sql)", "# Edit ~/marque-roles.sql, then:", `${PSQL} -f ~/marque-roles.sql`) },
  { title: "Grant each role its part", at: "checkout", note: "From the root of a Marque checkout, once both roles exist. roles.sql already ends with the same grants, so run it only if you made the roles another way. Running it twice does no harm.", code: `${printSql("createPostgresGrantsSql")} | ${PSQL}` },
];

/** What the queues need beside the site and the files deliveryFile() made. */
function queueSteps(sink, { host, viaHttp }) {
  if (sink === "redis") return [...(viaHttp ? [REDIS_INGRESS] : []), redisWorker(viaHttp)];
  if (sink === "postgres") {
    return [...POSTGRES_SETUP, ...(viaHttp ? [] : [{
      title: "Run the forwarder from cron",
      note: "A crontab line. The file holds MARQUE_POSTGRES_WORKER_URL, MARQUE_COLLECTOR_URL and MARQUE_COLLECTOR_TOKEN, and only cron's user should be able to read it. Give the worker's URL and the site's MARQUE_POSTGRES_INGRESS_URL their own role, and sslmode=verify-full.",
      code: "*/5 * * * * cd /srv/site && node --env-file=.env.forwarder forward.mjs",
    }])];
  }
  if (sink === "aws" && host !== "aws") {
    return [
      { title: "Deploy the consumer", note: "First give the queue a visibility timeout of 180 seconds and a redrive policy to a dead-letter queue, such as maxReceiveCount 5. The role needs AWSLambdaSQSQueueExecutionRole. Set MARQUE_COLLECTOR_URL and MARQUE_COLLECTOR_TOKEN on the function. Without ReportBatchItemFailures, SQS deletes the events that failed.", code: lines(
        `zip -qr consumer.zip consumer.mjs ${host === "node" ? "marque/analytics marque/core" : "node_modules/@komodoinsure/marque"}`,
        "aws lambda create-function --function-name marque-consumer --runtime nodejs22.x --timeout 30 \\", '  --handler consumer.handler --zip-file fileb://consumer.zip --role "$ROLE_ARN"',
        'aws lambda create-event-source-mapping --function-name marque-consumer --event-source-arn "$QUEUE_ARN" \\', "  --batch-size 10 --function-response-types ReportBatchItemFailures",
      ) },
      { title: "Only for SNS: subscribe the queue to the topic", note: "The site then publishes to the topic, and the same consumer reads the queue. The queue's policy must let the topic send to it.", code: 'aws sns subscribe --topic-arn "$TOPIC_ARN" --protocol sqs --notification-endpoint "$QUEUE_ARN" \\\n  --attributes RawMessageDelivery=true' },
    ];
  }
  return [];
}
function sinkCaveats(sink, viaHttp) {
  const list = [];
  if (sink === "http") list.push("HTTP delivery is best effort. After a few tries the event is lost. Add a queue if events must survive an outage.");
  if (sink === "posthog") list.push("Direct delivery has no queue. If PostHog stays unreachable past the retries, within about 10 seconds by default, the event is lost.");
  if (viaHttp && sink === "postgres") list.push("The site can't write to Postgres itself. Adapt examples/analytics-postgres/ingress-handler.mjs and set MARQUE_ANALYTICS_URL to it, and run the forwarder.mjs beside it on a schedule. The ingress stores the event before it answers.");
  if (sink === "redis") list.push("Give the queue its own Redis with maxmemory-policy noeviction and appendonly yes. A cache may evict, and a queue must not.");
  if (sink === "postgres") list.push("The table stores reader visits only by default. It takes agent observations after a migration, and never configured action events.");
  if (["redis", "postgres", "aws"].includes(sink)) list.push("An event is durable once the queue confirms it, not before. Delivery is at least once.");
  return list;
}

const BUILDERS = {
  cloudflare({ path, origin, format, actions, sink, hostname }) {
    const usesSink = !["off", "jsonl"].includes(sink);
    const vars = [`MARQUE_PATHS = ${quote(path)}`];
    if (format !== "html" || actions) vars.push(`MARQUE_SITE_ORIGIN = ${quote(origin)}`);
    if (format !== "html") vars.push('MARQUE_MARKDOWN = "true"');
    if (format === "accept") vars.push('MARQUE_MARKDOWN_BY_ACCEPT = "true"');
    if (actions) vars.push(`MARQUE_ACTIONS = '${quote([exampleAction(path)]).replaceAll("'", "\\u0027")}'`);
    if (sink === "jsonl") vars.push('MARQUE_ANALYTICS_JSON = "true"');
    if (sink !== "off") vars.push('MARQUE_ANALYTICS_ENV = "production"');
    const files = [file("adapters/cloudflare/wrangler.toml", "toml", lines(
      'name = "marque"', 'main = "index.mjs"', 'compatibility_date = "2026-12-01"', "workers_dev = false", "",
      `routes = [{ pattern = ${quote(hostname + path)}, zone_name = ${quote(hostname.replace(/^www\./, ""))} }]`, "",
      "[vars]", vars,
      sink === "jsonl" ? ["", "[observability.logs]", "enabled = true", "invocation_logs = false"] : [],
    ), "zone_name is your Cloudflare zone, which may be shorter than the hostname.")];
    if (usesSink) {
      const { imports, body } = sinkModule(sink, { from: name => `../../analytics/${name}.mjs`, siteId: hostname, secret: name => `env.${name}`, exported: false });
      files.push(file("adapters/cloudflare/index.mjs, in place of the last line", "js", lines('import { env } from "cloudflare:workers";', imports, "", body, "", "export default createWorker({ analytics: { onEvent: sink } });")));
    }
    const secrets = sink === "posthog" ? ["POSTHOG_PROJECT_TOKEN"] : ["MARQUE_ANALYTICS_URL", "MARQUE_ANALYTICS_TOKEN"];
    return {
      files,
      run: [
        { title: "Deploy the Worker", code: lines("cd adapters/cloudflare", usesSink ? secrets.map(name => `npx wrangler secret put ${name}`) : [], "npx wrangler deploy") },
        { title: "Or try it locally first", code: lines("cd adapters/cloudflare", "npx wrangler dev --local --ip 127.0.0.1 --port 8787 \\", "  --local-upstream 127.0.0.1:3000 --upstream-protocol http") },
      ],
      caveats: [
        "The hostname must be proxied by Cloudflare. Use one exact route per page, never a wildcard.",
        ...(actions ? ["An invalid MARQUE_ACTIONS list turns every action off without an error. Cloudflare allows 5 KB per variable, so pass a longer list in code."] : []),
        ...(format !== "html" ? ["Without a valid MARQUE_SITE_ORIGIN, readers keep getting compact HTML and nothing reports it."] : []),
        ...(usesSink ? ["The Worker guide shows the onEvent option. Reading secrets through cloudflare:workers is Cloudflare's API, so try this file with wrangler dev first."] : []),
      ],
      rollback: actions
        ? 'Remove the route and deploy. To remove only the action, set MARQUE_ACTIONS = "[]". An empty MARQUE_PATHS does not turn Marque off, but "off" does.'
        : 'Remove the route and deploy. An empty MARQUE_PATHS does not turn Marque off, but "off" does.',
      viaHttp: usesSink,
    };
  },

  nextjs({ path, origin, format, actions, sink, hostname }) {
    const usesSink = !["off", "jsonl"].includes(sink);
    const lib = "../../../../lib/marque";
    const { imports, body } = usesSink ? sinkModule(sink, { from: name => `${lib}/analytics/${name}.mjs`, siteId: hostname, secret: name => `process.env.${name}`, exported: false }) : { imports: [], body: null };
    return {
      files: [
        file("lib/marque-config.mjs", "js", lines(
          `export const MARQUE_PATHS = [${quote(path)}];`,
          format !== "html" || actions ? `export const SITE_ORIGIN = ${quote(origin)};` : [],
          actions ? `export const ACTIONS = ${JSON.stringify([exampleAction(path)], null, 2)};` : [],
        )),
        file("next.config.mjs", "js", lines(
          'import { marqueRewrites } from "./lib/marque/adapters/vercel/rewrites.mjs";', 'import { MARQUE_PATHS } from "./lib/marque-config.mjs";', "",
          "export default {", path !== "/" && path.endsWith("/") ? "  trailingSlash: true," : [], "  async rewrites() {", `    return { beforeFiles: marqueRewrites(MARQUE_PATHS${format === "accept" ? ", { markdownByAccept: true }" : ""}) };`, "  },", "};",
        ), "Merge beforeFiles into any rewrites you already have."),
        file("app/api/marque/[...path]/route.js", "js", lines(
          usesSink ? 'import { after } from "next/server";' : [],
          `import { createHandler } from "${lib}/adapters/vercel/handler.mjs";`, imports,
          `import { ${[...(actions ? ["ACTIONS"] : []), "MARQUE_PATHS", ...(format !== "html" || actions ? ["SITE_ORIGIN"] : [])].join(", ")} } from "../../../../lib/marque-config.mjs";`, "",
          usesSink ? [body, ""] : [],
          'export const dynamic = "force-dynamic";', 'export const runtime = "nodejs";', "",
          "export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({", "  paths: MARQUE_PATHS,",
          format !== "html" || actions ? "  siteOrigin: SITE_ORIGIN," : [],
          format !== "html" ? "  markdown: true," : [], format === "accept" ? "  markdownByAccept: true," : [],
          actions ? "  actions: ACTIONS," : [],
          sink === "jsonl" ? "  analytics: { jsonLog: true, environment: process.env.VERCEL_ENV }," : [],
          usesSink ? ['  analytics: { onEvent: sink, environment: "production" },', "  waitUntil: promise => after(() => promise),"] : [],
          "});",
        )),
      ],
      run: [{ title: "Copy Marque into the project", code: lines("mkdir -p lib/marque/adapters", "cp -R ../marque/core ../marque/analytics ../marque/cache lib/marque/", "cp -R ../marque/adapters/vercel lib/marque/adapters/") }],
      caveats: [
        "A prerendered page.js sends positive s-maxage and is optimized via self-fetch. Give createHandler a loadPage to serve bundled static HTML without a self-fetch.",
        "Dynamic pages send private and are never rewritten. Don't add a headers() rule that sets public to get around it.",
        ...(path !== "/" && path.endsWith("/") ? [`Without trailingSlash: true, Next.js redirects ${path} before the rewrite, and Marque never sees it.`] : []),
        ...(actions ? ["A wrong actions list throws when the handler starts. There is no environment variable for it."] : []),
        ...(usesSink ? ['This sample labels every event "production". Give previews their own label and their own secrets.'] : []),
      ],
      rollback: "Remove marqueRewrites() from beforeFiles and deploy. Assistants get the original page at once.",
      viaHttp: usesSink,
    };
  },

  vercel({ path, origin, format, actions, sink, hostname }) {
    const flags = [];
    if (format !== "html") flags.push("--markdown");
    if (format === "accept") flags.push("--markdown-by-accept");
    if (actions) flags.push("--actions actions.json");
    if (format !== "html" || actions) flags.push(`--site-origin ${origin}`);
    if (sink === "jsonl") flags.push("--analytics-json");
    if (["http", "redis", "postgres"].includes(sink)) flags.push("--analytics-http");
    if (sink === "posthog") flags.push("--analytics-posthog", `--posthog-site-id ${hostname}`, "--posthog-host us", "--posthog-token-env POSTHOG_PROJECT_TOKEN");
    if (sink !== "off") flags.push("--analytics-env production");
    return {
      files: actions ? [file("actions.json", "json", JSON.stringify([exampleAction(path)], null, 2))] : [],
      run: [{ title: "Build, add Marque, deploy", code: lines(
        "vercel build --prod",
        `node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths ${path}${flags.length ? " \\" : ""}`,
        flags.map((flag, i) => `  ${flag}${i < flags.length - 1 ? " \\" : ""}`),
        "vercel deploy --prebuilt --prod",
      ) }],
      caveats: [
        "Install `@komodoinsure/marque` from npm (or pack a tarball from a release; see core/README.md).",
        "Repeat all three commands on every deploy. A deploy that ends with vercel build goes out without Marque.",
        "Pages served by a function or a prerender, such as most Next.js routes, can't be added this way. Use a trailing slash in --paths if your site does.",
        ...(["http", "redis", "postgres"].includes(sink) ? ["Set MARQUE_ANALYTICS_URL and MARQUE_ANALYTICS_TOKEN on the Vercel project. The build never reads them."] : []),
        ...(sink === "posthog" ? ["Set POSTHOG_PROJECT_TOKEN on the Vercel project. A production build sends only from Vercel's production environment."] : []),
      ],
      rollback: "Run overlay.mjs --output-dir .vercel/output --off and deploy, or deploy without the overlay step.",
      viaHttp: true,
    };
  },

  aws({ path, origin, format, actions, sink }) {
    const build = [`npm run build -- --public-paths '${quote([path])}'`, format === "accept" ? "--markdown-by-accept" : null, actions ? "--actions ./site-actions.json" : null].filter(Boolean).join(" ");
    const parameters = ["'SiteOriginDomain=origin.example.com'", "'ExistingDistributionId=E1234567890ABC'"];
    if (format !== "html") parameters.push("'Markdown=true'");
    if (actions) parameters.push("'SiteActions=true'");
    if (format !== "html" || actions) parameters.push(`'PublicSiteOrigin=${origin}'`);
    if (sink === "jsonl") parameters.push("'AnalyticsJson=true'");
    if (sink === "aws") parameters.push("'AnalyticsDurable=true'", "'AnalyticsCollectorUrl=https://collector.example.com/v1/events'", '"AnalyticsCollectorTokenSecretArn=$SECRET_ARN"');
    return {
      files: actions ? [file("adapters/aws/site-actions.json", "json", JSON.stringify([exampleAction(path)], null, 2))] : [],
      run: [
        ...(sink === "aws" ? [{ title: "Store the collector's token", code: lines("(umask 077; openssl rand -hex 32 | tr -d '\\n' > collector-token)", "SECRET_ARN=$(aws secretsmanager create-secret --name marque/collector-token \\", "  --secret-string file://collector-token --query ARN --output text)") }] : []),
        { title: "Build and deploy the stack", code: lines(
          "cd adapters/aws", build, "sam deploy --template-file dist/template.yaml --stack-name marque \\", "  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 \\",
          "  --parameter-overrides \\", parameters.map((parameter, i) => `    ${parameter}${i < parameters.length - 1 ? " \\" : ""}`),
        ) },
      ],
      caveats: [
        "Deploying the stack isn't the last step. Add the origin marque-reader-lambda and one behavior per page to your own distribution, as option A in the guide describes.",
        "On enrolled paths your origin sees its own domain as Host. A site that needs the viewer's Host can't use this setup.",
        ...(actions ? ["SiteActions=true works only with a template built with --actions. Deploy both from the same build."] : []),
        ...(sink === "aws" ? ["Add 'AnalyticsDurableTransport=sns' only if something else needs the events too. Set your own alarm on the dead-letter queue, because the stack doesn't create one.", "The response waits for the queue for up to a second. An event the queue doesn't confirm is lost."] : []),
      ],
      rollback: `Detach the viewer-request function from the Marque behaviors.${actions ? " SiteActions=false removes only the action." : ""}${sink === "aws" ? " Drain the queues before you delete the stack." : ""}`,
      viaHttp: false,
    };
  },

  nginx: context => serverSnippet("nginx", context),
  caddy: context => serverSnippet("caddy", context),

  node({ path, origin, format, actions, sink, hostname }) {
    const usesSink = !["off", "jsonl"].includes(sink);
    const sinkFile = usesSink && nodeSink(sink, { from: analyticsFrom("node"), siteId: hostname });
    return {
      files: [
        ...(actions ? [file("actions.json", "json", JSON.stringify([exampleAction(path)], null, 2))] : []),
        ...(sinkFile ? [file("sink.mjs", "js", sinkFile)] : []),
        file("handle.mjs", "js", lines(
          'import { createDirHandler } from "./marque/adapters/static/index.mjs";', usesSink ? 'import { sink } from "./sink.mjs";' : [], "",
          "// (request: Request) => Promise<Response>", "export const handle = createDirHandler({", '  distDir: "dist",', `  paths: [${quote(path)}],`,
          format !== "html" ? "  markdown: true," : [], format === "accept" ? "  markdownByAccept: true," : [],
          sink === "jsonl" ? "  analytics: { jsonLog: true }," : [], usesSink ? "  analytics: { onEvent: sink }," : [], "});",
        ), "Call it from your server. It takes a Web Request and returns a Web Response."),
        deliveryFile(sink, analyticsFrom("node")),
      ],
      run: [{ title: "After every site build", code: staticBuild({ path, origin, format, actions }) }],
      caveats: [
        "Pages are read at build time, so headers and cookies can't be checked. Enroll static public pages only.",
        "The build fails on a page it can't make smaller.",
        ...(actions ? ["Route /api/availability to your own code before this handler. The handler only serves files."] : []),
        ...(["redis", "postgres", "aws"].includes(sink) ? ["Marque brings no database client and no AWS SDK. Install the one that sink.mjs names."] : []),
      ],
      rollback: "Serve dist without the handler, and delete dist/_marque.",
      viaHttp: false,
    };
  },

  custom({ path, origin, format, actions, sink, hostname }) {
    const usesSink = !["off", "jsonl"].includes(sink);
    const sinkFile = usesSink && nodeSink(sink, { from: analyticsFrom("custom"), siteId: hostname });
    const counts = sink !== "off";
    return {
      files: [
        ...(actions ? [file("actions.mjs", "js", `export const ACTIONS = ${JSON.stringify([exampleAction(path)], null, 2)};`)] : []),
        ...(sinkFile ? [file("sink.mjs", "js", sinkFile)] : []),
        file("handler.mjs", "js", lines(
          `import { optimize${actions ? ", prepareActions" : ""} } from "@komodoinsure/marque";`,
          counts ? 'import { createAnalyticsCollector } from "@komodoinsure/marque/analytics";' : [], actions ? 'import { ACTIONS } from "./actions.mjs";' : [], usesSink ? 'import { sink } from "./sink.mjs";' : [], "",
          `const paths = [${quote(path)}];`, `const siteOrigin = ${quote(origin)};`, actions ? "const actions = prepareActions(ACTIONS, { paths });" : [],
          counts ? `const collector = createAnalyticsCollector({ paths, ${sink === "jsonl" ? "jsonLog: true" : "onEvent: sink"} });` : [], "",
          "export function createHandler(upstream) {", `  return async function handle(request${counts ? ", { waitUntil } = {}" : ""}) {`,
          counts ? ["    const tracker = collector.startRequest(request, { waitUntil }); // null when not counted", "    try {"] : [],
          ...[
            "const response = await optimize(request, await upstream(request), paths, {", "  url: new URL(new URL(request.url).pathname, siteOrigin),",
            ...(format !== "html" ? ["  markdown: true,"] : []), ...(format === "accept" ? ["  markdownByAccept: true,"] : []), ...(actions ? ["  actions,"] : []),
            ...(counts ? ["  onDecision: decision => tracker?.observeDecision(decision),"] : []), "});",
            ...(counts ? ["tracker?.recordResponse(response);"] : []), "return response;",
          ].map(line => `${counts ? "      " : "    "}${line}`),
          counts ? ["    } catch (error) {", "      tracker?.recordError(error);", "      throw error;", "    }"] : [],
          "  };", "}",
        )),
        deliveryFile(sink, analyticsFrom("custom")),
      ],
      run: [],
      caveats: [
        "optimize() rewrites only a 200 HTML response with Cache-Control: public and no Set-Cookie. Anything else goes out as it came.",
        "Never let a shared cache store what optimize() returns for a reader. It already sends private, no-store.",
        ...(actions ? ["Route /api/availability yourself. Marque describes the endpoint and never calls it."] : []),
        ...(counts ? ["Pass your platform's waitUntil. Without it, many hosts stop the work once the response is sent."] : []),
      ],
      rollback: "Return the upstream response without calling optimize().",
      viaHttp: false,
    };
  },
};

function staticBuild({ path, origin, format, actions }) {
  const flags = [];
  if (format !== "html") flags.push("--markdown");
  if (actions) flags.push("--actions actions.json");
  if (format !== "html" || actions) flags.push(`--site-origin ${origin}`);
  return `node marque/adapters/static/build.mjs --dist dist --paths ${path}${flags.length ? ` \\\n  ${flags.join(" ")}` : ""}`;
}

function serverSnippet(server, { path, origin, format, actions, sink }) {
  const isNginx = server === "nginx";
  const suffix = path === "/" ? "" : path;
  const files = actions ? [file("actions.json", "json", JSON.stringify([exampleAction(path)], null, 2))] : [];
  if (isNginx) {
    files.push(file("nginx.conf, one line per page in the $marque_variant map", "nginx", `"~^1:${path.replaceAll(".", "\\.")}\\z" /_marque${suffix}/index.html;`, "Copy the rest of adapters/static/nginx.conf as it is."));
    if (sink === "jsonl") files.push(file("nginx-analytics.conf, the same page in the $marque_page map", "nginx", `"~^GET:${path.replaceAll(".", "\\.")}\\z" ${path};`, "Add this file on top of nginx.conf, and set the log path in it."));
  } else {
    files.push(file(`${sink === "jsonl" ? "Caddyfile.analytics" : "Caddyfile"}, the page in the @marque matcher`, "caddyfile", `expression \`{http.request.orig_uri.path} == ${quote(path)} && {http.request.orig_uri.query} == ""\``, `Copy the rest of adapters/static/${sink === "jsonl" ? "Caddyfile.analytics, and list the page in its {marque_page} map too" : "Caddyfile as it is"}.`));
  }
  return {
    files,
    run: [
      { title: "After every site build", code: staticBuild({ path, origin, format, actions }) },
      { title: "Check the config, then reload", code: isNginx ? "nginx -t && nginx -s reload" : "caddy validate --config /etc/caddy/Caddyfile\ncaddy reload --config /etc/caddy/Caddyfile" },
      ...(sink === "jsonl" ? [{ title: "Read the log", code: `node marque/adapters/static/access-log.mjs /var/log/${server}/marque.jsonl | node marque/cli/check.mjs report` }] : []),
    ],
    caveats: [
      `${isNginx ? "nginx" : "Caddy"} serves compact HTML to the three named readers only. Markdown, unnamed clients and agent observation need the Node.js handler.`,
      "Pages are read at build time, so headers and cookies can't be checked. Enroll static public pages only.",
      ...(sink === "jsonl" ? [isNginx ? "An access_log in http {} stops working for a server that gets its own. Repeat yours next to Marque's." : "The global exclude and log_skip can silence logs you already have. Read the guide's Caddy section before you reload."] : []),
      ...(actions ? ["Your server must route /api/availability itself. Marque describes the endpoint and never calls it."] : []),
    ],
    rollback: `Remove the snippet and reload ${isNginx ? "nginx" : "Caddy"}, then delete dist/_marque.`,
    viaHttp: false,
  };
}

// Where a plan's commands run, and what marque's CLI is called there.
const CHECKOUT = { folder: "Run the commands from the root of a Marque checkout.", cli: "node cli/check.mjs" };
const PACKAGE = { folder: "Run the commands from your project's folder, with the @komodoinsure/marque package installed, unless a step says otherwise.", cli: "npx marque" };
const BESIDE = { folder: "Run the commands from the folder that holds dist, with a Marque checkout in ./marque, unless a step says otherwise.", cli: "node marque/cli/check.mjs" };
const PLACES = {
  cloudflare: CHECKOUT, aws: CHECKOUT, vercel: PACKAGE, custom: PACKAGE, nginx: BESIDE, caddy: BESIDE, node: BESIDE,
  nextjs: { folder: "Run the commands from your app's folder, with a Marque checkout beside it in ../marque, unless a step says otherwise.", cli: "node ../marque/cli/check.mjs" },
};

function verifyCommands({ host, path, origin, format, actions }) {
  const url = `${origin}${path}`;
  const { cli } = PLACES[host];
  const flags = [];
  if (format !== "html") flags.push("--markdown");
  if (format === "accept") flags.push("--markdown-by-accept");
  if (actions) flags.push(`--actions ${host === "aws" ? "adapters/aws/site-actions.json" : "actions.json"}`, "--expect-action GET:/api/availability");
  return [
    { title: "Before you deploy: is this page safe to enroll?", code: `${cli} check ${url}${flags.length ? ` \\\n  ${flags.join(" ")}` : ""}` },
    { title: "After you deploy: what does each client get?", code: `${cli} measure ${url} --rounds 3` },
  ];
}

// These hosts make the assistant's copy during a build, which stops on a page that can't carry its action.
const isBuiltAhead = host => host === "vercel" || PREBUILT.has(host);

/** Limits that hold on every host, in the words that fit this one. */
function sharedCaveats({ host, format, actions }) {
  const list = [];
  if (format !== "html") {
    const exception = !actions ? "" : isBuiltAhead(host)
      ? " If only the Markdown can't carry the action, the page gets no Markdown, and the build says why."
      : " There is one exception: when compact HTML can't carry the action, a reader that prefers Markdown gets Markdown with it. That may be larger than the compact page, but never as large as the original.";
    list.push(`Markdown is served only when the client prefers it and it is smaller than the compact page. Otherwise the reader gets compact HTML.${exception}`);
  }
  if (format === "accept") list.push("A client Marque has no name for gets Markdown or the original page, never compact HTML. That includes a crawler that isn't on Marque's list.");
  if (actions) {
    list.push(`The endpoint must be your own, public and read-only. Marque can't check any of that. ${isBuiltAhead(host)
      ? "The build fails if a page's compact HTML can't carry its action, which can happen on a very small page."
      : "A very small page may have no room for the action. Its compact HTML then goes out without it, and nothing reports that."}`);
  }
  return list;
}

/** Build the plan for one set of choices. */
export function buildPlan(input) {
  const choices = normalize(input);
  const host = HOSTS.find(item => item.id === choices.host);
  const built = BUILDERS[choices.host]({ ...choices, hostname: new URL(choices.origin).hostname });
  // These hosts take the list in their own configuration, so the check needs a copy of it.
  const copy = choices.actions && ["cloudflare", "nextjs", "custom"].includes(choices.host)
    ? [file("actions.json", "json", JSON.stringify([exampleAction(choices.path)], null, 2), "The same list as a file, for marque check only.")]
    : [];
  return {
    choices,
    host,
    folder: PLACES[choices.host].folder,
    files: [...built.files.filter(Boolean), ...copy],
    run: [...built.run, ...queueSteps(choices.sink, { host: choices.host, viaHttp: built.viaHttp })],
    caveats: [...built.caveats, ...sharedCaveats(choices), ...sinkCaveats(choices.sink, built.viaHttp)],
    verify: verifyCommands(choices),
    rollback: built.rollback,
    guide: { path: host.guide, url: guideUrl(host.guide) },
  };
}

/** The plan as one plain-text document, for the copy button. */
export function planAsText(plan) {
  const { choices, host } = plan;
  const name = (list, id) => list.find(item => item.id === id).name;
  return [
    `Marque on ${host.name}`,
    `Page ${choices.path} on ${choices.origin}. ${name(FORMATS, choices.format)}. Configured actions ${choices.actions ? "on" : "off"}. Analytics: ${name(SINKS, choices.sink)}.`,
    ...plan.files.map(item => `## ${item.name}\n${item.note ? `${item.note}\n` : ""}\n\`\`\`${item.lang}\n${item.code}\`\`\``),
    plan.folder,
    ...[...plan.run, ...plan.verify].map(step => `## ${step.title}\n${step.note ? `\n${step.note}\n` : ""}\n\`\`\`sh\n${step.code}\n\`\`\``),
    `## Limits\n\n${plan.caveats.map(caveat => `- ${caveat}`).join("\n")}`,
    `## Roll back\n\n${plan.rollback}`,
    `Guide: ${plan.guide.url}`,
  ].join("\n\n") + "\n";
}
