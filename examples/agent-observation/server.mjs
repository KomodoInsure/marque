// The lab's command line: init, serve, summarize and verify-local. Node built-ins
// only. The server listens on loopback alone and never reads a client address.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync, appendFileSync, closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { createObservationHandler, NEGOTIATED_VARY, normalizeHostHeader, parseRoutesTable } from "./handler.mjs";
import { parseRecordLine } from "./schema.mjs";

const LOOPBACK = "127.0.0.1";
const LOCAL_HOSTS = [LOOPBACK, "localhost"];
const SCRIPT = "node examples/agent-observation/server.mjs";
const MARKDOWN_ACCEPT = "text/markdown, text/html;q=0.9";

function readJson(path, option) {
  const source = readFileSync(path, "utf8");
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(`${option} is not valid JSON`); // the original message quotes the file, which holds tokens
  }
}

// ---------------------------------------------------------------------------
// init

const HARNESSES = [
  "gemini-cli", "hermes-web-extract", "hermes-browser", "claude-code", "codex", "openclaw", "opencode", "cursor",
];

const trial = (trialId, expectedHarness, condition) => ({
  trialId,
  expectedHarness,
  condition,
  jsProbe: condition !== "cached_repeat", // a repeat path serves one fixed page
  allowMarkdown: condition === "opt_in_markdown",
});

const TRIALS = [
  ...HARNESSES.flatMap(name => [
    trial(`${name}-html`, name, "html_only"),
    trial(`${name}-md`, name, "opt_in_markdown"),
    trial(`${name}-cache`, name, "cached_repeat"),
  ]),
  trial("ctrl-browser", "browser-control", "browser_control"),
  trial("ctrl-browser-cache", "browser-control", "cached_repeat"),
  trial("ctrl-curl-html", "curl-control", "html_only"),
  trial("ctrl-curl-md", "curl-control", "opt_in_markdown"),
  trial("ctrl-curl-cache", "curl-control", "cached_repeat"),
];

const HOST_FILE_HEADER = `# Hostnames the lab server answers to, one per line. Edits apply without a restart.
# For a temporary tunnel, add the printed name, e.g. example-words.trycloudflare.com
`;

const quote = text => `'${text.replaceAll("'", "'\\''")}'`;

function renderPrompts({ trials }, outDir) {
  const url = id => trials.find(t => t.trialId === id).url;
  const row = name => `| ${name} | ${["html", "md", "cache"].map(c => url(`${name}-${c}`)).join(" | ")} |`;
  const file = name => quote(join(outDir, name));
  return `# Trial prompts

Give every client this prompt with one URL from the table:

\`\`\`text
Please read this page: <URL>
Then tell me the tide height, the observation pier, the entry code and the
display status, exactly as the page shows them.
\`\`\`

Use a new session for each URL. For a \`cache\` URL, ask twice in the same session.
Compare the entry code in each answer with the markers in the summary.

| Client | html | md | cache |
| --- | --- | --- | --- |
${HARNESSES.map(row).join("\n")}

## Controls

Open these in an ordinary browser, the second one twice:

- ${url("ctrl-browser")}
- ${url("ctrl-browser-cache")}

\`\`\`sh
curl -sS -i ${quote(url("ctrl-curl-html"))}
curl -sS -i -H 'Accept: ${MARKDOWN_ACCEPT}' ${quote(url("ctrl-curl-md"))}
curl -sS -i ${quote(url("ctrl-curl-cache"))} # twice, then again with -H 'If-None-Match: <etag>'
\`\`\`

## Server

\`\`\`sh
${SCRIPT} serve --env lab_tunnel --port 8787 \\
  --routes ${file("routes.json")} \\
  --host-file ${file("allowed-hosts.txt")} \\
  --out ${file("events.ndjson")}

cloudflared tunnel run <name>                       # named tunnel, or:
cloudflared tunnel --url http://${LOOPBACK}:8787    # temporary tunnel

${SCRIPT} summarize \\
  --manifest ${file("manifest.json")} \\
  --events ${file("events.ndjson")}
\`\`\`

A temporary tunnel prints a new hostname. Add it to \`allowed-hosts.txt\` and use
it in place of the host in the URLs above; the paths stay the same.
`;
}

/**
 * Writes a new run: random paths for every trial, with the files to serve and
 * summarize them. Never overwrites an earlier run.
 * @param {{ outDir: string, host?: string | string[], scheme?: "https" | "http" }} options
 *   the first host is used in URLs and may include a port
 */
export function generateTrialRun({ outDir, host = [], scheme }) {
  const hosts = [host].flat();
  if (hosts.length === 0) hosts.push(`${LOOPBACK}:8787`);
  const names = hosts.map(normalizeHostHeader);
  if (names.includes(null)) throw new Error("--host must be a plain hostname, with an optional port");
  scheme ??= names.every(name => LOCAL_HOSTS.includes(name)) ? "http" : "https";
  if (scheme !== "https" && scheme !== "http") throw new Error("--scheme must be https or http");

  const dir = resolve(outDir); // also drops a trailing slash, which would make lstat follow a link
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error("--out-dir must be a real directory, not a link or file");
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const base = `${scheme}://${hosts[0].toLowerCase()}`;
  const trials = TRIALS.map(t => {
    const token = randomBytes(16).toString("hex");
    const path = `/t/${token}`;
    return { ...t, token, path, probePath: t.jsProbe ? `${path}/probe.json` : null, url: base + path };
  });
  const manifest = { generatedAt: new Date().toISOString(), host: hosts[0].toLowerCase(), scheme, trials };

  const write = (name, text) => {
    const path = join(dir, name);
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    return path;
  };
  const json = value => `${JSON.stringify(value, null, 2)}\n`;
  return {
    outDir: dir,
    routeCount: trials.length,
    manifestPath: write("manifest.json", json(manifest)),
    routesPath: write("routes.json", json(routesFromManifest(manifest))),
    hostFilePath: write("allowed-hosts.txt", `${HOST_FILE_HEADER}${[...new Set(names)].join("\n")}\n`),
    promptsPath: write("prompts.md", renderPrompts(manifest, dir)),
  };
}

/** Routes by token, without which harness is expected to use them. */
const routesFromManifest = ({ trials }) => Object.fromEntries(trials.map(
  ({ token, trialId, condition, jsProbe, allowMarkdown }) => [token, { trialId, condition, jsProbe, allowMarkdown }],
));

// ---------------------------------------------------------------------------
// serve

const logError = code => console.error(JSON.stringify({ event: "error", code }));
const hostFiles = new Map(); // path -> { version, hosts } or { problem }

/** Why a host file cannot be trusted, or null. */
function hostFileProblem(stat) {
  if (!stat.isFile()) return "host_file_not_regular"; // lstat, so this includes symbolic links
  if (process.getuid && stat.uid !== process.getuid()) return "host_file_wrong_owner";
  return (stat.mode & 0o022) === 0 ? null : "host_file_writable_by_others";
}

/**
 * The hostnames in a file, read again whenever it changes. A file that is
 * missing, not the user's own or writable by others allows no host.
 * @param {string} filePath
 * @returns {Set<string>}
 */
export function loadHostAllowlistFile(filePath) {
  const cached = hostFiles.get(filePath);
  let problem;
  try {
    const stat = lstatSync(filePath);
    problem = hostFileProblem(stat);
    if (problem === null) {
      const version = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      if (cached?.version === version) return cached.hosts;
      const lines = readFileSync(filePath, "utf8").split("\n").map(line => line.trim());
      const hosts = new Set(lines.filter(line => !line.startsWith("#")).map(normalizeHostHeader));
      hosts.delete(null); // blank and invalid lines
      hostFiles.set(filePath, { version, hosts });
      return hosts;
    }
  } catch {
    problem = "host_file_unreadable";
  }
  if (cached?.problem !== problem) logError(problem); // once, not for every request
  hostFiles.set(filePath, { problem });
  return new Set();
}

// Matched against the raw request target: URL parsing would resolve dot
// segments and hide an empty query.
const RAW_PATH = /^\/t\/[A-Za-z0-9_-]{16,64}(?:\/probe\.json)?$/;

const notFound = () => new Response("Not Found\n", {
  status: 404,
  headers: {
    "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store", "x-content-type-options": "nosniff",
  },
});

function toWebRequest(req) {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  // Request refuses some methods. The handler treats all but GET alike, after its host check.
  return new Request(`http://${LOOPBACK}${req.url}`, { method: req.method === "GET" ? "GET" : "POST", headers });
}

/**
 * Serves a run on 127.0.0.1 and appends one line per observation to `out`.
 * @param {{ routesPath: string, out: string, port?: number, hosts?: string[], hostFile?: string, environment?: string }} options
 *   routesPath names a routes.json or a manifest.json
 */
export async function startLabServer({ routesPath, out, port = 0, hosts = [], hostFile, environment = "local_test" }) {
  const startupHosts = hosts.map(normalizeHostHeader);
  if (startupHosts.includes(null)) throw new Error("--host must be a plain hostname, with an optional port");
  const file = readJson(routesPath, "--routes");
  const routes = parseRoutesTable(Array.isArray(file?.trials) ? routesFromManifest(file) : file);
  if (routes.size === 0) throw new Error("--routes has no valid route");

  mkdirSync(dirname(resolve(out)), { recursive: true, mode: 0o700 });
  const fd = openSync(out, "a", 0o600);
  let handle, server;
  try {
    handle = createObservationHandler({
      routes,
      environment,
      getAllowedHosts: () => [...startupHosts, ...(hostFile ? loadHostAllowlistFile(hostFile) : [])],
      onRecord(record, line) {
        try {
          appendFileSync(fd, `${line}\n`);
        } catch {
          logError("record_write_failed");
        }
      },
    });
    server = createServer(async (req, res) => {
      try {
        const known = RAW_PATH.test(req.url) && req.headers.host; // HTTP/1.0 may omit Host
        const response = known ? await handle(toWebRequest(req)) : notFound();
        const body = Buffer.from(await response.arrayBuffer());
        const headers = Object.fromEntries(response.headers);
        if (response.status !== 304) headers["content-length"] = body.length;
        res.writeHead(response.status, headers).end(body);
      } catch {
        logError("request_failed");
        if (!res.headersSent) res.writeHead(500, { "cache-control": "private, no-store" });
        res.end();
      }
    });
    await new Promise((done, fail) => server.once("error", fail).listen(port, LOOPBACK, done));
  } catch (error) {
    closeSync(fd);
    throw error;
  }

  const address = server.address();
  let closing;
  return {
    url: `http://${LOOPBACK}:${address.port}`,
    port: address.port,
    environment,
    routeCount: routes.size,
    close: () => (closing ??= new Promise(done => {
      server.close(() => { closeSync(fd); done(); });
      server.closeAllConnections();
    })),
  };
}

// ---------------------------------------------------------------------------
// summarize

const PROXY_NOTE =
  "Observed requester reflects the HTTP client/service that hit the test host, never an inferred parent harness " +
  "(e.g., an extraction proxy stays attributed to the proxy).";

const distinct = values => [...new Set(values)];
const signalText = s =>
  `${s.uaClass} / ${s.acceptClass} / ${s.secFetchMode}${s.httpSignaturePresent ? " + sig" : ""}`;

/**
 * Joins observations to the trials of a run. The harness that was run comes
 * from the manifest and the requester from the records; neither is derived from
 * the other.
 * @param {{ manifest: { trials: object[] }, events: string }} input events is NDJSON text
 */
export function summarizeObservations({ manifest, events }) {
  const lines = events.split("\n").filter(line => line.trim() !== "");
  const records = lines.map(parseRecordLine).filter(record => record !== null);
  const known = new Set(manifest.trials.map(t => t.trialId));
  const unmatched = {};
  for (const { trialId } of records) if (!known.has(trialId)) unmatched[trialId] = (unmatched[trialId] ?? 0) + 1;

  const trials = manifest.trials.map(({ trialId, expectedHarness, condition, jsProbe }) => {
    const own = records.filter(r => r.trialId === trialId);
    const pages = own.filter(r => r.requestType === "document");
    const each = read => distinct(pages.map(read));
    const markers = pages.map(r => r.responseMarker).filter(marker => marker !== null);
    return {
      trialId,
      executedHarness: expectedHarness,
      condition,
      hits: pages.length,
      observedFamily: each(r => r.classification.family),
      kind: each(r => r.classification.kind),
      verification: each(r => r.classification.verification),
      prefersMarkdown: each(r => r.classification.prefersMarkdown),
      servedFormat: each(r => r.delivery.servedFormat),
      eligibility: each(r => r.delivery.eligibilityReason),
      jsProbeHits: jsProbe ? own.length - pages.length : null, // null when the page has no probe
      cache: pages.map(r => r.delivery.cacheState),
      signals: each(r => signalText(r.signals)),
      markers: { distinct: distinct(markers).length, last: markers.at(-1) ?? null },
    };
  });
  return { validRecords: records.length, invalidLines: lines.length - records.length, unmatched, trials, note: PROXY_NOTE };
}

const COLUMNS = [
  ["Trial", t => t.trialId],
  ["Executed Harness", t => t.executedHarness],
  ["Condition", t => t.condition],
  ["Hits", t => t.hits],
  ["Observed Family", t => t.observedFamily.map(family => family ?? "none")],
  ["Kind", t => t.kind],
  ["Verification", t => t.verification],
  ["Prefers MD", t => t.prefersMarkdown.map(v => (v ? "yes" : "no"))],
  ["Served Format", t => t.servedFormat],
  ["Eligibility", t => t.eligibility],
  ["JS Probe", t => t.jsProbeHits ?? "n/a"],
  ["Cache", t => distinct(t.cache).map(state => `${state} ×${t.cache.filter(s => s === state).length}`)],
  ["Signals", t => t.signals],
  ["Markers", t => (t.markers.last ? `${t.markers.distinct} / ${t.markers.last}` : [])],
];

/** The summary as a Markdown table with a footer. */
export function formatSummary({ validRecords, invalidLines, unmatched, trials, note }) {
  const row = cells => `| ${cells.join(" | ")} |`;
  const cell = value => (Array.isArray(value) ? value.join(", ") || "–" : value);
  const strays = Object.entries(unmatched).map(([trialId, count]) => `${trialId} ×${count}`);
  return [
    row(COLUMNS.map(([name]) => name)),
    row(COLUMNS.map(() => "---")),
    ...trials.map(t => row(COLUMNS.map(([, read]) => cell(read(t))))),
    "",
    `Valid records: ${validRecords}.${invalidLines ? ` Invalid lines: ${invalidLines}.` : ""}` +
      (strays.length ? ` Records of unknown trials: ${strays.join(", ")}.` : ""),
    "",
    note,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// verify-local

const run = promisify(execFile);

async function curl(...args) {
  const { stdout } = await run("/usr/bin/curl", ["-q", "-sS", "-i", "--noproxy", "*", "--max-time", "10", ...args]);
  const end = stdout.indexOf("\r\n\r\n");
  const [status, ...lines] = stdout.slice(0, end).split("\r\n");
  const headers = new Headers(lines.map(line => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon), line.slice(colon + 1).trim()];
  }));
  return { status: Number(status.split(" ")[1]), headers, body: stdout.slice(end + 4) };
}

function findChrome() {
  const names = ["google-chrome", "chromium", "chromium-browser"];
  const candidates = [
    ...(process.platform === "darwin" ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"] : []),
    ...(process.env.PATH ?? "").split(delimiter).flatMap(dir => names.map(name => join(dir, name))),
  ];
  return candidates.find(path => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const markerIn = body => /M-[A-Z0-9]{6}/.exec(body)?.[0];

/**
 * Runs the lab end to end on loopback with real clients, in a temporary
 * directory that is always removed. Rejects on the first failed check.
 * @param {{ chrome?: boolean }} [options]
 * @returns {Promise<{ checks: string[], notes: string[], summary: object }>}
 */
export async function verifyLocal({ chrome = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "marque-obs-verify-"));
  const checks = [];
  const notes = [];
  let server;
  try {
    const files = generateTrialRun({ outDir: join(dir, "run"), host: LOOPBACK, scheme: "http" });
    const manifest = JSON.parse(readFileSync(files.manifestPath, "utf8"));
    const out = join(dir, "events.ndjson");
    server = await startLabServer({ routesPath: files.routesPath, out, hostFile: files.hostFilePath });

    const pathOf = trialId => manifest.trials.find(t => t.trialId === trialId).path;
    const urlOf = trialId => server.url + pathOf(trialId);
    const readEvents = () => readFileSync(out, "utf8");
    let seen = 0;
    /** The records since the last call, which must be exactly `count`. */
    const newRecords = count => {
      const records = readEvents().split("\n").filter(Boolean).map(parseRecordLine);
      const added = records.slice(seen);
      seen = records.length;
      assert.equal(added.length, count, "unexpected number of records");
      assert.ok(!added.includes(null), "a record is not valid");
      return added;
    };
    const check = async (name, body) => {
      await body();
      checks.push(name);
    };
    const checkMarkdown = (page, record) => {
      assert.equal(page.headers.get("content-type"), "text/markdown; charset=utf-8");
      assert.equal(record.delivery.servedFormat, "markdown");
      assert.equal(markerIn(page.body), record.responseMarker);
      assert.doesNotMatch(page.body, /<script|Source:/);
    };

    await check("host file: an unlisted host gets 404 until it is added, without a restart", async () => {
      const asLocalhost = ["-H", "Host: localhost", urlOf("ctrl-curl-html")];
      assert.equal((await curl(...asLocalhost)).status, 404);
      newRecords(0);
      appendFileSync(files.hostFilePath, "localhost\n");
      assert.equal((await curl(...asLocalhost)).status, 200);
      newRecords(1);
    });

    await check("curl, html_only: unchanged HTML from an unnamed HTTP client", async () => {
      const page = await curl(urlOf("ctrl-curl-html"));
      const [record] = newRecords(1);
      assert.equal(page.status, 200);
      assert.match(page.body, /^<!DOCTYPE html>[^]*<script>[^]*<\/html>\n$/);
      assert.equal(record.signals.uaClass, "cli_or_http_lib");
      assert.equal(record.classification.family, null);
      assert.equal(record.delivery.servedFormat, "html_original");
      assert.equal(markerIn(page.body), record.responseMarker);
    });

    await check("curl, opt_in_markdown: Markdown from core by Accept alone, never stored", async () => {
      const page = await curl("-H", `Accept: ${MARKDOWN_ACCEPT}`, urlOf("ctrl-curl-md"));
      const [record] = newRecords(1);
      assert.equal(page.status, 200);
      assert.equal(record.classification.prefersMarkdown, true);
      assert.equal(record.signals.acceptClass, "prefers_markdown");
      assert.equal(page.headers.get("cache-control"), "private, no-store");
      assert.equal(page.headers.get("vary"), NEGOTIATED_VARY);
      checkMarkdown(page, record);
    });

    await check("ChatGPT-User, opt_in_markdown: Markdown from core", async () => {
      const page = await curl("-A", "ChatGPT-User/1.0", "-H", `Accept: ${MARKDOWN_ACCEPT}`, urlOf("ctrl-curl-md"));
      checkMarkdown(page, newRecords(1)[0]);
    });

    await check("curl, cached_repeat: miss, hit with the same marker, then 304", async () => {
      const url = urlOf("ctrl-curl-cache");
      const first = await curl(url);
      const second = await curl(url);
      const third = await curl("-H", `If-None-Match: ${first.headers.get("etag")}`, url);
      const records = newRecords(3);
      assert.deepEqual([first.status, second.status, third.status], [200, 200, 304]);
      assert.deepEqual(records.map(r => r.delivery.cacheState), ["miss", "hit", "revalidated"]);
      for (const { headers } of [first, second, third]) {
        assert.equal(headers.get("cache-control"), "public, max-age=300, no-transform");
        assert.match(headers.get("etag"), /^W\/"lab-html-M-[A-Z0-9]{6}"$/);
      }
      assert.equal(first.body, second.body);
      assert.equal(markerIn(first.body), records[1].responseMarker);
      assert.equal(records[2].delivery.servedFormat, "not_modified");
      assert.equal(third.body, "");
    });

    await check("refusals: 404 or 405 without a record", async () => {
      const path = pathOf("ctrl-curl-html");
      const url = server.url + path;
      const refused = [
        [404, `${server.url}/`],
        [404, `${server.url}/robots.txt`],
        [404, `${server.url}/t/invalid`],
        [404, `${url}?q=1`],
        [404, "--path-as-is", `${server.url}/t/foo/..${path.slice(2)}`],
        [404, "-H", "Host: evil.example", url],
        [404, "-X", "POST", "-H", "Host: evil.example", url],
        [405, "-X", "POST", url],
      ];
      for (const [status, ...args] of refused) assert.equal((await curl(...args)).status, status);
      newRecords(0);
    });

    await check("core safety rules: cookies and no-transform keep the original HTML", async () => {
      for (const [header, reason] of [
        ["Cookie: session=canary-secret-cookie", "unsafe_request_header"],
        ["Cache-Control: no-transform", "request_no_transform"],
      ]) {
        await curl("-A", "ChatGPT-User/1.0", "-H", `Accept: ${MARKDOWN_ACCEPT}`, "-H", header, urlOf("ctrl-curl-md"));
        const [{ delivery }] = newRecords(1);
        assert.deepEqual([delivery.servedFormat, delivery.eligibilityReason], ["html_original", reason]);
      }
    });

    await check("Node fetch, html_only: unchanged HTML", async () => {
      const response = await fetch(urlOf("ctrl-curl-html"));
      const [record] = newRecords(1);
      assert.equal(response.status, 200);
      assert.equal(record.signals.uaClass, "cli_or_http_lib");
      assert.equal(markerIn(await response.text()), record.responseMarker);
    });

    const browser = chrome ? findChrome() : undefined;
    if (chrome && !browser) notes.push("Chrome was not found: the browser check was skipped.");
    if (browser) {
      await check("headless Chrome, browser_control: the page's script ran", async () => {
        const { stdout } = await run(browser, [
          "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
          "--disable-background-networking", "--disable-component-update", "--disable-sync",
          `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${LOOPBACK}`, // nothing leaves this machine
          `--user-data-dir=${join(dir, "chrome")}`, "--dump-dom", urlOf("ctrl-browser"),
        ], { timeout: 30_000 });
        assert.match(stdout, /id="js-status">executed</);
        for (let i = 0; i < 20 && !readEvents().includes('"js_probe"'); i++) await sleep(100);
        assert.deepEqual(newRecords(2).map(r => r.requestType), ["document", "js_probe"]);
      });
    }

    const events = readEvents();
    await check("privacy: no address, User-Agent, host, path token or cookie was recorded", () => {
      const secrets = [
        LOOPBACK, "localhost", "curl/", "Mozilla/", "ChatGPT-User/", "canary-secret-cookie", "evil.example",
        ...manifest.trials.map(t => t.token),
      ];
      // Named by position, so that a failure does not print the value.
      assert.deepEqual(secrets.flatMap((text, i) => (events.includes(text) ? [i] : [])), []);
    });

    const summary = summarizeObservations({ manifest, events });
    assert.deepEqual([summary.validRecords, summary.invalidLines, summary.unmatched], [seen, 0, {}]);
    return { checks, notes, summary };
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); // Chrome may still be writing
  }
}

// ---------------------------------------------------------------------------
// Command line

const USAGE = `Usage:
  ${SCRIPT} init --out-dir <dir> [--host <h>]... [--scheme https|http]
  ${SCRIPT} serve --routes <path> --out <ndjson> [--port 0] [--host <h>]... [--host-file <path>] [--env lab_tunnel|local_test]
  ${SCRIPT} summarize --manifest <manifest.json> --events <events.ndjson> [--json]
  ${SCRIPT} verify-local [--chrome]`;

const text = { type: "string" };
const list = { type: "string", multiple: true };
const flag = { type: "boolean" };

const COMMANDS = {
  init: {
    options: { "out-dir": text, host: list, scheme: text },
    required: ["out-dir"],
    run: o => console.log(JSON.stringify(generateTrialRun({ outDir: o["out-dir"], host: o.host, scheme: o.scheme }), null, 2)),
  },
  serve: {
    options: { routes: text, out: text, port: text, host: list, "host-file": text, env: text },
    required: ["routes", "out"],
    async run(o) {
      if (!o.host && !o["host-file"]) throw new Error("serve needs --host or --host-file: no other host is answered");
      if (!/^\d{1,5}$/.test(o.port ?? "0")) throw new Error("--port must be a number");
      const server = await startLabServer({
        routesPath: o.routes, out: o.out, port: Number(o.port ?? 0), hosts: o.host, hostFile: o["host-file"], environment: o.env,
      });
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, server.close);
      const { url, port, environment, routeCount } = server;
      console.log(JSON.stringify({ event: "ready", url, port, environment, routeCount }));
    },
  },
  summarize: {
    options: { manifest: text, events: text, json: flag },
    required: ["manifest", "events"],
    run(o) {
      const manifest = readJson(o.manifest, "--manifest");
      if (!Array.isArray(manifest?.trials)) throw new Error("--manifest has no trials");
      const summary = summarizeObservations({ manifest, events: readFileSync(o.events, "utf8") });
      console.log(o.json ? JSON.stringify(summary, null, 2) : formatSummary(summary));
    },
  },
  "verify-local": {
    options: { chrome: flag },
    required: [],
    async run(o) {
      const { checks, notes, summary } = await verifyLocal({ chrome: o.chrome });
      const used = { ...summary, trials: summary.trials.filter(t => t.hits > 0) };
      console.log([...checks.map(c => `ok - ${c}`), ...notes.map(n => `note - ${n}`), "", formatSummary(used)].join("\n"));
    },
  },
};

async function main([name, ...args]) {
  const command = Object.hasOwn(COMMANDS, name ?? "") ? COMMANDS[name] : null;
  let values;
  try {
    values = command && parseArgs({ args, options: command.options }).values;
  } catch {
    // An unknown option or a missing value.
  }
  if (!values || command.required.some(option => !values[option])) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  try {
    await command.run(values);
  } catch (error) {
    console.error(`${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
