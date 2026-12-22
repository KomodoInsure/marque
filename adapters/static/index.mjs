// Marque static adapter: build-time variants for prebuilt public pages.
//
// The HTML transform and every eligibility rule come from core/index.mjs. This
// file only decides which files to write, which to prune, and which file a
// request should be served, and optionally reports what it served (analytics/;
// request time only, never during a build). Node 22+, no dependencies, no network.
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createAnalyticsCollector } from "../../analytics/index.mjs";
import { isReader, optimize, optimizeHtml, shouldOptimize } from "../../core/index.mjs";

export const DEFAULT_OUT_DIR = "_marque";

// Static server rules can't parse Cache-Control directives, so the snippets fall
// back on any request Cache-Control. selectVariant does the same so that it stays
// the executable spec for nginx.conf and Caddyfile.
export const COARSE_HEADERS = Object.freeze(["cache-control"]);

// Conditional requests revalidate a copy the client already holds. A variant has
// no validators (no ETag, no Last-Modified), so the only copy a conditional can
// refer to is the original: let the original page answer it. Real nginx and
// Caddy otherwise answer `If-None-Match: *` with 304 and `If-Match` with 412
// against the variant file.
export const CONDITIONAL_HEADERS = Object.freeze([
  "if-match",
  "if-none-match",
  "if-modified-since",
  "if-unmodified-since",
]);

const VARIANT_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "private, no-store",
  vary: "Accept-Encoding, User-Agent",
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
});

// Synthetic request used only to ask core whether a fetched page may be rewritten.
const PROBE_UA = "Claude-User/1.0 (marque-static-build)";
const BUILD_UA = "Marque-Static-Build/1.0";
const PROBE_ORIGIN = "https://marque.invalid";

/**
 * True for an exact, absolute URL path that may be enrolled: no query, fragment,
 * dot segments, backslashes, control characters or the reserved variant prefix.
 * @param {unknown} p
 */
export function isEnrollablePath(p) {
  if (typeof p !== "string" || !p.startsWith("/") || p.length > 1024) return false;
  if (/[?#\\\u0000-\u001f\u007f]/.test(p) || p.includes("//")) return false;
  const segments = p.split("/").slice(1);
  if (segments.some(s => s === "." || s === "..")) return false;
  if (p !== "/" && p.endsWith("/")) return false;
  // Case-insensitive: on macOS/Windows filesystems /_MARQUE/ is the same folder.
  if (segments[0].toLowerCase() === DEFAULT_OUT_DIR) return false;
  return true;
}

/** "/pricing" -> "/_marque/pricing/index.html"; "/" -> "/_marque/index.html". */
export function variantPath(p, outDir = DEFAULT_OUT_DIR) {
  return p === "/" ? `/${outDir}/index.html` : `/${outDir}${p}/index.html`;
}

/**
 * Which prebuilt file to serve for this request, or null for the original page.
 * core.shouldOptimize owns method, exact path, query, unsafe headers (including
 * the framework/RSC headers), no-transform and the reader user-agent; this adds
 * the coarse Cache-Control and conditional-request rules the server snippets
 * use. Never throws.
 * @param {Request} request
 * @param {string[]} paths
 * @returns {string | null}
 */
export function selectVariant(request, paths) {
  try {
    if (!shouldOptimize(request, paths)) return null;
    const headers = request.headers;
    if (COARSE_HEADERS.some(h => headers.has(h))) return null;
    if (CONDITIONAL_HEADERS.some(h => headers.has(h))) return null;
    const { pathname } = new URL(request.url);
    if (!isEnrollablePath(pathname)) return null;
    return variantPath(pathname);
  } catch {
    return null;
  }
}

/** The response a server sends for a prebuilt variant. */
export function variantResponse(html, method = "GET") {
  return new Response(method === "HEAD" ? null : html, { status: 200, headers: VARIANT_HEADERS });
}

function isResponseLike(value) {
  return value != null && typeof value === "object" && typeof value.status === "number" && value.headers != null;
}

/**
 * Turn whatever `read` produced into optimized HTML, or throw with a reason.
 * - string: a prebuilt file's contents. It must be non-empty and core must be
 *   able to rewrite it (optimizeHtml returns the input unchanged when it can't).
 * - Response: a page fetched at build time. core.optimize applies the full
 *   response policy (200, text/html, public, no Set-Cookie...) and must rewrite it.
 * - null/undefined: missing.
 */
async function toVariant(p, source) {
  if (source == null) throw new Error("source page is missing");
  if (typeof source === "string") {
    if (source.length === 0) throw new Error("source page is empty");
    const out = optimizeHtml(source);
    if (typeof out !== "string" || out.length === 0 || out === source) {
      throw new Error("core could not optimize this page (unsupported or nothing to remove)");
    }
    return out;
  }
  if (isResponseLike(source)) {
    if (source.status !== 200) {
      source.body?.cancel?.().catch(() => {});
      throw new Error(`source responded ${source.status}, not 200`);
    }
    const probe = new Request(PROBE_ORIGIN + p, { headers: { "user-agent": PROBE_UA } });
    const result = await optimize(probe, source, [p]);
    if (result === source) {
      source.body?.cancel?.().catch(() => {});
      throw new Error("source response is not eligible (needs public text/html without Set-Cookie) or could not be optimized");
    }
    const out = await result.text();
    if (out.length === 0) throw new Error("optimized page is empty");
    return out;
  }
  throw new Error("read() must return a string, a Response or null");
}

/**
 * Generate variants and prune every variant that must not be served any more.
 *
 * @param {object} options
 * @param {string[]} options.paths exact enrolled paths
 * @param {(path: string) => Promise<string | Response | null | undefined>} options.read
 * @param {(path: string, html: string) => unknown} [options.write]
 * @param {(path: string) => unknown} [options.remove] delete the variant for a path; must not throw for a missing one
 * @param {() => Iterable<string> | Promise<Iterable<string>>} [options.listExisting] paths that currently have a variant
 * @returns {Promise<{ variants: Map<string, string>, generated: string[], pruned: string[], errors: { path: string, reason: string }[] }>}
 */
export async function buildVariants({ read, write, remove, listExisting, paths }) {
  if (typeof read !== "function") throw new TypeError("buildVariants: read is required");
  if (!Array.isArray(paths)) throw new TypeError("buildVariants: paths must be an array");

  const variants = new Map();
  const generated = [];
  const pruned = [];
  const errors = [];
  const removed = new Set();

  const drop = async (p, why) => {
    if (!remove || removed.has(p)) return;
    try {
      await remove(p);
      removed.add(p);
      if (why === "prune") pruned.push(p);
    } catch (error) {
      errors.push({ path: p, reason: `could not remove stale variant: ${error?.message ?? error}` });
    }
  };

  const seen = new Set();
  for (const p of paths) {
    if (!isEnrollablePath(p)) {
      errors.push({ path: String(p), reason: "not an exact enrollable path" });
      continue;
    }
    if (seen.has(p)) continue;
    seen.add(p);

    let html;
    try {
      html = await toVariant(p, await read(p));
    } catch (error) {
      errors.push({ path: p, reason: error?.message ?? String(error) });
      await drop(p, "failed"); // never leave the previous build's variant behind
      continue;
    }
    try {
      if (write) await write(p, html);
    } catch (error) {
      errors.push({ path: p, reason: `could not write variant: ${error?.message ?? error}` });
      await drop(p, "failed");
      continue;
    }
    variants.set(p, html);
    generated.push(p);
  }

  if (listExisting) {
    let existing = [];
    try {
      existing = [...(await listExisting())];
    } catch (error) {
      errors.push({ path: "*", reason: `could not list existing variants: ${error?.message ?? error}` });
    }
    for (const p of existing) if (!variants.has(p)) await drop(p, "prune");
  }

  return { variants, generated, pruned, errors };
}

// ---------------------------------------------------------------------------
// Filesystem implementation

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function isFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

function sourceCandidates(distDir, p) {
  if (p === "/") return [path.join(distDir, "index.html")];
  const rel = p.slice(1).split("/");
  return [path.join(distDir, ...rel, "index.html"), path.join(distDir, ...rel) + ".html"];
}

/** Original file for an enrolled path, or null. */
export async function findSource(distDir, p) {
  for (const file of sourceCandidates(distDir, p)) if (await isFile(file)) return file;
  return null;
}

function variantFile(distDir, outDir, p) {
  return path.join(distDir, ...variantPath(p, outDir).slice(1).split("/"));
}

async function walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walk(full)));
    else files.push(full);
  }
  return files;
}

// Remove empty directories bottom-up, including outRoot itself.
async function pruneEmptyDirs(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) if (e.isDirectory()) await pruneEmptyDirs(path.join(dir, e.name));
  try {
    await rmdir(dir);
  } catch {
    // not empty
  }
}

/**
 * Build `<distDir>/<outDir>/<path>/index.html` for each enrolled path from
 * `<distDir>/<path>/index.html` or `<distDir>/<path>.html`.
 * Writes are atomic (temp file + rename). Variants for removed paths, missing
 * sources and failed builds are deleted, as are stray files and empty folders
 * under outDir, so nothing stale is left to serve.
 * @param {{ distDir: string, outDir?: string, paths: string[] }} options
 */
export async function generateStaticDir({ distDir, outDir = DEFAULT_OUT_DIR, paths }) {
  if (typeof distDir !== "string" || distDir === "") throw new TypeError("generateStaticDir: distDir is required");
  if (typeof outDir !== "string" || !/^[A-Za-z0-9._-]+$/.test(outDir) || outDir === "." || outDir === "..") {
    throw new TypeError("generateStaticDir: outDir must be a single folder name inside distDir");
  }
  const dist = path.resolve(distDir);
  if (!(await stat(dist).then(s => s.isDirectory(), () => false))) {
    throw new Error(`generateStaticDir: ${dist} is not a directory`);
  }
  const outRoot = path.join(dist, outDir);
  const tmpTag = `.marque-tmp-${process.pid}-${Date.now()}`;

  const fileFor = p => {
    const file = variantFile(dist, outDir, p);
    if (!inside(outRoot, file)) throw new Error(`variant for ${p} escapes ${outRoot}`);
    return file;
  };

  const result = await buildVariants({
    paths,
    async read(p) {
      const file = await findSource(dist, p);
      if (!file) return null;
      if (!inside(dist, file) || inside(outRoot, file)) throw new Error(`source must be inside distDir and outside ${outDir}/`);
      const bytes = await readFile(file);
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error(`${path.relative(dist, file)} is not valid UTF-8`);
      }
    },
    async write(p, html) {
      const file = fileFor(p);
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = file + tmpTag;
      try {
        await writeFile(tmp, html, "utf8");
        await rename(tmp, file);
      } catch (error) {
        await rm(tmp, { force: true });
        throw error;
      }
    },
    async remove(p) {
      await rm(fileFor(p), { force: true });
    },
    async listExisting() {
      const found = [];
      for (const file of await walk(outRoot)) {
        const rel = path.relative(outRoot, file).split(path.sep);
        if (rel.at(-1) !== "index.html") continue;
        found.push("/" + rel.slice(0, -1).join("/"));
      }
      return found;
    },
  });

  // Anything left in outDir that is not a current variant is stale by definition:
  // temp files from an interrupted build, hand-copied files, renamed outputs.
  const keep = new Set([...result.variants.keys()].map(fileFor));
  for (const file of await walk(outRoot)) {
    if (keep.has(file)) continue;
    await rm(file, { force: true });
    const rel = path.relative(outRoot, file).split(path.sep);
    const p = rel.at(-1) === "index.html" ? "/" + rel.slice(0, -1).join("/") : null;
    if (p && !result.pruned.includes(p)) result.pruned.push(p);
  }
  await pruneEmptyDirs(outRoot);

  return {
    distDir: dist,
    outDir: outRoot,
    generated: result.generated,
    pruned: result.pruned,
    errors: result.errors,
    files: Object.fromEntries([...result.variants.keys()].map(p => [p, fileFor(p)])),
  };
}

// ---------------------------------------------------------------------------
// Request handling

/**
 * A collector for the `analytics` option, or null when it is off. Off by
 * default: pass a function to receive each event, or createAnalyticsCollector()
 * options. A configured path that can never have a variant (isEnrollablePath) is
 * not an enrolled page, so it is not counted.
 */
function createCollector(analytics, paths) {
  const options = typeof analytics === "function" ? { onEvent: analytics } : analytics;
  if (options === null || typeof options !== "object") return null;
  const enrollable = Array.isArray(paths) ? paths.filter(isEnrollablePath) : [];
  return createAnalyticsCollector({ ...options, paths: enrollable, adapter: "static" });
}

/**
 * Record an original page. When selectVariant accepted the request, only the
 * variant itself was missing or unreadable. Otherwise core names the reason, and
 * the fallback covers COARSE_HEADERS and CONDITIONAL_HEADERS.
 */
function recordOriginal(tracker, response, request, paths, selected) {
  if (selected) tracker?.recordResponse(response, { rewritten: false, reason: "variant_unavailable" });
  else tracker?.recordBypassResponse(response, request, paths, { fallbackReason: "request_bypass" });
}

const recordVariant = (tracker, response) => tracker?.recordResponse(response, { rewritten: true, reason: "prebuilt" });

function buildRequest(origin, p) {
  return new Request(origin + p, {
    method: "GET",
    headers: { "user-agent": BUILD_UA, accept: "text/html" },
  });
}

/**
 * The adapter test hook. Builds every variant from `upstream` before the first
 * request, keeps only the ones that pass core's checks, then serves a variant
 * only to a request selectVariant accepts. Everything else, and anything that
 * goes wrong, goes to `upstream` unchanged.
 * @param {{ paths: string[], upstream: (request: Request) => Promise<Response>, origin?: string, analytics?: ((event: object) => unknown) | object | null | false }} options
 * @returns {Promise<(request: Request) => Promise<Response>>}
 */
export async function createHandleRequest({ paths, upstream, origin = PROBE_ORIGIN, analytics }) {
  if (typeof upstream !== "function") throw new TypeError("createHandleRequest: upstream is required");
  const base = String(origin).replace(/\/+$/, "");
  const { variants, errors } = await buildVariants({
    paths,
    read: p => upstream(buildRequest(base, p)),
  });
  // Every configured path, not only the built ones: a page whose build failed is still counted.
  // Created after the build, so nothing above can emit an event.
  const configured = [...paths];
  const collector = createCollector(analytics, configured);

  async function handleRequest(request) {
    const tracker = collector ? collector.startRequest(request) : null;
    const selected = selectVariant(request, configured) !== null; // implies a parseable URL
    const html = selected ? variants.get(new URL(request.url).pathname) : undefined;
    if (typeof html === "string") {
      const response = variantResponse(html, request.method);
      recordVariant(tracker, response);
      return response;
    }
    let response;
    try {
      response = await upstream(request);
    } catch (error) {
      tracker?.recordError(error);
      throw error;
    }
    recordOriginal(tracker, response, request, configured, selected);
    return response;
  }
  handleRequest.errors = errors;
  handleRequest.variants = variants;
  return handleRequest;
}

const CONTENT_TYPE = "text/html; charset=utf-8";

/**
 * Serve a static dist folder the way nginx.conf and Caddyfile do: the variant
 * when selectVariant matches and the file exists, otherwise the original page.
 * A reference for node:http servers and for tests. HTML pages only.
 * @param {{ distDir: string, outDir?: string, paths: string[], analytics?: ((event: object) => unknown) | object | null | false }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createDirHandler({ distDir, outDir = DEFAULT_OUT_DIR, paths, analytics }) {
  const dist = path.resolve(distDir);
  const outRoot = path.join(dist, outDir);
  const collector = createCollector(analytics, paths);
  return async function handleRequest(request) {
    const { pathname } = new URL(request.url);
    // Case-insensitive, like the snippets: on macOS/Windows filesystems
    // /_MARQUE/pricing would otherwise reach the variant file.
    const lower = pathname.toLowerCase();
    const reserved = `/${outDir.toLowerCase()}`;
    if (lower === reserved || lower.startsWith(`${reserved}/`)) {
      return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const tracker = collector ? collector.startRequest(request) : null;
    const selected = selectVariant(request, paths) !== null;
    if (selected) {
      const file = variantFile(dist, outDir, pathname);
      if (inside(outRoot, file) && (await isFile(file))) {
        try {
          const response = variantResponse(await readFile(file, "utf8"), request.method);
          recordVariant(tracker, response);
          return response;
        } catch {
          // fall through to the original page
        }
      }
    }
    const source = isEnrollablePath(pathname) ? await findSource(dist, pathname) : null;
    if (!source || inside(outRoot, source)) {
      const missing = new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      tracker?.recordResponse(missing);
      return missing;
    }
    let body;
    try {
      body = await readFile(source);
    } catch (error) {
      tracker?.recordError(error, { reason: "adapter_error" });
      throw error;
    }
    const response = new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers: { "content-type": CONTENT_TYPE, "cache-control": "public, max-age=300" },
    });
    recordOriginal(tracker, response, request, paths, selected);
    return response;
  };
}

export { isReader };
