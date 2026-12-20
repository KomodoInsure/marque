// Declarative expectations for the Kestrel sample site. The harness reads these;
// nothing here runs on its own. Every adapter must satisfy the same table.

export const USER_AGENTS = {
  // User-initiated retrieval: a person asked an assistant to read this page now.
  readers: {
    "ChatGPT-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
    "Claude-User": "Claude-User/1.0 (+https://www.anthropic.com/claude-user)",
    "Perplexity-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
  },
  browsers: {
    Chrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Safari: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    Firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  },
  searchCrawlers: {
    "OAI-SearchBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
    Googlebot: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  },
  trainingBots: {
    GPTBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot",
    ClaudeBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
    PerplexityBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
    CCBot: "CCBot/2.0 (https://commoncrawl.org/faq/)",
    "Google-Extended": "Mozilla/5.0 (compatible; Google-Extended)",
  },
  ambiguous: {
    "NotChatGPT-User": "NotChatGPT-User/1.0",
    "Claude-UserPreview": "Mozilla/5.0 (compatible; Claude-UserPreview/1.0)",
    empty: "",
  },
};

// Everything that must never be treated as a reader.
export const NON_READER_USER_AGENTS = {
  ...USER_AGENTS.browsers,
  ...USER_AGENTS.searchCrawlers,
  ...USER_AGENTS.trainingBots,
  ...USER_AGENTS.ambiguous,
};

// What a reader must still see after optimization, page by page.
export const ENROLLED_PAGES = {
  "/pricing": {
    title: "<title>Kestrel pricing: Free, Starter and Team plans</title>",
    canonical: '<link rel="canonical" href="https://kestrel.example/pricing">',
    facts: [
      "<td>Free</td><td>$0/mo</td>",
      "<td>Starter</td><td>$19/seat/mo</td>",
      "<td>Team</td><td>$49/seat/mo</td>",
      "Up to 3 seats", "1,000 records", "Up to 25 seats", "50,000 records",
    ],
    planLimits: ["Plan limit: SSO and audit logs are available on Team and above only."],
    links: ['<a href="/guides/migration">migration guide</a>'],
    tableRows: 4,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "Product",
      name: "Kestrel",
      url: "https://kestrel.example/pricing",
      offers: [
        { "@type": "Offer", name: "Free", price: "0", priceCurrency: "USD" },
        { "@type": "Offer", name: "Starter", price: "19", priceCurrency: "USD" },
        { "@type": "Offer", name: "Team", price: "49", priceCurrency: "USD" },
      ],
    },
    // Present at the origin, gone for readers. Includes a stale price hidden in a comment.
    bloat: [
      "/assets/site.css", "/assets/inter.woff2", "--brand", "<!--", "$15/seat/mo",
      "__KESTREL_STATE__", "/assets/kestrel-analytics.js", "dataLayer",
    ],
  },
  "/guides/migration": {
    title: "<title>Migrating to Kestrel</title>",
    canonical: '<link rel="canonical" href="https://kestrel.example/guides/migration">',
    facts: ["Export your records as CSV", "Run a bulk import", "replay missed events"],
    planLimits: [
      "Plan limit: bulk import on Starter is capped at 10,000 records per job.",
      "Plan limit: zero-downtime webhook replay requires the Team plan or above.",
    ],
    links: ['<a href="/pricing">pricing page</a>'],
    tableRows: 0,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "TechArticle",
      headline: "Migrating to Kestrel",
      url: "https://kestrel.example/guides/migration",
      publisher: { "@type": "Organization", name: "Kestrel" },
    },
    bloat: ["/assets/docs.css", "/assets/docs-search.js", "border-left", "<!--", "imports were unlimited"],
  },
};

// Headers a reader response must not carry: they describe the origin bytes, not ours.
export const STALE_HEADERS = [
  "etag", "content-length", "content-encoding", "last-modified", "accept-ranges",
  "content-md5", "digest", "content-digest", "repr-digest",
  "cdn-cache-control", "cloudflare-cdn-cache-control", "vercel-cdn-cache-control", "surrogate-control",
  "edge-control", "expires", "age", "pragma",
];

// Shared-cache lifetimes a CDN or platform may add on top of Kestrel's own headers.
// Kestrel itself sends only vercel-cdn-cache-control of these (adapters/aws mirrors its
// exact headers, so keep origin.mjs and that mirror in step); the harness adds them all
// to an origin response and checks that the reader variant drops every one
// while browsers keep them.
export const EXTRA_CACHE_HEADERS = Object.freeze({
  "vercel-cdn-cache-control": "max-age=3600",
  "cloudflare-cdn-cache-control": "max-age=3600",
  "edge-control": "cache-maxage=3600",
  expires: "Wed, 01 Dec 2027 00:00:00 GMT",
  age: "120",
  pragma: "public",
});

// Routes outside scope: byte-for-byte passthrough even for a reader.
export const EXCLUDED_ROUTES = [
  { path: "/app", why: "JavaScript shell has no facts without its script", contains: ['<div id="root"></div>', '<script type="module" src="/assets/app.js"></script>'] },
  { path: "/pricing-estimator", why: "CSS hides conflicting prices; stripping it would show them side by side", contains: [".annual-only, .legacy-tier { display: none; }", "$190/seat/yr", "Business: $99/seat/mo"] },
  { path: "/old-pricing", why: "redirect", status: 301, location: "https://kestrel.example/pricing" },
  { path: "/account", why: "private signed-in page", status: 200, cacheControl: "private, no-store", setCookie: true },
  { path: "/pricing/", why: "trailing slash is not an exact enrolled path", status: 404 },
  { path: "/PRICING", why: "path match is case-sensitive", status: 404 },
];

// Enrolled path, reader UA, but the request itself is ineligible. Every header
// here is in core's UNSAFE_REQUEST_HEADERS (or is a no-transform directive).
export const INELIGIBLE_REQUESTS = [
  // Not a plain GET of the exact path.
  { id: "query string", path: "/pricing?plan=team" },
  { id: "HEAD", path: "/pricing", method: "HEAD" },
  { id: "POST", path: "/pricing", method: "POST", body: "plan=team" },
  // Viewer credentials: the response may be personalised.
  { id: "authorization", path: "/pricing", headers: { authorization: "Bearer test-token" } },
  { id: "proxy-authorization", path: "/pricing", headers: { "proxy-authorization": "Basic cHJveHk6c2VjcmV0" } },
  { id: "cookie", path: "/pricing", headers: { cookie: "kestrel_session=abc" } },
  { id: "cf-access-jwt-assertion", path: "/pricing", headers: { "cf-access-jwt-assertion": "eyJhbGciOiJSUzI1NiJ9.e30.sig" } },
  { id: "cf-access-client-id", path: "/pricing", headers: { "cf-access-client-id": "test-client.access" } },
  // Poppy session.
  { id: "poppy-session", path: "/pricing", headers: { "poppy-session": "poppy-test" } },
  // Previews, drafts and cache or protection bypasses.
  { id: "x-preview", path: "/pricing", headers: { "x-preview": "1" } },
  { id: "x-draft-mode", path: "/pricing", headers: { "x-draft-mode": "1" } },
  { id: "x-prerender-revalidate", path: "/pricing", headers: { "x-prerender-revalidate": "test-token" } },
  { id: "x-vercel-protection-bypass", path: "/pricing", headers: { "x-vercel-protection-bypass": "test-secret" } },
  // Partial content.
  { id: "range", path: "/pricing", headers: { range: "bytes=0-99" } },
  { id: "if-range", path: "/pricing", headers: { "if-range": '"pricing-v3"' } },
  // The client asked for the bytes unchanged.
  { id: "no-transform", path: "/pricing", headers: { "cache-control": "no-transform" } },
  // Malformed: the unclosed quote may swallow a later no-transform, so core fails closed.
  { id: 'malformed Cache-Control (unclosed quote + no-transform)', path: "/pricing", headers: { "cache-control": 'ext="unclosed, no-transform' } },
  // Malformed combined header: stray quotes on both sides of no-transform. A lax
  // splitter would see a clean no-transform (or none); core's strict RFC 9111
  // parseDirectives rejects the whole header, so core fails closed.
  { id: 'malformed Cache-Control (combined stray quotes + no-transform)', path: "/pricing", headers: { "cache-control": 'a="x, no-transform, b="y' } },
];

// Framework subrequests (Next.js RSC payloads, router and segment prefetches,
// server actions, data and middleware subrequests). Core gates on all of these
// too: they are in core's UNSAFE_REQUEST_HEADERS, and the harness checks that
// core.shouldOptimize rejects each one and every adapter passes it through. The
// response check still applies as a second line (see the "RSC payload" response
// case). This list stays separate from core's so it is an independent regression
// expectation: platform routers, Vercel especially, should bypass Marque when any
// of these is present and test that against this list (lowercase names; any
// value, e.g. "1", marks the request).
export const FRAMEWORK_REQUEST_HEADERS = Object.freeze([
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-action",
  "x-nextjs-data",
  "x-middleware-subrequest",
]);

// Eligible reader request, but the origin response must not be rewritten.
// Each entry edits a copy of the /pricing origin response.
export const INELIGIBLE_RESPONSES = [
  { id: "404", status: 404 },
  { id: "not HTML", set: { "content-type": "application/json" } },
  { id: "non-UTF-8", set: { "content-type": "text/html; charset=iso-8859-1" } },
  { id: "RSC payload (text/x-component)", set: { "content-type": "text/x-component", vary: "RSC, Next-Router-State-Tree, Next-Router-Prefetch" } },
  { id: "no Cache-Control", remove: ["cache-control"] },
  { id: "Cache-Control without public", set: { "cache-control": "max-age=300" } },
  { id: "private", set: { "cache-control": "public, private" } },
  { id: "no-store", set: { "cache-control": "public, no-store" } },
  { id: "no-transform", set: { "cache-control": "public, max-age=300, no-transform" } },
  { id: "Vercel-CDN-Cache-Control: private", set: { "vercel-cdn-cache-control": "private" } },
  { id: "Edge-Control: private", set: { "edge-control": "private" } },
  { id: "Set-Cookie", set: { "set-cookie": "kestrel_ab=b; Path=/" } },
  { id: "Signature", set: { signature: 'sig1=:dGVzdA==:', "signature-input": 'sig1=("@status");keyid="k"' } },
];

// Shared HTTP cache in front of the origin, adapter in front of the cache.
// Each sequence runs against a fresh cache.
export const CACHE_SEQUENCES = [
  { path: "/pricing", visitors: ["browser", "reader", "browser", "reader"] },
  { path: "/pricing", visitors: ["reader", "browser", "reader"] },
];
