// Marque AWS Layer 1: CloudFront Functions (`cloudfront-js-2.0`) viewer-request
// code generator, plus a node:vm runner that executes the generated code string
// for tests.
//
// The reader regex and the unsafe-request-header policy are NOT defined here.
// They are read from core at module load and inlined into the generated
// function, so CloudFront and core cannot drift.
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

/** The only two values the function ever writes. */
export const VARIANTS = Object.freeze({ READER: "reader", ORIGIN: "origin" });

/** Loop guard set by Lambda on its upstream fetch; forces the default origin. */
export const LOOP_HEADER = "x-marque-origin-fetch";

/**
 * A generated copy has no validators of its own, so only the site can answer a
 * conditional request with 304 or 412. AWS only: core does not refuse these.
 */
export const CONDITIONAL_REQUEST_HEADERS = Object.freeze([
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
]);

/** Exact, case-sensitive enrolled public paths (Kestrel sample site). */
export const DEFAULT_PUBLIC_PATHS = Object.freeze(["/pricing", "/guides/migration"]);

/** Distribution origin ID of the Lambda Function URL origin. */
export const DEFAULT_LAMBDA_ORIGIN_ID = "marque-reader-lambda";

/**
 * Viewer headers the Lambda origin may receive (Origin Request Policy
 * HeadersConfig whitelist). Never `host`; no cookies.
 */
export const LAMBDA_ORIGIN_REQUEST_HEADERS = Object.freeze(["user-agent", "accept", "accept-language", VARIANT_HEADER]);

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

let cachedPolicy = null;

/**
 * Read the routing policy from core/index.mjs (the only source). Throws if core
 * does not provide it; there is no fallback regex or header list.
 * @returns {{ readerSource: string, readerFlags: string, unsafeRequestHeaders: readonly string[], isReader: Function, provenance: { reader: string, headers: string } }}
 */
export function loadCoreRoutingPolicy() {
  if (cachedPolicy) return cachedPolicy;

  const { READER_PATTERN_SOURCE, READER_PATTERN_FLAGS = "", UNSAFE_REQUEST_HEADERS, isReader } = core;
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

  cachedPolicy = Object.freeze({
    readerSource: READER_PATTERN_SOURCE,
    readerFlags: READER_PATTERN_FLAGS,
    unsafeRequestHeaders: Object.freeze([...UNSAFE_REQUEST_HEADERS]),
    isReader,
    provenance: Object.freeze({ reader: "core/index.mjs READER_PATTERN_SOURCE", headers: "core/index.mjs UNSAFE_REQUEST_HEADERS" }),
  });
  return cachedPolicy;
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

/**
 * Generate the production `cloudfront-js-2.0` viewer-request function.
 *
 * @param {object} [options]
 * @param {readonly string[]} [options.publicPaths]
 * @param {string} [options.lambdaOriginId]
 *
 * Routing uses only `cf.selectRequestOriginById(lambdaOriginId)`, which
 * inherits the distribution's Lambda origin and its OAC configuration.
 * @returns {string} JavaScript source, `Buffer.byteLength(code) <= 10240`
 */
export function generateCloudFrontViewerRequestCode({
  publicPaths = DEFAULT_PUBLIC_PATHS,
  lambdaOriginId = DEFAULT_LAMBDA_ORIGIN_ID,
} = {}) {
  validatePublicPaths(publicPaths);
  if (typeof lambdaOriginId !== "string" || lambdaOriginId.trim().length === 0) throw new TypeError("lambdaOriginId must be a non-empty string");

  const policy = loadCoreRoutingPolicy();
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
var ua=val(h,'user-agent');return ua.length>0&&R.test(ua);
}
function handler(event){
var r=null,v='origin';
try{r=event.request;}catch(e){r=null;}
if(r==null||typeof r!=='object')r={};
try{if(r.headers==null||typeof r.headers!=='object')r.headers={};}catch(e){}
try{if(eligible(r))v='reader';}catch(e){v='origin';}
try{r.headers[V]={value:v};}catch(e){return r;}
if(v==='reader'){try{cf.selectRequestOriginById(O);}catch(e){r.headers[V]={value:'origin'};}}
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
