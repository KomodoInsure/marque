#!/usr/bin/env node
// Marque analytics demo: the real Cloudflare Worker adapter with its own
// `analytics` option, in front of the offline Kestrel site, summarized by
// `marque report`.
//
//   node integration/analytics-demo.mjs           # sample events and the report
//   node integration/analytics-demo.mjs --jsonl   # only the raw event lines
//
// No install, no network, no listening port, no files written.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createWorker } from "../adapters/cloudflare/index.mjs";
import { aggregateStream, formatReportHuman } from "../cli/report.mjs";
import { BROWSER_UA } from "./demo.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "./site/origin.mjs";

const CHATGPT = "ChatGPT-User/1.0";
const CLAUDE = "Claude-User/1.0";
const PERPLEXITY = "Perplexity-User/1.0";
const TIMESTAMP = "2026-12-01T09:00:00Z"; // Fixed, so every run prints the same events.

const html = (body, { status = 200, cacheControl = "public, max-age=300" } = {}) => () =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": cacheControl } });

const privatePage = html("<!doctype html><title>Pricing</title><p>Your negotiated plan.</p>", { cacheControl: "private" });
const clientShell = html('<!doctype html><html><head><title>Pricing</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
const minimalPage = html("<!doctype html><html><head><title>Migration</title></head><body><main><h1>Migration guide</h1><p>Export your workspace, then import it into Kestrel.</p></main></body></html>");
const unavailable = html("<!doctype html><title>Unavailable</title>", { status: 503 });
const unreachable = () => {
  throw new TypeError("connection refused");
};

// `upstream` is the offline Kestrel origin unless a step replaces it.
const PRODUCTION = [
  ...ENROLLED_PATHS.flatMap(path => [CLAUDE, CHATGPT, PERPLEXITY].map(ua => ({ ua, path }))),
  { ua: CLAUDE, path: "/pricing", upstream: privatePage },
  { ua: CHATGPT, path: "/pricing", upstream: clientShell },
  { ua: PERPLEXITY, path: "/guides/migration", upstream: minimalPage },
  { ua: CHATGPT, path: "/pricing", upstream: unavailable },
  { ua: CLAUDE, path: "/pricing", upstream: unreachable },
];
// What a staging deployment sets, so its traffic is labelled "test".
const TEST_ENV = { MARQUE_ANALYTICS_ENV: "test" };
const TEST_PROBES = [{ ua: CLAUDE, path: "/pricing" }];
const CONTROLS = [
  { ua: BROWSER_UA, path: "/pricing" },
  { ua: "GPTBot/1.2", path: "/pricing" },
  { ua: CLAUDE, path: "/pricing", method: "HEAD" },
  { ua: CLAUDE, path: "/account" },
];

/** One Worker that records its own events. Requests must run one at a time. */
function createSite(analytics) {
  let upstream = fetchOrigin;
  const worker = createWorker({ paths: ENROLLED_PATHS, upstream: async request => upstream(request), analytics });
  return async function send(step, env = {}) {
    upstream = step.upstream ?? fetchOrigin;
    const request = new Request(ORIGIN_URL + step.path, { method: step.method ?? "GET", headers: { "user-agent": step.ua } });
    try {
      await worker.fetch(request, env, {});
    } catch (error) {
      // The Worker records the failed fetch, then rethrows it for the platform to handle.
      if (step.upstream !== unreachable) throw error;
    }
  };
}

/**
 * Run the whole workload.
 * @returns {Promise<{ lines: string[], requests: number, controls: number, controlEvents: number }>}
 */
export async function runAnalyticsDemo() {
  const lines = [];
  const send = createSite({ jsonLog: line => lines.push(line), now: () => TIMESTAMP });
  for (const step of PRODUCTION) await send(step);
  for (const step of TEST_PROBES) await send(step, TEST_ENV);
  const counted = lines.length;
  for (const step of CONTROLS) await send(step);
  return {
    lines,
    requests: PRODUCTION.length + TEST_PROBES.length + CONTROLS.length,
    controls: CONTROLS.length,
    controlEvents: lines.length - counted,
  };
}

async function main(argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--jsonl")) {
    console.error("usage: node integration/analytics-demo.mjs [--jsonl]");
    process.exitCode = 5;
    return;
  }
  const { lines, requests, controls, controlEvents } = await runAnalyticsDemo();
  const jsonl = lines.map(line => `${line}\n`);
  if (argv[0] === "--jsonl") {
    process.stdout.write(jsonl.join(""));
    return;
  }
  const report = formatReportHuman(await aggregateStream(jsonl));
  process.stdout.write(`Marque analytics demo: real Worker adapter with native analytics on the offline Kestrel site
${requests} synthetic requests -> ${lines.length} events (browser, GPTBot, HEAD and unenrolled controls: ${controls} requests, ${controlEvents} events)
Sample events:
${jsonl[0]}${jsonl.at(-1)}
${report}
Pipe the raw events: node integration/analytics-demo.mjs --jsonl | node cli/check.mjs report --json
`);
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) await main(process.argv.slice(2));
