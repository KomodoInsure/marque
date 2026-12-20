// A tiny shared HTTP cache, just enough to catch cache poisoning in tests.
// Stores only explicitly public, storable responses; keys by URL plus Vary'd request headers.

function directives(value) {
  return new Set((value || "").toLowerCase().split(",").map((d) => d.trim().split("=")[0]).filter(Boolean));
}

// Could a shared cache keep this response and hand it to someone else?
export function isSharedCacheable(response) {
  const cc = directives(response.headers.get("cache-control"));
  return cc.has("public") && !cc.has("private") && !cc.has("no-store") &&
    !response.headers.has("set-cookie") && (response.headers.get("vary") || "").trim() !== "*";
}

function varyNames(headers) {
  return (headers.get("vary") || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
}

export function createSharedCache(upstream) {
  const entries = new Map(); // url -> [{ vary: {name: value}, status, headers, body }]
  const stats = { hits: 0, misses: 0, stores: 0 };

  const replay = (entry) => new Response(entry.body, { status: entry.status, headers: entry.headers });

  async function fetch(request) {
    if (request.method !== "GET") return upstream(request);
    const list = entries.get(request.url) || [];
    const hit = list.find((e) => Object.entries(e.vary).every(([name, value]) => (request.headers.get(name) ?? "") === value));
    if (hit) {
      stats.hits++;
      return replay(hit);
    }
    stats.misses++;
    const response = await upstream(request);
    if (!isSharedCacheable(response)) return response;
    const entry = {
      vary: Object.fromEntries(varyNames(response.headers).map((name) => [name, request.headers.get(name) ?? ""])),
      status: response.status,
      headers: [...response.headers],
      body: response.body ? new Uint8Array(await response.arrayBuffer()) : null,
    };
    entries.set(request.url, [...list, entry]);
    stats.stores++;
    return replay(entry);
  }

  // Snapshot of what the cache would serve for a URL, for poisoning checks.
  function stored(url) {
    return (entries.get(url) || []).map((e) => ({
      status: e.status,
      headers: new Headers(e.headers),
      text: e.body ? new TextDecoder().decode(e.body) : "",
    }));
  }

  return { fetch, stored, stats };
}
