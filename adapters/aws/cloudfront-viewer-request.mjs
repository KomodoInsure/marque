// Marque AWS Layer 1: CloudFront Functions (`cloudfront-js-2.0`) viewer-request
// code generator, plus a node:vm runner that executes the generated code string
// for tests.
//
// The reader and agent regexes and the unsafe-request-header policy are NOT
// defined here. They are read from core and inlined into the generated function,
// so CloudFront and core cannot drift. The Accept parser is an ES5 rewrite of
// core/negotiation.mjs, which this runtime cannot load; the tests hold the two equal.
//
// Node 22+. No dependencies.

import vm from "node:vm";
import * as core from "../../core/index.mjs";

/** CloudFront Functions maximum function size (code), in bytes. */
export const MAX_CLOUDFRONT_FUNCTION_BYTES = 10240;

/** CloudFront cache behavior PathPattern maximum length, in characters. */
export const MAX_PUBLIC_PATH_LENGTH = 255;

/** Internal cache-partition header. The Cache Policy MUST whitelist it. */
export const VARIANT_HEADER = "x-marque-variant";

/**
 * The only values the function ever writes. `reader` and `observe` go to the
 * Lambda, `origin` to the site. The Lambda never optimizes `observe`, which only
 * a build with observeAgents writes.
 */
export const VARIANTS = Object.freeze({ READER: "reader", OBSERVE: "observe", ORIGIN: "origin" });

/** Loop guard set by Lambda on its upstream fetch; forces the default origin. */
export const LOOP_HEADER = "x-marque-origin-fetch";

/**
 * A generated copy has no validators of its own, so only the site can answer a
 * conditional request with 304 or 412. AWS only: core does not refuse these.
 */
export const CONDITIONAL_REQUEST_HEADERS = Object.freeze([
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
]);

/** Web Bot Auth: signed agents name themselves here. Cloud browsers, such as ChatGPT's, do so nowhere else. */
export const SIGNED_AGENT_HEADER = "signature-agent";

/**
 * Request headers that rule out Markdown for a client that is not a named reader: only
 * a browser loading or prefetching a page sends them. This keeps people off the Lambda.
 * Core makes the real decision there, on more signals. Signature headers are not listed,
 * because known fetchers sign too: core serves those and refuses signed browsers.
 */
export const BROWSER_REQUEST_HEADERS = Object.freeze([
  "sec-fetch-user", "upgrade-insecure-requests", "sec-purpose", "purpose",
]);

/** Exact, case-sensitive enrolled public paths (Kestrel sample site). */
export const DEFAULT_PUBLIC_PATHS = Object.freeze(["/pricing", "/guides/migration"]);

/** Distribution origin ID of the Lambda Function URL origin. */
export const DEFAULT_LAMBDA_ORIGIN_ID = "marque-reader-lambda";

/**
 * Viewer headers that a custom Origin Request Policy must forward to the Lambda
 * (HeadersConfig whitelist). Never `host`; no cookies. Ten is CloudFront's default
 * quota for one policy, so BROWSER_REQUEST_HEADERS are checked at the edge only.
 */
export const LAMBDA_ORIGIN_REQUEST_HEADERS = Object.freeze([
  "user-agent", "accept", "accept-language", VARIANT_HEADER,
  "signature", "signature-input", SIGNED_AGENT_HEADER,
  "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-site",
]);

const CF_IMPORT = "import cf from 'cloudfront';";

// ---------------------------------------------------------------------------
// Core policy loading (single source of truth)
// ---------------------------------------------------------------------------

// Tokens used to cross-check the inlined regex against core.isReader.
const READER_PROBES = [
  "Claude-User/1.0", "ChatGPT-User/1.0", "perplexity-user/1.0",
  "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
];
const NON_READER_PROBES = [
  "", "Mozilla/5.0", "GPTBot/1.2", "OAI-SearchBot/1.0", "ClaudeBot/1.0", "PerplexityBot/1.0",
  "NotChatGPT-User/1.0", "Claude-UserPreview/1.0",
];

// People's browsers. An agent regex that matched one would send every visitor to the Lambda.
const BROWSER_PROBES = [
  "", "Mozilla/5.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
];

/**
 * Core's agent regex, checked, or null when this core does not export one. `noMarkdown` holds the
 * lowercase names of the families whose kind (browser, search, training) never gets Markdown by Accept.
 */
function agentPattern({ AGENT_PATTERN_SOURCE: source, AGENT_PATTERN_FLAGS: flags = "", AGENT_FAMILIES = [], classifyAgent }) {
  if (source === undefined) return null;
  if (typeof source !== "string" || source.length === 0) throw new Error("Marque: core AGENT_PATTERN_SOURCE must be a non-empty string");
  if (typeof flags !== "string" || !/^[im]*$/.test(flags)) throw new Error(`Marque: unsupported agent regex flags "${flags}"`);
  if (/\(\?<|\\[pP]\{/.test(source)) throw new Error("Marque: core AGENT_PATTERN_SOURCE must be ES5: no lookbehind, named group or \\p{...}");
  const regex = new RegExp(source, flags);
  for (const ua of BROWSER_PROBES) {
    if (regex.test(ua)) throw new Error(`Marque: core AGENT_PATTERN_SOURCE matches an ordinary browser: "${ua}"`);
  }
  const kindOf = (family) => classifyAgent({ headers: new Headers({ "user-agent": family }) }).kind;
  const noMarkdown = AGENT_FAMILIES.filter((family) => !["reader", "fetcher"].includes(kindOf(family))).map((family) => family.toLowerCase());
  return Object.freeze({ source, flags, noMarkdown: Object.freeze(noMarkdown) });
}

let cachedPolicy = null;

/**
 * Read the routing policy from core/index.mjs (the only source). Throws if core
 * does not provide it; there is no fallback regex or header list. `agents` is null
 * for a core without an agent regex, and only observeAgents needs it.
 * @param {object} [source] a core module namespace, for tests
 * @returns {{ readerSource: string, readerFlags: string, agents: { source: string, flags: string, noMarkdown: readonly string[] } | null, unsafeRequestHeaders: readonly string[], isReader: Function, provenance: { reader: string, headers: string, agents: string | null } }}
 */
export function loadCoreRoutingPolicy(source = core) {
  if (source === core && cachedPolicy) return cachedPolicy;

  const { READER_PATTERN_SOURCE, READER_PATTERN_FLAGS = "", UNSAFE_REQUEST_HEADERS, isReader } = source;
  if (typeof READER_PATTERN_SOURCE !== "string" || READER_PATTERN_SOURCE.length === 0) {
    throw new Error("Marque: core/index.mjs must export READER_PATTERN_SOURCE");
  }
  if (typeof READER_PATTERN_FLAGS !== "string" || !/^[imsu]*$/.test(READER_PATTERN_FLAGS)) {
    throw new Error(`Marque: unsupported reader regex flags "${READER_PATTERN_FLAGS}" (g/y are stateful)`);
  }
  if (typeof isReader !== "function") throw new Error("Marque: core/index.mjs must export isReader");
  if (!Array.isArray(UNSAFE_REQUEST_HEADERS)) throw new Error("Marque: core/index.mjs must export UNSAFE_REQUEST_HEADERS");

  const regex = new RegExp(READER_PATTERN_SOURCE, READER_PATTERN_FLAGS);
  for (const ua of READER_PROBES) {
    if (!isReader(ua) || !regex.test(ua)) throw new Error(`Marque: inlined reader regex disagrees with core.isReader on "${ua}"`);
  }
  for (const ua of NON_READER_PROBES) {
    if (isReader(ua) || (ua.length > 0 && regex.test(ua))) throw new Error(`Marque: inlined reader regex disagrees with core.isReader on "${ua}"`);
  }

  for (const h of UNSAFE_REQUEST_HEADERS) {
    if (typeof h !== "string" || !/^[a-z0-9-]+$/.test(h)) throw new Error(`Marque: invalid unsafe header name from core: ${String(h)}`);
  }
  if (!UNSAFE_REQUEST_HEADERS.includes("authorization") || !UNSAFE_REQUEST_HEADERS.includes("cookie")) {
    throw new Error("Marque: core UNSAFE_REQUEST_HEADERS must include authorization and cookie (OAC would overwrite viewer Authorization)");
  }

  const agents = agentPattern(source);
  const policy = Object.freeze({
    readerSource: READER_PATTERN_SOURCE,
    readerFlags: READER_PATTERN_FLAGS,
    agents,
    unsafeRequestHeaders: Object.freeze([...UNSAFE_REQUEST_HEADERS]),
    isReader,
    provenance: Object.freeze({
      reader: "core/index.mjs READER_PATTERN_SOURCE", headers: "core/index.mjs UNSAFE_REQUEST_HEADERS",
      agents: agents && "core/index.mjs AGENT_PATTERN_SOURCE",
    }),
  });
  if (source === core) cachedPolicy = policy;
  return policy;
}

// ---------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------

function validatePublicPaths(publicPaths) {
  if (!Array.isArray(publicPaths) || publicPaths.length === 0) throw new TypeError("publicPaths must be a non-empty array");
  const seen = new Set();
  for (const p of publicPaths) {
    if (typeof p !== "string" || p.length === 0) throw new TypeError("each public path must be a non-empty string");
    if (p[0] !== "/") throw new TypeError(`public path must start with "/": ${p}`);
    if (p.length > MAX_PUBLIC_PATH_LENGTH) throw new TypeError(`public path is ${p.length} characters, over the ${MAX_PUBLIC_PATH_LENGTH}-character PathPattern limit`);
    if (p.includes("//")) throw new TypeError(`public path must not contain "//": ${p}`);
    if (/[?#%*\\\s]/.test(p)) throw new TypeError(`public path must not contain ?, #, %, *, \\ or whitespace: ${JSON.stringify(p)}`);
    if (/[\u0000-\u001f\u007f]/.test(p)) throw new TypeError(`public path must not contain control characters: ${JSON.stringify(p)}`);
    if (p.split("/").some(seg => seg === "." || seg === "..")) throw new TypeError(`public path must not contain dot segments: ${p}`);
    if (seen.has(p)) throw new TypeError(`duplicate public path: ${p}`);
    seen.add(p);
  }
}

// core/negotiation.mjs prefersMarkdown() in ES5, one regex per grammar step instead of one per
// character. It returns before parsing when "text/markdown" is nowhere in the value, as in every
// ordinary browser's Accept. "[ \\t,]+" skips the empty list elements RFC 9110 allows.
const TOKEN = "[!#$%&'*+\\-.^_\\x60|~0-9A-Za-z]+";
const PREFERS_MARKDOWN = `var AR=/^(${TOKEN}\\/${TOKEN})[ \\t]*/;
var AP=/^;[ \\t]*(${TOKEN})(?:=(?:"((?:[^"\\\\]|\\\\[\\s\\S])*)"|(${TOKEN})))?[ \\t]*/;
function prefersMarkdown(s){var g,t,p,n,x,q,c,m=null,w={};
if(s.length>4096||/[^\\t\\x20-\\x7e\\x80-\\xff]/.test(s)||!/text\\/markdown/i.test(s))return false;
while((s=s.replace(/^[ \\t,]+/,''))){
g=AR.exec(s);if(!g)return false;
t=g[1].toLowerCase();if(/^\\*\\/(?!\\*$)/.test(t))return false;
s=s.slice(g[0].length);q=null;c=null;
while(s.charAt(0)===';'){
p=AP.exec(s);if(!p)return false;
s=s.slice(p[0].length);n=p[1].toLowerCase();x=p[2]!==undefined?p[2].replace(/\\\\([\\s\\S])/g,'$1'):p[3];
if(x===undefined){if(q===null||n==='q'||n==='charset')return false;}
else if(n==='q'){if(q!==null||p[2]!==undefined||!/^(?:0(?:\\.\\d{0,3})?|1(?:\\.0{0,3})?)$/.test(x))return false;q=Number(x);}
else if(n==='charset'){if(c!==null)return false;c=x.trim().toLowerCase();}
}
if(s&&s.charAt(0)!==',')return false;
if(q===null)q=1;
if(t==='text/markdown'){if(c===null||/^(?:utf-?8|unicode-1-1-utf-8|unicode11utf8|(?:x-)?unicode20utf8)$/.test(c))m=m===null?q:Math.min(m,q);}
else if(t==='text/html'||t==='text/*'||t==='*/*')w[t]=own(w,t)?Math.max(w[t],q):q;
}
if(!m)return false;
if(own(w,'text/html'))return m>w['text/html'];
return m>=(own(w,'text/*')?w['text/*']:own(w,'*/*')?w['*/*']:0);
}`;

/**
 * variant(r) for a build with an opt-in on. browser(h) is core's isNavigationRequest() in ES5,
 * with the Fetch Metadata values that a programmatic fetch() sends; the tests hold the two equal. Human page loads end at `origin`: they carry neither
 * a reader or agent token nor Signature-Agent, and never prefer Markdown.
 */
function variantCode({ observeAgents, markdownByAccept, agents }) {
  const browser = markdownByAccept ? `var B=${JSON.stringify(BROWSER_REQUEST_HEADERS)};
var F={'sec-fetch-mode':/^(?:cors|no-cors|same-origin|websocket)$/i,'sec-fetch-dest':/^empty$/i,'sec-fetch-site':/^(?:same-origin|same-site|cross-site)$/i};
function browser(h){for(var i=0;i<B.length;i++){if(own(h,B[i]))return true;}
for(var k in F){if(own(h,k)&&!F[k].test(val(h,k).trim()))return true;}
return false;}
` : "";
  const agent = agents ? `var A=new RegExp(${JSON.stringify(agents.source)},${JSON.stringify(agents.flags)});\n` : "";
  // Without core's agent regex the Lambda alone turns these agents away.
  const isRefused = markdownByAccept && agents;
  // One refused name anywhere in the User-Agent is enough. The global regex is local to the call,
  // so no lastIndex outlives a request.
  const refused = isRefused ? `var X=${JSON.stringify(Object.fromEntries(agents.noMarkdown.map((name) => [name, 1])))};
function refused(ua){var g,re=new RegExp(A.source,${JSON.stringify(agents.flags + "g")});
while((g=re.exec(ua))!==null){if(own(X,g[0].replace(/^[\\s(;]/,'').toLowerCase()))return true;if(re.lastIndex===g.index)re.lastIndex++;}
return false;}
` : "";
  return `${PREFERS_MARKDOWN}
${browser}${agent}${refused}function variant(r){
if(!eligible(r))return 'origin';
var h=r.headers,ua=val(h,'user-agent');
if(ua.length>0&&R.test(ua))return 'reader';
var m=prefersMarkdown(val(h,'accept'));
${markdownByAccept ? `if(m&&!browser(h)${isRefused ? "&&!refused(ua)" : ""})return 'reader';\n` : ""}${observeAgents ? `if(m||own(h,${JSON.stringify(SIGNED_AGENT_HEADER)})||A.test(ua))return 'observe';\n` : ""}return 'origin';
}`;
}

/**
 * Generate the production `cloudfront-js-2.0` viewer-request function.
 *
 * Both opt-ins widen only which safe anonymous GETs go to the Lambda. Cookies,
 * credentials, queries, conditional and unsafe headers, and other methods always
 * stay on the site origin: OAC replaces Authorization, and the Lambda fetches
 * pages anonymously, so it could not answer those correctly.
 *
 * @param {object} [options]
 * @param {readonly string[]} [options.publicPaths]
 * @param {string} [options.lambdaOriginId]
 * @param {boolean} [options.observeAgents] send agents other than the named readers as `observe`.
 *   Throws when core exports no agent regex
 * @param {boolean} [options.markdownByAccept] send other clients that prefer Markdown as `reader`
 * @param {ReturnType<typeof loadCoreRoutingPolicy>} [options.policy] tests only
 *
 * Routing uses only `cf.selectRequestOriginById(lambdaOriginId)`, which
 * inherits the distribution's Lambda origin and its OAC configuration.
 * @returns {string} JavaScript source, `Buffer.byteLength(code) <= 10240`
 */
export function generateCloudFrontViewerRequestCode({
  publicPaths = DEFAULT_PUBLIC_PATHS,
  lambdaOriginId = DEFAULT_LAMBDA_ORIGIN_ID,
  observeAgents = false,
  markdownByAccept = false,
  policy = loadCoreRoutingPolicy(),
} = {}) {
  validatePublicPaths(publicPaths);
  for (const [name, value] of Object.entries({ observeAgents, markdownByAccept })) {
    if (typeof value !== "boolean") throw new TypeError(`${name} must be a boolean`);
  }
  if (typeof lambdaOriginId !== "string" || lambdaOriginId.trim().length === 0) throw new TypeError("lambdaOriginId must be a non-empty string");

  if (observeAgents && !policy.agents) {
    throw new Error("Marque: observeAgents needs AGENT_PATTERN_SOURCE and AGENT_PATTERN_FLAGS from core/index.mjs, which this core does not export");
  }
  const isExtended = observeAgents || markdownByAccept;
  // Core UNSAFE_REQUEST_HEADERS (incl. framework headers) + conditional requests + the loop guard.
  const bypass = [...new Set([...policy.unsafeRequestHeaders, ...CONDITIONAL_REQUEST_HEADERS, LOOP_HEADER])];

  const paths = {};
  for (const p of publicPaths) paths[p] = 1;

  const code = `${CF_IMPORT}
// Marque viewer-request (generated; do not edit). Reader regex and unsafe headers come from core.
// Cache Policy must whitelist ${VARIANT_HEADER}. Bare "?" arrives as an empty querystring: no parameters.
// Cache-Control: strict RFC 9111 token[=(token|quoted-string)] (same grammar as core parseDirectives); malformed -> origin.
var P=${JSON.stringify(paths)};
var O=${JSON.stringify(lambdaOriginId)};
var H=${JSON.stringify(bypass)};
var R=new RegExp(${JSON.stringify(policy.readerSource)},${JSON.stringify(policy.readerFlags)});
var V=${JSON.stringify(VARIANT_HEADER)};
function own(o,k){return o!=null&&Object.prototype.hasOwnProperty.call(o,k);}
function none(o){if(o==null)return true;if(typeof o!=='object')return false;for(var k in o){if(own(o,k))return false;}return true;}
function val(h,n){if(!own(h,n)||h[n]==null)return '';var e=h[n];if(e.multiValue&&e.multiValue.length){var a=[];for(var i=0;i<e.multiValue.length;i++){a.push(String(e.multiValue[i]&&e.multiValue[i].value!=null?e.multiValue[i].value:''));}return a.join(',');}return e.value==null?'':String(e.value);}
var T=/^[!#$%&'*+\\-.^_\\x60|~0-9A-Za-z]$/;
function noTransform(v){var n=v.length,i=0,c,s,m,k;function ows(){while(i<n&&(v.charAt(i)===' '||v.charAt(i)==='\\t'))i++;}while(i<n){ows();if(i>=n)break;if(v.charAt(i)===','){i++;continue;}s=i;while(i<n&&T.test(v.charAt(i)))i++;if(i===s)return true;m=v.slice(s,i).toLowerCase();ows();if(i<n&&v.charAt(i)==='='){i++;ows();if(i>=n)return true;if(v.charAt(i)==='"'){i++;k=false;while(i<n){c=v.charAt(i);if(c==='\\\\'){if(i+1>=n)return true;i+=2;}else{i++;if(c==='"'){k=true;break;}}}if(!k)return true;}else{s=i;while(i<n&&T.test(v.charAt(i)))i++;if(i===s)return true;}ows();}if(i<n&&v.charAt(i)!==',')return true;if(m==='no-transform')return true;if(i<n)i++;}return false;}
function eligible(r){
if(r.method!=='GET'||typeof r.uri!=='string'||!own(P,r.uri))return false;
if(!none(r.querystring)||!none(r.cookies))return false;
var h=r.headers;if(h==null||typeof h!=='object')return false;
for(var i=0;i<H.length;i++){if(own(h,H[i]))return false;}
if(noTransform(val(h,'cache-control')))return false;
${isExtended ? `return true;
}
${variantCode({ observeAgents, markdownByAccept, agents: policy.agents })}` : `var ua=val(h,'user-agent');return ua.length>0&&R.test(ua);
}`}
function handler(event){
var r=null,v='origin';
try{r=event.request;}catch(e){r=null;}
if(r==null||typeof r!=='object')r={};
try{if(r.headers==null||typeof r.headers!=='object')r.headers={};}catch(e){}
try{${isExtended ? "v=variant(r);" : "if(eligible(r))v='reader';"}}catch(e){v='origin';}
try{r.headers[V]={value:v};}catch(e){return r;}
if(${isExtended ? "v!=='origin'" : "v==='reader'"}){try{cf.selectRequestOriginById(O);}catch(e){r.headers[V]={value:'origin'};}}
return r;
}
`;

  const bytes = Buffer.byteLength(code, "utf8");
  if (bytes > MAX_CLOUDFRONT_FUNCTION_BYTES) {
    throw new RangeError(`generated CloudFront Function is ${bytes} bytes, over the ${MAX_CLOUDFRONT_FUNCTION_BYTES}-byte limit`);
  }
  return code;
}

// ---------------------------------------------------------------------------
// VM runner (tests and local harnesses)
// ---------------------------------------------------------------------------

/**
 * Compile the generated code string in an isolated node:vm context (no
 * require, process, Buffer or Node globals) and return `(event, cf) => result`.
 * The `cloudfront` import is replaced by the injected `cf` for each call.
 * @param {string} code
 */
export function compileCloudFrontViewerRequest(code) {
  if (typeof code !== "string") throw new TypeError("code must be a string");
  if (!code.startsWith(CF_IMPORT + "\n")) throw new SyntaxError(`code must start with: ${CF_IMPORT}`);
  const bytes = Buffer.byteLength(code, "utf8");
  if (bytes > MAX_CLOUDFRONT_FUNCTION_BYTES) throw new RangeError(`code is ${bytes} bytes, over ${MAX_CLOUDFRONT_FUNCTION_BYTES}`);
  const body = code.slice(CF_IMPORT.length + 1);
  if (/(^|[^\w$.])import\s*[\s{(*'"]/.test(body)) throw new SyntaxError("only the 'cloudfront' import is allowed");
  if (/(^|[^\w$.])require\s*\(/.test(body)) throw new SyntaxError("require() is not available in cloudfront-js-2.0");
  if (/(^|[^\w$.])export\b/.test(body)) throw new SyntaxError("CloudFront Functions do not export handler");
  if (!/(^|\n)function handler\(event\)\s*\{/.test(body)) throw new SyntaxError("code must define function handler(event)");

  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const factory = new vm.Script(`(function(cf){"use strict";\n${body}\nreturn handler;})`, {
    filename: "cloudfront-viewer-request.generated.js",
  }).runInContext(context, { timeout: 1000 });

  return function run(event, cf) {
    return factory(cf)(event);
  };
}

/** Generated + compiled default router (convenience for harnesses). */
export function createDefaultViewerRequestRouter(options) {
  return compileCloudFrontViewerRequest(generateCloudFrontViewerRequestCode(options));
}
