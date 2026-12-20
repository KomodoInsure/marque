// Only include public routes whose facts and links work with JavaScript disabled.
const pages = new Set(["/pricing", "/guides/migration"]);
const reader = /(?:^|[\s(;])(?:ChatGPT-User|Claude-User|Perplexity-User)(?=\/|[\s;)]|$)/i;
const remove = { element(node) { node.remove(); } };
const compact = new HTMLRewriter()
  .on('script:not([type="application/ld+json" i])', remove)
  .on('style, link[rel~="stylesheet" i], link[rel~="preload" i], link[rel~="modulepreload" i]', remove)
  .onDocument({ comments(node) { node.remove(); } });

export function forReader(request, page) {
  const url = new URL(request.url);
  const input = request.headers;
  const output = page.headers;
  const policy = output.get("cache-control") || "";
  if (
    request.method !== "GET" || !pages.has(url.pathname) || url.search ||
    ["cookie", "authorization", "range", "poppy-session"].some(h => input.has(h)) ||
    page.status !== 200 || !/^text\/html(?:;|$)/i.test(output.get("content-type") || "") ||
    output.has("set-cookie") || output.has("signature") ||
    !/(?:^|,)\s*public\s*(?:,|$)/i.test(policy) || /\b(private|no-store|no-transform)\b/i.test(policy) ||
    /\bno-transform\b/i.test(input.get("cache-control") || "")
  ) return page;

  // A user-agent is a format hint only. Always start with the site's own response.
  if (!reader.test(input.get("user-agent") || "")) return page;
  const result = compact.transform(page);
  const headers = result.headers;
  for (const name of [
    "content-length", "content-encoding", "etag", "last-modified", "accept-ranges",
    "content-md5", "digest", "content-digest", "repr-digest",
    "cdn-cache-control", "cloudflare-cdn-cache-control", "surrogate-control",
  ]) headers.delete(name);
  headers.set("cache-control", "private, no-store");
  headers.append("vary", "User-Agent");
  return result;
}

export default {
  async fetch(request) {
    return forReader(request, await fetch(request));
  },
};
