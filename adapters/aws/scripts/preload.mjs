// Marque AWS: make the pages that a build can bundle for the reader Lambda's cache.
//
// Usage (from adapters/aws):
//   npm run preload -- --snapshots ./snapshots.json --out ./marque.preload.json \
//     --origin-base-url https://origin.example.com --public-paths '["/pricing"]'
//   npm run build -- --public-paths '["/pricing"]' --preload ./marque.preload.json
//
// Offline: the origin's pages come from the snapshot file, and nothing here uses the network. Each
// goes through the reader's own handler, core and cache with the settings given, which must be
// those of the stack. The same input always gives the same bytes: the only clock is `capturedAt`.
//
// A page is never served from this file alone. The Lambda asks the origin whether its ETag is still
// current, and uses the page only after a 304.

import { createHash } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CDN_CACHE_HEADERS,
  DEFAULT_PRELOAD_MAX_STALE_REVALIDATE_MS,
  MAX_PRELOAD_FILE_BYTES,
  MAX_TIMEOUT_MS,
  PRELOAD_REPRESENTATIONS,
  PRELOAD_SCHEMA,
  READER_CACHES,
  READER_VARIANT,
  VARIANT_HEADER,
  canonicalUrlOf,
  computeAwsCacheBinding,
  createHandler,
  hashPreloadArtifact,
  hashPreloadPayload,
  loadCacheModule,
  validateLambdaUrlConfig,
  validatePreloadArtifact,
} from "../handler.mjs";
import { DEFAULT_PUBLIC_PATHS } from "../cloudfront-viewer-request.mjs";
import { READER_FAMILIES } from "../../../core/reader.mjs";
import { parsePublicPaths, readJsonFile, validateBuildPublicPaths } from "./build.mjs";

export const SNAPSHOT_SCHEMA = "marque.aws.preload-snapshots.v1";
/** The largest --snapshots file that is read. */
export const MAX_SNAPSHOT_FILE_BYTES = 67_108_864;

const SNAPSHOT_FIELDS = new Set(["path", "accept", "acceptLanguage", "status", "headers", "body", "bodyBase64"]);
/** About the bytes on the wire. A snapshot has the page as text. */
const TRANSFER_HEADERS = new Set(["content-length", "content-encoding", "transfer-encoding"]);
/** What a 304 repeats of the page's headers, see RFC 9110 section 15.4.5. Not the ones that describe the page. */
const CONFIRMED_HEADERS = ["etag", "cache-control", "vary", "date", "expires", "age", ...CDN_CACHE_HEADERS, "x-content-type-options"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const listOf = (value) => [...new Set(Array.isArray(value) ? value : [value])].sort((a, b) => compare(a ?? "", b ?? ""));
const show = (path, representation) => `${JSON.stringify(path)} (${representation})`;

/** Epoch milliseconds of an ISO 8601 time in UTC, or of a number that already is one. */
function parseCapturedAt(value) {
  const isText = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value);
  const ms = isText ? Date.parse(value) : value;
  // Date.parse() reads February 30 as March 2, and 24:00 as the next day.
  if (!Number.isSafeInteger(ms) || ms < 0 || (isText && new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19))) {
    throw new TypeError('capturedAt must be a UTC time such as "2026-01-31T12:00:00Z"');
  }
  return ms;
}

function snapshotBody({ body, bodyBase64 }, name) {
  if (typeof body === "string" && bodyBase64 === undefined) return new TextEncoder().encode(body);
  const bytes = typeof bodyBase64 === "string" && body === undefined ? Buffer.from(bodyBase64, "base64") : null;
  if (bytes === null || bytes.toString("base64") !== bodyBase64) throw new TypeError(`${name} needs either body, a string, or bodyBase64`);
  return bytes;
}

/** Check a snapshot file. Errors name an entry by its number and never quote it. */
function readSnapshots(snapshots) {
  if (!isObject(snapshots) || snapshots.schema !== SNAPSHOT_SCHEMA || !Array.isArray(snapshots.entries)) {
    throw new TypeError(`snapshots must be a ${SNAPSHOT_SCHEMA} object with entries`);
  }
  const seen = new Set();
  return snapshots.entries.map((entry, i) => {
    const name = `snapshot ${i + 1}`;
    if (!isObject(entry) || typeof entry.path !== "string" || !isObject(entry.headers)) throw new TypeError(`${name} needs path and headers`);
    if (Object.keys(entry).some((field) => !SNAPSHOT_FIELDS.has(field))) throw new TypeError(`${name} has an unknown field`);
    const { path, status = 200 } = entry;
    if (status !== 200) throw new TypeError(`${name} is not a 200 page`);
    // Undefined says nothing about the request. Null, like "", says that it had no such header.
    const [accept, acceptLanguage] = [entry.accept, entry.acceptLanguage].map((value) => {
      if (value !== undefined && value !== null && typeof value !== "string") throw new TypeError(`${name}: accept and acceptLanguage are strings or null`);
      return value === null ? "" : value;
    });
    const key = JSON.stringify([path, accept ?? null, acceptLanguage ?? null]);
    if (seen.has(key)) throw new TypeError(`${name} repeats an earlier one`);
    seen.add(key);
    const headers = new Headers();
    for (const [header, values] of Object.entries(entry.headers)) {
      for (const value of Array.isArray(values) ? values : [values]) {
        try {
          if (typeof value !== "string") throw new TypeError("not a string");
          if (!TRANSFER_HEADERS.has(header.toLowerCase())) headers.append(header, value);
        } catch {
          throw new TypeError(`${name} has an invalid header`);
        }
      }
    }
    return { path, accept, acceptLanguage, headers, bytes: snapshotBody(entry, name) };
  });
}

/** A failure that already says what to do about it. */
class PreloadError extends Error {}

/** Stands in for the origin: answers with the snapshot that was captured with the same request headers. */
function originOf(snapshots, pathOf) {
  const entries = readSnapshots(snapshots);
  return async (url, { headers }) => {
    const path = pathOf(url);
    const sent = { accept: headers.get("accept") ?? "", acceptLanguage: headers.get("accept-language") ?? "" };
    // The one that names the most of what is sent.
    const [found] = entries
      .filter((entry) => entry.path === path && Object.entries(sent).every(([name, value]) => entry[name] === undefined || entry[name] === value))
      .sort((a, b) => (a.accept === undefined) - (b.accept === undefined) || (a.acceptLanguage === undefined) - (b.acceptLanguage === undefined));
    if (!found) throw new PreloadError(`no snapshot for Accept ${JSON.stringify(sent.accept)} and Accept-Language ${JSON.stringify(sent.acceptLanguage)}`);
    const varies = (found.headers.get("vary") ?? "").toLowerCase().split(",").map((name) => name.trim());
    for (const [name, header] of [["accept", "accept"], ["acceptLanguage", "accept-language"]]) {
      if (found[name] === undefined && varies.includes(header)) {
        throw new PreloadError(`the page varies on ${header}, so its snapshot must say in "${name}" which value it was captured with (null for none)`);
      }
    }
    return new Response(found.bytes, { headers: found.headers });
  };
}

/** The Lambda event of a GET that CloudFront signed after its function let the client through. */
function signedGet({ path, representation, accept, acceptLanguage }) {
  return {
    version: "2.0",
    rawPath: path,
    rawQueryString: "",
    headers: {
      "user-agent": representation === "markdown-by-accept" ? "Marque-Preload/1" : `${READER_FAMILIES[0]}/1.0`,
      [VARIANT_HEADER]: READER_VARIANT,
      ...(accept ? { accept } : {}),
      ...(acceptLanguage ? { "accept-language": acceptLanguage } : {}),
    },
    requestContext: { http: { method: "GET", path }, authorizer: { iam: { callerId: "cloudfront.amazonaws.com" } } },
    isBase64Encoded: false,
  };
}

/**
 * Make a marque.aws.preload.v1 artifact for buildAwsPackage({ preload }). Throws when any page asked for
 * would not be served from it.
 *
 * `originBaseUrl`, `siteOrigin`, `actions`, `markdown`, `markdownByAccept`, `fetchHtmlForActions` and
 * `maxResponseBytes` are as for createHandler(), and `cacheNamespace` and `cacheVersion` are its `cache.namespace`
 * and `cache.version`. A Lambda with other values refuses the artifact and serves pages as without one.
 *
 * @param {object} options besides those:
 * @param {string[]} [options.publicPaths] the enrolled paths. Default DEFAULT_PUBLIC_PATHS
 * @param {string[]} [options.routes] those to preload. Default all of them
 * @param {("html" | "markdown" | "markdown-by-accept")[]} [options.representations] default: all that the settings allow
 * @param {string | null | (string | null)[]} [options.acceptHtml] the Accept values of readers that get HTML. A page that
 *   varies on Accept is only used again for one of them. Default "text/html"
 * @param {string | string[]} [options.acceptMarkdown] likewise for Markdown. Default "text/markdown"
 * @param {string | null | (string | null)[]} [options.acceptLanguage] default none
 * @param {number} [options.maxStaleRevalidateMs] how long after `capturedAt` a page can be used. The Lambda's own limit
 *   applies as well. Default 7 days
 * @param {object} [options.snapshots] the origin's pages, a parsed marque.aws.preload-snapshots.v1 object
 * @param {typeof globalThis.fetch} [options.fetch] asked for the pages instead of `snapshots`. Never the global one by default
 * @param {string | number} [options.capturedAt] required with `fetch`; otherwise replaces that of `snapshots`
 * @param {string} [options.outFile] also write the artifact to this file
 * @param {boolean} [options.quiet]
 * @returns {Promise<{ artifact: object, summary: object }>}
 */
export async function generateAwsPreload({
  originBaseUrl,
  siteOrigin = null,
  publicPaths = DEFAULT_PUBLIC_PATHS,
  actions,
  markdown = false,
  markdownForReaders = false,
  markdownByAccept = false,
  fetchHtmlForActions = false,
  maxResponseBytes,
  cacheNamespace,
  cacheVersion,
  routes = publicPaths,
  representations,
  acceptHtml = "text/html",
  acceptMarkdown = "text/markdown",
  acceptLanguage = null,
  maxStaleRevalidateMs = DEFAULT_PRELOAD_MAX_STALE_REVALIDATE_MS,
  snapshots,
  fetch: fetchPage,
  capturedAt = snapshots?.capturedAt,
  outFile,
  quiet = false,
} = {}) {
  const paths = validateBuildPublicPaths(publicPaths);
  const settings = {
    originBaseUrl, siteOrigin, paths, actions, markdown, markdownForReaders, markdownByAccept, fetchHtmlForActions, requireServiceAuth: true,
    timeoutMs: MAX_TIMEOUT_MS, ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
  };
  const cfg = validateLambdaUrlConfig(settings);
  if (markdownForReaders && !markdown) throw new TypeError("markdownForReaders needs markdown");
  if (markdownByAccept && !markdown) throw new TypeError("markdownByAccept needs markdown"); // a handler ignores it then
  if ((snapshots === undefined) === (fetchPage === undefined)) throw new TypeError("give either snapshots, or fetch with capturedAt");
  if (fetchPage !== undefined && typeof fetchPage !== "function") throw new TypeError("fetch must be a function");
  const capturedAtMs = parseCapturedAt(capturedAt);

  const enabled = ["html", ...(cfg.markdown ? ["markdown"] : []), ...(cfg.markdownByAccept ? ["markdown-by-accept"] : [])];
  const kinds = listOf(representations ?? enabled);
  const wanted = listOf(routes);
  if (wanted.length === 0 || kinds.length === 0) throw new TypeError("routes and representations must not be empty");
  for (const path of wanted) if (!paths.includes(path)) throw new TypeError(`route ${JSON.stringify(path)} is not one of the public paths`);
  for (const kind of kinds) {
    if (!Object.hasOwn(PRELOAD_REPRESENTATIONS, kind)) throw new TypeError(`unknown representation ${JSON.stringify(kind)}`);
    if (!enabled.includes(kind)) throw new TypeError(`representation ${kind} needs markdown${kind === "markdown" ? "" : " and markdownByAccept"}`);
  }
  const requests = wanted.flatMap((path) => kinds.flatMap((representation) =>
    listOf(representation === "html" ? acceptHtml : acceptMarkdown).flatMap((accept) =>
      listOf(acceptLanguage).map((language) => ({ path, representation, accept, acceptLanguage: language })))));

  await loadCacheModule(); // so that createHandler() refuses a bad cache option on any Node
  const urls = new Map(paths.map((path) => [new URL(cfg.origin + cfg.pathPrefix + path).href, path]));
  const pathOf = (url) => urls.get(String(url));
  const askOrigin = fetchPage ?? originOf(snapshots, pathOf);
  let failure = null; // of the origin or its stand-in, which the handler only answers with a 502
  let isConfirmed = false; // by a 304, for the request being replayed
  const keyOf = (url, headers) => JSON.stringify([String(url), headers.get("accept"), headers.get("accept-language")]);
  const validators = new Map(); // the headers of each page, by request and by path, for the 304s of the replay

  /** A handler with this cache, and a function that sends it one request and says what became of it. */
  const start = (fetch, cache) => {
    let timing = null;
    let event = null;
    const handler = createHandler({
      ...settings, fetch, timingSampleRate: 1, onTiming: (summary) => { timing = summary; }, analytics: (recorded) => { event = recorded; },
      cache: { namespace: cacheNamespace, version: cacheVersion, maxStaleRevalidateMs, now: () => capturedAtMs, ...cache },
    });
    const send = async (request) => {
      failure = event = timing = null;
      isConfirmed = false;
      const { statusCode, body } = await handler(signedGet(request));
      const refuse = (why) => { throw new PreloadError(`${show(request.path, request.representation)}: ${why}`); };
      if (failure !== null) refuse(failure);
      if (statusCode !== 200) refuse(`the handler answered with HTTP ${statusCode}`);
      if (timing === null) refuse("the handler did not get as far as the origin");
      const { format } = PRELOAD_REPRESENTATIONS[request.representation];
      if (timing.result !== "compact") refuse(`the page was not optimized (${event?.reason ?? "no reason given"})`);
      if (timing.format !== format) refuse(`Accept ${JSON.stringify(request.accept ?? "")} gets ${timing.format}, not ${format}`);
      return { body, cache: timing.cache };
    };
    return { handler, send };
  };

  const capture = start(async (url, init) => {
    try {
      const response = await askOrigin(url, init);
      if (response.status === 200) validators.set(keyOf(url, init.headers), response.headers).set(pathOf(url), response.headers);
      return response;
    } catch (error) {
      failure = error instanceof PreloadError ? error.message : "the page could not be fetched";
      throw error;
    }
  });
  const bodies = [];
  for (const request of requests) bodies.push((await capture.send(request)).body);

  const { slots } = capture.handler[READER_CACHES];
  const { binding, namespaces } = computeAwsCacheBinding(cfg, { namespace: cacheNamespace, version: cacheVersion });
  const entries = [];
  for (const path of wanted) {
    for (const representation of kinds) {
      const payload = await slots[PRELOAD_REPRESENTATIONS[representation].slot].exportPreload(canonicalUrlOf(cfg, path));
      if (payload === null) {
        throw new PreloadError(`${show(path, representation)}: ${validators.get(path)?.has("etag")
          ? "its Cache-Control, Vary or other headers do not let a shared cache keep it, or it is over the cache's limits"
          : "the origin sent no ETag, and the Lambda could not ask whether the page is still current"}`);
      }
      entries.push({ path, representation, payloadSha256: hashPreloadPayload(payload), payload });
    }
  }
  const body = { schema: PRELOAD_SCHEMA, generatedAt: new Date(capturedAtMs).toISOString(), binding, entries };
  const artifact = { ...body, integrity: { algorithm: "sha256", digest: hashPreloadArtifact(body) } };
  const json = JSON.stringify(artifact, null, 2) + "\n";
  const bytes = Buffer.byteLength(json);
  if (bytes > MAX_PRELOAD_FILE_BYTES) throw new PreloadError(`the preload has ${bytes} bytes, more than ${MAX_PRELOAD_FILE_BYTES}: preload fewer routes`);

  // Every request again, as in a new Lambda whose origin has not changed.
  let status = null;
  const replay = start(async (url, { headers }) => {
    const known = validators.get(keyOf(url, headers)) ?? validators.get(pathOf(url));
    const etag = headers.get("if-none-match");
    if (etag === null || etag !== known?.get("etag")) {
      failure = isConfirmed ? "the cache did not accept the origin's 304 for this page, and would fetch it again"
        : etag === null ? "the page is missing from the preload, which holds no more than the cache's limits allow"
        : "the preload has another ETag than the page";
      throw new PreloadError(failure);
    }
    isConfirmed = true;
    return new Response(null, { status: 304, headers: CONFIRMED_HEADERS.filter((name) => known.has(name)).map((name) => [name, known.get(name)]) });
  }, { preload: artifact, onPreloadStatus: (result) => { status = result; } });
  await replay.handler[READER_CACHES].ready;
  if (status?.status !== "loaded") throw new PreloadError(`the preload would not be used (${status?.reason ?? status?.status})`);
  for (const [i, request] of requests.entries()) {
    const again = await replay.send(request);
    if (again.body !== bodies[i] || !["revalidated", "hit"].includes(again.cache)) {
      throw new PreloadError(`${show(request.path, request.representation)}: the preload does not give the same page`);
    }
  }
  const verdict = validatePreloadArtifact(JSON.parse(json), binding, { paths, namespaces });
  if (!verdict.ok) throw new PreloadError(`the preload is not valid (${verdict.reason})`);

  const summary = {
    generatedAt: body.generatedAt, entries: entries.length, variants: entries.reduce((sum, { payload }) => sum + payload.entries.length, 0),
    bytes, sha256: createHash("sha256").update(json).digest("hex"), routes: verdict.routes, representations: verdict.representations,
  };
  if (outFile !== undefined) writeFileSync(resolve(outFile), json);
  if (!quiet) {
    console.log([
      "Marque AWS preload made (no AWS credentials used)",
      `  captured at            ${summary.generatedAt}`,
      `  routes                 ${JSON.stringify(summary.routes)}`,
      `  representations        ${summary.representations.join(", ")}`,
      `  pages                  ${summary.entries}, with ${summary.variants} variants`,
      `  preload                ${outFile === undefined ? "" : `${outFile}  `}${bytes} / ${MAX_PRELOAD_FILE_BYTES} bytes  sha256 ${summary.sha256.slice(0, 16)}`,
    ].join("\n"));
  }
  return { artifact, summary };
}

/** `--name`, `--name=true` or `--name=false`. */
const FLAGS = {
  "--markdown": "markdown", "--markdown-for-readers": "markdownForReaders",
  "--markdown-by-accept": "markdownByAccept", "--fetch-html-for-actions": "fetchHtmlForActions",
};

const wholeNumber = (option, value) => {
  if (!/^\d{1,15}$/.test(value)) throw new Error(`${option} needs a whole number`);
  return Number(value);
};
const VALUES = {
  "--snapshots": ["snapshots", (option, file) => readJsonFile(option, file, MAX_SNAPSHOT_FILE_BYTES)],
  "--actions": ["actions", (option, file) => readJsonFile(option, file)],
  "--out": ["outFile"],
  "--origin-base-url": ["originBaseUrl"],
  "--site-origin": ["siteOrigin", (_, value) => value || null],
  "--public-paths": ["publicPaths", (_, value) => parsePublicPaths(value) ?? undefined],
  "--routes": ["routes", (_, value) => parsePublicPaths(value) ?? undefined],
  "--representations": ["representations", (_, value) => parsePublicPaths(value) ?? undefined],
  "--max-response-bytes": ["maxResponseBytes", wholeNumber],
  "--max-stale-revalidate-ms": ["maxStaleRevalidateMs", wholeNumber],
  "--cache-namespace": ["cacheNamespace"],
  "--cache-version": ["cacheVersion"],
  "--captured-at": ["capturedAt"],
};
/** These can be repeated. "" stands for a request without the header. */
const LISTS = { "--accept-html": "acceptHtml", "--accept-markdown": "acceptMarkdown", "--accept-language": "acceptLanguage" };

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^(--[a-z-]+)(?:=([^]*))?$/.exec(argv[i]) ?? [null, argv[i]];
    const value = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new Error(`${name} needs a value`);
      return argv[++i];
    };
    if (Object.hasOwn(FLAGS, name) && [undefined, "true", "false"].includes(inline)) opts[FLAGS[name]] = inline !== "false";
    else if (Object.hasOwn(VALUES, name)) {
      const [option, parse = (_, text) => text] = VALUES[name];
      opts[option] = parse(name, value());
    } else if (Object.hasOwn(LISTS, name)) (opts[LISTS[name]] ??= []).push(value());
    else if (name === "--quiet" && inline === undefined) opts.quiet = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  for (const option of ["snapshots", "outFile", "originBaseUrl"]) {
    if (!opts[option]) throw new Error("--snapshots, --out and --origin-base-url are required");
  }
  return opts;
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    await generateAwsPreload(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`marque preload failed: ${error?.message ?? error}`);
    process.exit(1);
  }
}
