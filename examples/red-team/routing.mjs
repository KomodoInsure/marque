// Request smuggling, negotiation and cache checks against all four adapters, offline.
//
// Every request in MUST_GET_ORIGINAL has to get the origin's own bytes and headers. Every rewritten
// response has to be unstorable, and no analytics event may hold anything a client or origin sent.
import { createHandler as createLambda } from "../../adapters/aws/handler.mjs";
import { createDefaultViewerRequestRouter } from "../../adapters/aws/cloudfront-viewer-request.mjs";
import { createHandleRequest as createCloudflare } from "../../adapters/cloudflare/index.mjs";
import { createHandleRequest as createStatic } from "../../adapters/static/index.mjs";
import { createHandleRequest as createVercel } from "../../adapters/vercel/index.mjs";
import { inspectRequestDelivery } from "../../core/index.mjs";
import { prefersMarkdown } from "../../core/negotiation.mjs";
import { CDN_CACHE_HEADERS, parseDirectives } from "../../core/policy.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../../integration/site/origin.mjs";
import { createRandom } from "./random.mjs";

const READER = "Claude-User/1.0";
const CANARY = "canary7f3a";
const MARKDOWN = { accept: "text/markdown" };

/** [label, path, headers, method]. The user-agent is a reader's unless the headers say otherwise. */
export const MUST_GET_ORIGINAL = [
  // Paths that some layer could decode, fold or normalise into an enrolled one.
  ...["/pricing/", "/PRICING", "/%70ricing", "/pricing%2f", "/pricing%2F..%2Fpricing", "/guides%2fmigration", "/guides%252fmigration",
    "/pricing%00", "/pricing%20", "/pricing%0a", "/pricing;v=1", "/pricing.html", "//pricing", "/guides//migration", "/pricing/index.html",
    "/x/..%2fpricing", "/%2e%2e%2fpricing", "/pricing%3fa=1", "/pricing%23a", "/pricing\u200b", "/pr\u0131cing", "/%5fmarque/pricing/index.html",
  ].map(path => [`path ${JSON.stringify(path)}`, path, MARKDOWN]),
  ...["?a=1", "?utm_source=x", "?%00", "?/pricing", "?a#b"].map(query => [`query ${query}`, `/pricing${query}`, MARKDOWN]),
  // Who is asking.
  ...["", "Mozilla/5.0", "NotClaude-User/1.0", "Claude-UserX/1.0", "Claude-User-Agent/1.0", "Claude\u00adUser", "GPTBot/1.0",
    "Claude-User/1.0 GPTBot/1.0", "Claude-User/1.0 (compatible; Googlebot/2.1)", "Claude-User/1.0; Claude-Agent/1.0",
    `x${" ".repeat(20_000)}y`].map(ua => [`user-agent ${JSON.stringify(ua.slice(0, 40))}`, "/pricing", { "user-agent": ua, accept: "text/html" }]),
  ...[["sec-fetch-user", "?1"], ["upgrade-insecure-requests", "1"], ["sec-purpose", "prefetch"], ["purpose", "prefetch"],
    ["sec-fetch-mode", "navigate"], ["sec-fetch-mode", "cors, navigate"], ["sec-fetch-mode", "\"cors\""], ["sec-fetch-dest", "document"],
    ["sec-fetch-dest", "iframe"], ["sec-fetch-site", "none"], ["sec-fetch-site", "cross-site;x"], ["signature-agent", "\"https://chatgpt.com\""],
    ["signature-agent", "https://unquoted.example"], ["signature", "sig1=:AA==:"], ["signature-input", "sig1=()"],
  ].map(([name, value]) => [`${name}: ${value}`, "/pricing", { [name]: value, ...MARKDOWN }]),
  // Credentials, previews, partial content, conditions and framework state.
  ...["cookie", "authorization", "proxy-authorization", "poppy-session", "range", "if-range", "x-draft-mode", "x-preview", "x-preview-token",
    "x-vercel-protection-bypass", "x-vercel-set-bypass-cookie", "x-prerender-revalidate", "cf-access-jwt-assertion", "cf-access-client-id",
    "rsc", "next-action", "next-router-prefetch", "next-router-state-tree", "next-router-segment-prefetch", "x-nextjs-data", "x-middleware-subrequest",
  ].map(name => [`${name}`, "/pricing", { [name]: "1", ...MARKDOWN }]),
  ...["no-transform", "NO-TRANSFORM", "max-age=0,no-transform", "no-transform=\"x\"", "x=\"", "x=\"a\\", "max-age=1 no-transform", "=", "a=\"b\"c",
  ].map(value => [`cache-control: ${value}`, "/pricing", { "cache-control": value, ...MARKDOWN }]),
  ...["HEAD", "POST", "PUT", "DELETE", "OPTIONS"].map(method => [`method ${method}`, "/pricing", MARKDOWN, method]),
];

/** Accept values that a client without a reader's name must not get Markdown for. */
const NOT_MARKDOWN = [
  "", "*/*", "text/*", "text/html", "text/markdown;q=0", "text/markdown;q=0.000", "text/markdown;q=0.5, text/html", "text/markdown;q=0.9, */*;q=1, text/html",
  "text/markdown;q=1.1", "text/markdown;q=.9", "text/markdown;q=1e0", "text/markdown;q=\"1\"", "text/markdown;q=1;q=1", "text/markdown;charset=utf-16",
  "text/markdownx", "xtext/markdown", "text /markdown", "text/markdown\u00a0", "text/html;x=\"text/markdown\"", "text/html;x=\", text/markdown", "text/markdown;x",
  "*/markdown", `${"a/b,".repeat(2_000)}text/markdown`, "text/markdown,,;",
];

function originalUpstream(request) {
  return fetchOrigin(new Request(request.url, { method: request.method, headers: request.headers }));
}

/** The AWS adapter as one Web handler: the CloudFront Function in its VM, then the Lambda for what it sends there. */
function createAws({ paths, upstream, ...options }) {
  const route = createDefaultViewerRequestRouter({ publicPaths: paths, markdownByAccept: options.markdownByAccept === true });
  const lambda = createLambda({
    ...options, paths, originBaseUrl: ORIGIN_URL, siteOrigin: ORIGIN_URL, requireServiceAuth: false,
    fetch: (url, init) => upstream(new Request(url, init)),
  });
  return async function handleRequest(request) {
    const url = new URL(request.url);
    const cookie = request.headers.get("cookie");
    const headers = Object.fromEntries([...request.headers].filter(([name]) => name !== "cookie").map(([name, value]) => [name, { value }]));
    const event = {
      version: "1.0", context: {}, viewer: {},
      request: {
        method: request.method, uri: url.pathname, headers,
        querystring: Object.fromEntries([...url.searchParams].map(([name, value]) => [name, { value }])),
        cookies: cookie === null ? {} : { c: { value: cookie } },
      },
    };
    let isLambda = false;
    const routed = route(event, { selectRequestOriginById() { isLambda = true; } });
    if (!isLambda) return upstream(request);
    const { statusCode, headers: out, body, isBase64Encoded } = await lambda({
      version: "2.0", rawPath: routed.uri, rawQueryString: "",
      headers: Object.fromEntries(Object.entries(routed.headers).map(([name, { value }]) => [name, value])),
      requestContext: { http: { method: routed.method, path: routed.uri }, domainName: "abc.lambda-url.us-east-1.on.aws" },
    });
    return new Response(isBase64Encoded ? Buffer.from(body, "base64") : body, { status: statusCode, headers: out });
  };
}

const ADAPTERS = { static: createStatic, vercel: createVercel, cloudflare: createCloudflare, aws: createAws };

const isRewrite = response => /\bprivate\b/.test(response.headers.get("cache-control") ?? "") && /user-agent/i.test(response.headers.get("vary") ?? "");

/** What makes a rewritten response unsafe to put behind a shared cache, or null. */
function cacheProblem(response, isMarkdownOn) {
  const { headers } = response;
  if (!/^private, no-store/.test(headers.get("cache-control") ?? "")) return "cache-control";
  const vary = (headers.get("vary") ?? "").toLowerCase().split(/\s*,\s*/);
  if (!vary.includes("user-agent") || (isMarkdownOn && !vary.includes("accept"))) return "vary";
  return [...CDN_CACHE_HEADERS, "etag", "last-modified", "expires", "age", "set-cookie", "accept-ranges"].find(name => headers.has(name)) ?? null;
}

/** A shared cache that keys on the URL alone, as a CDN that ignores Vary does. */
function createNaiveCache(next) {
  const stored = new Map();
  return async function handle(request) {
    const key = request.url;
    if (request.method === "GET" && stored.has(key)) return stored.get(key).clone();
    const response = await next(request);
    const control = response.headers.get("cache-control") ?? "";
    if (request.method === "GET" && response.status === 200 && /\bpublic\b/.test(control) && !/private|no-store/.test(control)) stored.set(key, response.clone());
    return response;
  };
}

const describe = async response => JSON.stringify([response.status, await response.text()]);

/** @returns {Promise<{ checked: number, failures: string[] }>} */
export async function runRouting({ seed = 1, iterations = 20_000 } = {}) {
  const failures = [];
  let checked = 0;
  const check = (isOk, label) => {
    checked++;
    if (!isOk) failures.push(label);
  };
  const get = (path, headers = {}, method = "GET") => {
    // Header values are Latin-1. A value that Headers refuses cannot reach a server either.
    try {
      return new Request(ORIGIN_URL + path, { method, headers: { "user-agent": READER, ...headers } });
    } catch {
      return null;
    }
  };

  for (const [name, create] of Object.entries(ADAPTERS)) {
    const events = [];
    const options = {
      paths: ENROLLED_PATHS, siteOrigin: ORIGIN_URL, markdown: true, markdownByAccept: true, observeAgents: true,
      analytics: event => { events.push(event); },
    };
    const handler = await create({ ...options, upstream: originalUpstream });

    // The matrix is worth nothing unless an ordinary reader does get a rewrite.
    for (const headers of [{}, MARKDOWN]) {
      const response = await handler(get("/pricing", headers));
      check(isRewrite(response) && cacheProblem(response, true) === null, `${name}: control: ${cacheProblem(response, true) ?? "not rewritten"}`);
    }
    for (const [label, path, headers, method] of MUST_GET_ORIGINAL) {
      const request = get(path, headers, method);
      if (request === null) continue;
      const [actual, expected] = [await handler(request.clone()), await originalUpstream(request)];
      check(!isRewrite(actual) && await describe(actual) === await describe(expected), `${name}: ${label}`);
    }
    for (const accept of NOT_MARKDOWN) {
      const request = get("/pricing", { "user-agent": "SomeClient/1.0", accept });
      if (request) check(!isRewrite(await handler(request)), `${name}: accept ${JSON.stringify(accept.slice(0, 50))}`);
    }

    // A cache that ignores Vary, in front of the adapter and behind it, in both orders.
    const browser = () => get("/pricing", { "user-agent": "Mozilla/5.0", accept: "text/html" });
    const original = await describe(await originalUpstream(browser()));
    const inFront = createNaiveCache(handler);
    await inFront(get("/pricing"));
    await inFront(get("/pricing", MARKDOWN));
    check(await describe(await inFront(browser())) === original, `${name}: a reader's page reached a browser from the cache`);
    const behind = await create({ ...options, upstream: createNaiveCache(originalUpstream) });
    for (const headers of [{}, MARKDOWN, {}]) await behind(get("/pricing", headers));
    check(await describe(await behind(browser())) === original, `${name}: the origin's cache holds a reader's page`);

    // Nothing a client, an origin or an error says may be in an event.
    const failing = await create({ ...options, upstream: async request => {
      if (request.headers.get("user-agent") === "Marque-Static-Build/1.0") return originalUpstream(request);
      throw Object.assign(new Error(`${CANARY} https://user:${CANARY}@private.example/?k=${CANARY}`), { name: CANARY, code: CANARY });
    } });
    const hostile = {
      "user-agent": `${READER} ${CANARY}`, referer: `https://${CANARY}.example/`, "x-forwarded-for": CANARY, accept: `text/markdown;x=${CANARY}`,
    };
    for (const target of [handler, failing]) {
      for (const [path, extra] of [["/pricing", {}], [`/pricing?q=${CANARY}`, {}], ["/pricing", { cookie: `s=${CANARY}` }], ["/pricing", { "signature-agent": `"https://${CANARY}.example"` }]]) {
        await target(get(path, { ...hostile, ...extra })).catch(() => {});
      }
    }
    check(events.length > 0, `${name}: no events to inspect`);
    check(!JSON.stringify(events).includes(CANARY), `${name}: an event holds request, origin or error text`);
  }

  // The CloudFront Function repeats core's Accept and Cache-Control grammars in ES5. They must agree.
  const { below, pick } = createRandom(seed);
  const route = createDefaultViewerRequestRouter({ publicPaths: ENROLLED_PATHS, markdownByAccept: true });
  const isRouted = headers => {
    let isSelected = false;
    route({ request: { method: "GET", uri: "/pricing", querystring: {}, cookies: {}, headers: Object.fromEntries(Object.entries(headers).map(([k, value]) => [k, { value }])) } },
      { selectRequestOriginById() { isSelected = true; } });
    return isSelected;
  };
  const ACCEPT = ["text/markdown", "text/html", "text/*", "*/*", "*/x", "Text/MarkDown", ";q=0.5", ";q=1", ";q=0", ";q=1.000", ";q=0.1234", ";q=\"1\"", ";charset=utf-8", ";charset=\"UTF-8\"",
    ";charset=latin1", ";a=\"b,c\"", ";a=\"\\\"\"", ";a", ";", ",", ", ", " ", "\t", "\"", "\\", "=", "q", "\u00e9", ";Q=0.9", ";q=0.9;x"];
  const CONTROL = ["no-transform", "No-Transform", "max-age", "=0", "=\"", "\"", "\\", ",", " ", "\t", "=", "a", ";", "=\"no-transform\"", "=\"a\\\"\"", "\u00e9", "public"];
  const join = tokens => Array.from({ length: 1 + below(7) }, () => pick(tokens)).join("");
  for (let i = 0; i < iterations; i++) {
    const accept = join(ACCEPT);
    check(isRouted({ "user-agent": "SomeClient/1.0", accept }) === prefersMarkdown(accept), `CloudFront Accept differs from core: ${JSON.stringify(accept)}`);
    const control = join(CONTROL);
    const { names, malformed } = parseDirectives(control);
    check(isRouted({ "user-agent": READER, "cache-control": control }) === !(malformed || names.has("no-transform")), `CloudFront Cache-Control differs from core: ${JSON.stringify(control)}`);
    // Core itself: whatever Accept says, a browser's page load is never served.
    const request = get("/pricing", { "user-agent": "Mozilla/5.0", "sec-fetch-mode": "navigate", accept });
    if (request) check(!inspectRequestDelivery(request, ENROLLED_PATHS, { markdown: true, markdownByAccept: true }).ok, `core served a navigation: ${JSON.stringify(accept)}`);
  }
  return { checked, failures };
}
