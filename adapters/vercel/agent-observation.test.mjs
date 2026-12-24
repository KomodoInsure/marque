// Agent observation and Markdown by Accept: the options, the evidence Vercel gives, the routes, and whole builds.
// Offline. What the routes and headers were before these options is written out here, not imported.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

import { createAnalyticsCollector } from "../../analytics/index.mjs";
import { AGENT_OBSERVATION_EXTRA_REASONS, validateAnalyticsEvent } from "../../analytics/schema.mjs";
import {
  AGENT_FAMILIES, AGENT_PATTERN_FLAGS, AGENT_PATTERN_SOURCE, classifyAgent, inspectAgent, isValidAgentFamily, matchIpCidr,
} from "../../core/agents.mjs";
import { prefersMarkdown } from "../../core/negotiation.mjs";
import { ORIGIN_URL } from "../../integration/site/origin.mjs";
import { PRICING_HTML } from "../../integration/site/pages.mjs";
import {
  MAX_AGENT_IP_PREFIXES_PER_FAMILY, MAX_AGENT_IP_TOTAL_PREFIXES, VERCEL_BOT_HEADERS, VERCEL_VERIFIED_BOT_ALLOWLIST, assertObservationOptions,
  createVercelAgentEvidenceGetter, normalizeAgentIpRanges, readSingleVercelClientIp, readVercelVerifiedBotMetadata,
} from "./contracts.mjs";
import * as contracts from "./contracts.mjs";
import { createHandler } from "./handler.mjs";
import * as overlayModule from "./overlay.mjs";
import {
  EDGE_BUNDLE_LIMIT_BYTES, MAX_GROUPED_PATHS, MAX_GROUPED_SRC_LENGTH, MIDDLEWARE_MAX_MISSING, MIDDLEWARE_MISSING_HEADERS, VERCEL_MAX_ROUTES,
  assertPortableBundle, createFunctionBundle, createMiddlewareRoute, createMiddlewareRoutes, createMiddlewareRoutesForPaths, groupEnrolledPaths,
  hasActiveObserveAgents, optimizeEnrolledHtml,
} from "./prebuilt-bundle.mjs";
import * as prebuiltRuntime from "./prebuilt-runtime.mjs";
import { buildConfig, buildStaticOutput, createOutputRouter, main as prebuiltMain } from "./prebuilt.mjs";
import {
  ACCEPT_MARKDOWN_VALUE, MISSING_HEADERS, OBSERVABLE_AGENT_TOKENS, OBSERVABLE_UA_VALUE, READER_TOKENS, READER_UA_VALUE, SIGNATURE_AGENT_AUTHORITIES,
  SIGNATURE_AGENT_HEADER, SIGNATURE_AGENT_VALUE, VERCEL_MAX_MISSING, VERIFIED_BOT_HEADER, VERIFIED_BOT_VALUE, buildUaValue, compileHasValue,
  conditionsMatch, isMarqueSignalCondition, marqueHeaders, marqueRewrites, matchRewrite,
} from "./rewrites.mjs";
import { main as verifyPilotMain } from "./verify-pilot.mjs";

const { buildNativeStaticOutput, main: overlayMain, overlayBuildOutput } = overlayModule;
const { MIDDLEWARE_NEXT_HEADER, createPrebuiltMiddleware } = prebuiltRuntime;

const NAME = "_marque_middleware";
const READER_UA = "Mozilla/5.0 (compatible; Claude-User/1.0; +Claude-User@anthropic.com)";
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const OBSERVED_UA = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const CUSTOM_UA_VALUE = buildUaValue([...READER_TOKENS, "GPTBot"]);
const SIGNED_BY = '"https://chatgpt.com"';

const V03_READER_UA_VALUE = String.raw`.*(?:^|[\s(;])([Cc][Hh][Aa][Tt][Gg][Pp][Tt]-[Uu][Ss][Ee][Rr]|[Cc][Ll][Aa][Uu][Dd][Ee]-[Uu][Ss][Ee][Rr]|[Pp][Ee][Rr][Pp][Ll][Ee][Xx][Ii][Tt][Yy]-[Uu][Ss][Ee][Rr])(?:[/\s;)]|$).*`;
const V03_MISSING = [
  "x-marque-bypass", "cookie", "authorization", "proxy-authorization", "poppy-session", "x-vercel-protection-bypass",
  "x-vercel-set-bypass-cookie", "x-prerender-revalidate", "x-draft-mode", "x-preview", "x-preview-token", "rsc",
  "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch", "next-action",
];
const header = (key, value) => ({ type: "header", key, ...(value !== undefined && { value }) });
const UA = header("user-agent", V03_READER_UA_VALUE);
const WIDE = header("user-agent", OBSERVABLE_UA_VALUE);
const ACCEPT = header("accept", ACCEPT_MARKDOWN_VALUE);
const SIGNATURE = header("signature-agent", SIGNATURE_AGENT_VALUE);
const VERIFIED = header("x-vercel-verified-bot", "true");
const SIGNAL_KEYS = ["user-agent", "accept", "signature-agent", "x-vercel-verified-bot"];

const BOOLS = [false, true];
const ALL_ON = Object.freeze({ observeAgents: true, markdownByAccept: true, trustVercelVerifiedBot: true });
/** Every combination of the three routing options, with the default user-agent value and with a caller's own. */
const ROUTE_OPTIONS = BOOLS.flatMap((observeAgents) => BOOLS.flatMap((markdownByAccept) => BOOLS.flatMap((trustVercelVerifiedBot) =>
  [undefined, CUSTOM_UA_VALUE].map((observableUaValue) => ({ observeAgents, markdownByAccept, trustVercelVerifiedBot, observableUaValue })))));
/** Every combination of the four signals. "Observed" is an agent that is not a reader. */
const SIGNALS = ["browser", "observed", "reader"].flatMap((ua) => BOOLS.flatMap((accept) => BOOLS.flatMap((signed) =>
  BOOLS.map((verified) => ({ ua, accept, signed, verified })))));
const headersOf = ({ ua, accept, signed, verified }) => ({
  "user-agent": { browser: BROWSER_UA, observed: OBSERVED_UA, reader: READER_UA }[ua],
  accept: accept ? "text/markdown, text/html;q=0.5" : BROWSER_ACCEPT,
  ...(signed && { "signature-agent": SIGNED_BY }),
  ...(verified && { "x-vercel-verified-bot": "true" }),
});
const EVERY_SIGNAL = headersOf({ ua: "reader", accept: true, signed: true, verified: true });
/** Which of the four signals the options listen to and the request has, worked out without any route. */
const activeSignals = (options, { ua, accept, signed, verified }) => [
  ua === "reader" || (ua === "observed" && options.observeAgents),
  accept && (options.observeAgents || options.markdownByAccept),
  signed && options.observeAgents,
  verified && options.observeAgents && options.trustVercelVerifiedBot,
];
const request = (headers = {}, pathname = "/pricing", method = "GET") => new Request(ORIGIN_URL + pathname, { method, headers });
/** As Vercel applies a route: the path, the method, then the conditions. */
const applies = (route, sent) => route.src !== undefined && new RegExp(route.src, route.caseSensitive ? "" : "i").test(new URL(sent.url).pathname) &&
  (!route.methods || route.methods.includes(sent.method)) && conditionsMatch(route, sent);

const work = mkdtempSync(path.join(tmpdir(), "marque-observation-test-"));
after(() => rmSync(work, { recursive: true, force: true }));
let dirs = 0;
const freshDir = () => path.join(work, String(++dirs));
function writeTree(root, files) {
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
  }
  return root;
}

const NOT_EXPIRED = "2999-12-31T23:59:59Z";
const RANGES = Object.freeze({ expiresAt: NOT_EXPIRED, families: { GPTBot: ["192.0.2.0/24", "2001:db8::/32"], "Claude-User": ["198.51.100.0/24"] } });
const RANGES_SUMMARY = { expiresAt: NOT_EXPIRED, familyCount: 2, prefixCount: 3 };

/** Request headers as an object any code could pass, without what `Headers` cleans up. */
const rawRequest = (headers) => ({ headers: { get: (name) => (Object.hasOwn(headers, name) ? headers[name] : null) } });

describe("vercel observation: options", () => {
  const NAMES = ["markdown", "markdownByAccept", "observeAgents", "trustVercelVerifiedBot"];

  test("everything is off by default, and the result is frozen", () => {
    for (const options of [assertObservationOptions(), assertObservationOptions({}), assertObservationOptions({ markdown: undefined })]) {
      assert.deepEqual(options, { markdown: false, markdownByAccept: false, observeAgents: false, trustVercelVerifiedBot: false });
      assert.ok(Object.isFrozen(options));
    }
  });

  test("each option must be a boolean", () => {
    for (const name of NAMES) {
      for (const value of [null, 0, 1, "", "true", "false", {}, [], () => true, Symbol("x"), 1n, NaN]) {
        assert.throws(() => assertObservationOptions({ markdown: true, [name]: value }), { name: "TypeError", message: `marque: ${name} must be true or false` });
      }
    }
  });

  test("an option without the one it needs is off, not an error", () => {
    for (let bits = 0; bits < 16; bits++) {
      const { markdown, markdownByAccept, observeAgents, trustVercelVerifiedBot } = Object.fromEntries(NAMES.map((name, i) => [name, Boolean(bits & (1 << i))]));
      const effective = assertObservationOptions({ markdown, markdownByAccept, observeAgents, trustVercelVerifiedBot });
      assert.deepEqual(effective, { markdown, markdownByAccept: markdown && markdownByAccept, observeAgents, trustVercelVerifiedBot: observeAgents && trustVercelVerifiedBot });
      assert.ok(Object.isFrozen(effective));
    }
    assert.throws(() => assertObservationOptions({ markdown: false, markdownByAccept: "true" }), TypeError, "still checked");
    assert.throws(() => assertObservationOptions({ observeAgents: false, trustVercelVerifiedBot: 1 }), TypeError, "still checked");
  });

  test("agents are observed only where an event can say so", () => {
    for (const observeAgents of BOOLS) {
      assert.equal(hasActiveObserveAgents({ observeAgents }), false);
      assert.equal(hasActiveObserveAgents({ observeAgents, analytics: false, analyticsHttp: false, analyticsPostHog: null }), false);
      for (const analytics of [{ analytics: true }, { analyticsHttp: true }, { analyticsPostHog: { siteId: "a" } }]) {
        assert.equal(hasActiveObserveAgents({ observeAgents, ...analytics }), observeAgents);
      }
    }
  });
});

describe("vercel observation: verified-bot headers", () => {
  const VALID = { "x-vercel-verified-bot": "true", "x-vercel-bot-status": "verified", "x-vercel-bot-name": "ChatGPT-User" };
  const without = (name) => Object.fromEntries(Object.entries(VALID).filter(([key]) => key !== name));

  test("a verified bot gives its name in lowercase", () => {
    const metadata = readVercelVerifiedBotMetadata(request(VALID));
    assert.deepEqual(metadata, { verified: true, botName: "chatgpt-user" });
    assert.ok(Object.isFrozen(metadata));
  });

  test("the verified header must be there and exactly true", () => {
    assert.equal(readVercelVerifiedBotMetadata(request({})), null);
    assert.equal(readVercelVerifiedBotMetadata(request(without("x-vercel-verified-bot"))), null);
    for (const value of ["false", "TRUE", "True", "true, true", "true,true", " true", "true ", "\ttrue", "true\n", "", "1", "yes", "true\u2160", "\uff54rue", "t".repeat(17), "true".repeat(5000), true, 1, ["true"], {}]) {
      assert.equal(readVercelVerifiedBotMetadata(rawRequest({ ...VALID, "x-vercel-verified-bot": value })), null, JSON.stringify(value)?.slice(0, 40));
    }
    const repeated = new Headers(VALID);
    repeated.append("x-vercel-verified-bot", "true");
    assert.equal(readVercelVerifiedBotMetadata(request(repeated)), null, "sent twice");
  });

  test("the status must be there and exactly verified", () => {
    assert.equal(readVercelVerifiedBotMetadata(request(without("x-vercel-bot-status"))), null);
    for (const value of ["impersonation", "identified", "unknown", "", "Verified", "VERIFIED", " verified", "verified ", "verified, verified", "verified,impersonation", "verified\n", "unverified", true, {}]) {
      assert.equal(readVercelVerifiedBotMetadata(rawRequest({ ...VALID, "x-vercel-bot-status": value })), null, JSON.stringify(value));
    }
  });

  test("the name must be one short plain identifier", () => {
    assert.equal(readVercelVerifiedBotMetadata(request(without("x-vercel-bot-name"))), null);
    for (const value of ["", " ", "a b", "a,b", "chatgpt-user, claude-user", "a\tb", "a\n", "a\0", "\x7f", "-bot", ".bot", "_bot", "bot/1.0", "b\u00f6t", "\u212a-bot", "a".repeat(65), 7, null, ["bot"]]) {
      assert.equal(readVercelVerifiedBotMetadata(rawRequest({ ...VALID, "x-vercel-bot-name": value })), null, JSON.stringify(value));
    }
    for (const value of ["a", "7", "A.b_C-9", "Z".repeat(64)]) {
      assert.deepEqual(readVercelVerifiedBotMetadata(request({ ...VALID, "x-vercel-bot-name": value })), { verified: true, botName: value.toLowerCase() });
    }
  });

  test("claims, categories and signatures are never evidence, and never read", () => {
    const claims = {
      "x-vercel-claimed-bot-name": "ChatGPT-User", "x-vercel-bot-category": "ai_assistant", "signature-agent": '"https://chatgpt.com"',
      signature: "sig1=:AAAA:", "signature-input": 'sig1=("@authority");tag="web-bot-auth"', "user-agent": READER_UA,
    };
    assert.equal(readVercelVerifiedBotMetadata(request(claims)), null);
    assert.equal(readVercelVerifiedBotMetadata(request({ ...claims, ...without("x-vercel-bot-name") })), null, "a claimed name does not stand in for the name");
    const read = [];
    const watched = { headers: { get: (name) => { read.push(name); return { ...claims, ...VALID }[name] ?? null; } } };
    assert.deepEqual(readVercelVerifiedBotMetadata(watched), { verified: true, botName: "chatgpt-user" });
    assert.deepEqual([...new Set(read)].sort(), ["x-vercel-bot-name", "x-vercel-bot-status", "x-vercel-verified-bot"]);
  });

  test("nothing it is given makes it throw", () => {
    const boom = () => { throw new Error("boom"); };
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const hostile = [
      undefined, null, 0, "x", {}, { headers: null }, { headers: {} }, { headers: { get: 1 } }, { headers: { get: boom } }, { get headers() { return boom(); } }, proxy,
      { headers: { get: () => ({ toString: boom }) } }, { headers: { get: () => Symbol("x") } },
    ];
    for (const value of hostile) {
      assert.equal(readVercelVerifiedBotMetadata(value), null);
      assert.equal(createVercelAgentEvidenceGetter()(value), undefined);
      assert.equal(readSingleVercelClientIp(value), null);
    }
  });

  test("every listed bot is evidence core accepts, of exactly one family", () => {
    const getEvidence = createVercelAgentEvidenceGetter();
    assert.ok(Object.isFrozen(VERCEL_VERIFIED_BOT_ALLOWLIST));
    assert.deepEqual(new Set(Object.values(VERCEL_VERIFIED_BOT_ALLOWLIST)), new Set(AGENT_FAMILIES), "no family is left out");
    for (const [name, family] of Object.entries(VERCEL_VERIFIED_BOT_ALLOWLIST)) {
      assert.match(name, /^[a-z0-9][a-z0-9._-]{0,63}$/);
      assert.ok(isValidAgentFamily(family), family);
      for (const sentName of [name, name.toUpperCase()]) {
        const sent = request({ ...VALID, "x-vercel-bot-name": sentName });
        const evidence = getEvidence(sent);
        assert.deepEqual(evidence, { host: { verified: true, family } });
        assert.ok(Object.isFrozen(evidence) && Object.isFrozen(evidence.host));
        const agent = classifyAgent(sent, evidence);
        assert.deepEqual([agent.family, agent.verification], [family, "verified"]);
        assert.equal(classifyAgent(sent).family, null, "the headers alone name nobody");
      }
    }
  });

  test("anything else is no evidence, not a verified bot without a name", () => {
    const getEvidence = createVercelAgentEvidenceGetter();
    for (const name of ["some-other-bot", "constructor", "toString", "hasOwnProperty", "__proto__", "chatgpt-user-2", "chatgpt user", ""]) {
      assert.equal(getEvidence(rawRequest({ ...VALID, "x-vercel-bot-name": name })), undefined, name);
    }
    assert.equal(getEvidence(request({ ...VALID, "x-vercel-bot-status": "impersonation" })), undefined);
    for (const name of Object.keys(VALID)) assert.equal(getEvidence(request({ ...without(name), "x-vercel-claimed-bot-name": "ChatGPT-User", "signature-agent": SIGNED_BY })), undefined, name);
  });
});

describe("vercel observation: has values", () => {
  test("READER_UA_VALUE is as it was, and buildUaValue keeps its boundaries", () => {
    assert.equal(READER_UA_VALUE, V03_READER_UA_VALUE);
    const observable = compileHasValue(CUSTOM_UA_VALUE);
    assert.equal(observable.flags, "");
    for (const ua of [READER_UA, OBSERVED_UA, "gptbot", "GPTBOT/1.0", "x;GPTBot)", "(chatgpt-user)"]) assert.ok(observable.test(ua), ua);
    for (const ua of [BROWSER_UA, "NotGPTBot/1.0", "GPTBot-beta", "GPTBots/1", "x-GPTBot", ""]) assert.ok(!observable.test(ua), ua);
    const dotted = compileHasValue(buildUaValue(["a.b"]));
    assert.ok(dotted.test("A.B/1") && !dotted.test("axb/1"), "a dot is only a dot");
    for (const tokens of [undefined, [], "GPTBot", [""], ["a b"], ["a|b"], ["(x)"], [1]]) assert.throws(() => buildUaValue(tokens), TypeError);
  });

  test("OBSERVABLE_UA_VALUE matches exactly the agents core's own pattern does", () => {
    assert.equal(AGENT_FAMILIES.length, 27);
    assert.deepEqual([...OBSERVABLE_AGENT_TOKENS].sort(), [...AGENT_FAMILIES, "Google-NotebookLM"].sort());
    assert.ok(OBSERVABLE_UA_VALUE.length <= 4096 && SIGNATURE_AGENT_VALUE.length <= 4096, "Vercel's limit on a has value");
    const observable = compileHasValue(OBSERVABLE_UA_VALUE);
    const core = new RegExp(AGENT_PATTERN_SOURCE, AGENT_PATTERN_FLAGS);
    for (const token of OBSERVABLE_AGENT_TOKENS) {
      for (const name of [token, token.toLowerCase(), token.toUpperCase()]) {
        for (const ua of [name, `${name}/1.0`, `Mozilla/5.0 (compatible; ${name}/1.2; +https://example.com)`, `x (${name})`, `${name};x`, `a ${name} b`]) {
          assert.ok(observable.test(ua) && core.test(ua), ua);
        }
        for (const ua of [`Not${name}/1.0`, `${name}x/1.0`, `${name}-beta`, `x-${name}/1`, `/${name}`, `${name}_2`]) {
          assert.ok(!observable.test(ua) && !core.test(ua), ua);
        }
      }
    }
    for (const ua of ["", BROWSER_UA, "curl/8.7.1", "Googleb\u00f6t/2.1"]) assert.ok(!observable.test(ua) && !core.test(ua), ua);
  });

  test("SIGNATURE_AGENT_VALUE matches the authorities core knows, in both forms, and nothing like them", () => {
    const pattern = compileHasValue(SIGNATURE_AGENT_VALUE);
    assert.equal(pattern.flags, "");
    assert.doesNotMatch(SIGNATURE_AGENT_VALUE, /\(\?[a-z]+\)/, "no inline flags, which Next.js cannot compile");
    assert.equal(SIGNATURE_AGENT_HEADER, "signature-agent");
    const familyOf = (value) => inspectAgent(request({ "user-agent": BROWSER_UA, "signature-agent": value })).classification.family;
    const FAMILIES = ["ChatGPT-Agent", "Google-Agent", "FirecrawlAgent", "Shap-User", "ShapBot"];
    assert.equal(SIGNATURE_AGENT_AUTHORITIES.length, FAMILIES.length);
    for (const [i, authority] of SIGNATURE_AGENT_AUTHORITIES.entries()) {
      for (const url of [authority, `${authority}/`, `${authority}:443`, `${authority}:443/`, authority.toUpperCase()]) {
        for (const value of [`"${url}"`, `sig1="${url}"`, `"${url}";v=1`, `a="https://other.example", sig1="${url}"`, `sig1="${url}", b="${url}"`, `sig1="${url}";x="y" ,\tb="${url}"`]) {
          assert.ok(pattern.test(value), value);
          if (!value.includes("other.example")) assert.equal(familyOf(value), FAMILIES[i], value);
        }
      }
    }
    for (const value of [
      "", "https://chatgpt.com", '"http://chatgpt.com"', '"https://chatgpt.com.evil.example"', '"https://evil-chatgpt.com"', '"https://www.chatgpt.com"', '"https://chatgptxcom"',
      '"https://chatgpt.com/agent"', '"https://chatgpt.com//"', '"https://chatgpt.com?x"', '"https://chatgpt.com:8443"', '"https://a@chatgpt.com"', '"https://evil.example/https://chatgpt.com"',
      '"https://chatgpt.com"x', 'x"https://chatgpt.com"', "'https://chatgpt.com'", '"https://crawler.exa.ai"', '"https://parallel.ai"', '"https://agent.example"', BROWSER_UA,
    ]) {
      assert.ok(!pattern.test(value), value);
      assert.equal(familyOf(value), null, value);
    }
  });

  test("ACCEPT_MARKDOWN_VALUE finds text/markdown where a media range may be", () => {
    const pattern = compileHasValue(ACCEPT_MARKDOWN_VALUE);
    assert.equal(pattern.flags, "");
    assert.doesNotMatch(ACCEPT_MARKDOWN_VALUE, /\(\?[a-z]+\)/, "no inline flags, which Next.js cannot compile");
    for (const accept of [
      "text/markdown", "TEXT/MARKDOWN", "Text/Markdown;q=0.9", "text/markdown ; charset=utf-8", "text/markdown\t;q=1", "text/html,text/markdown", "text/html, text/markdown;q=0.5, */*",
      "text/html\t,\ttext/markdown", "text/markdown,text/html", " text/markdown ", "text/markdown;q=0",
    ]) assert.ok(pattern.test(accept), accept);
    for (const accept of [
      BROWSER_ACCEPT, "*/*", "text/*", "text/html", "text/plain", "", "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
      "text/markdown-extra", "text/markdown+x", "text/markdown.v2", "text/markdownx", "x-text/markdown", "xtext/markdown", "application/text/markdown", "text/x-markdown", "text / markdown",
      'text/html;profile="text/markdown"', 'text/html;v="text/markdown";q=1', "text/html;type=text/markdown",
    ]) assert.ok(!pattern.test(accept), accept);
  });

  test("every condition Marque makes is recognized, and a site's own are not", () => {
    for (const options of ROUTE_OPTIONS) {
      for (const rule of marqueRewrites(["/pricing"], options)) assert.ok(isMarqueSignalCondition(rule.has[0]));
    }
    assert.deepEqual([VERIFIED_BOT_HEADER, VERIFIED_BOT_VALUE], ["x-vercel-verified-bot", "true"]);
    assert.ok(isMarqueSignalCondition({ ...ACCEPT, key: "Accept" }));
    assert.ok(isMarqueSignalCondition({ ...SIGNATURE, key: "Signature-Agent" }));
    for (const condition of [
      null, undefined, "x", {}, { ...UA, type: "query" }, { ...UA, key: "accept" }, { ...ACCEPT, key: "user-agent" }, header("user-agent"), header("accept"), header("cookie"),
      header("user-agent", ".*GPTBot.*"), header("accept", ".*text/markdown.*"), header("x-vercel-verified-bot"), header("x-vercel-verified-bot", "false"), header("signature-agent"), header("signature-agent", SIGNED_BY), { ...VERIFIED, value: { eq: "true" } },
    ]) assert.equal(isMarqueSignalCondition(condition), false, JSON.stringify(condition));
  });
});

describe("vercel observation: rewrites and header rules", () => {
  const PATHS = ["/", "/pricing"];
  const EXTRA = [{ key: "X-Custom", value: "1" }];
  const V03_REWRITES = [["/", "/api/marque/__root"], ["/pricing", "/api/marque/pricing"]]
    .map(([source, destination]) => ({ source, destination, has: [UA], missing: V03_MISSING.map((key) => header(key)) }));
  const V03_HEADERS = PATHS.flatMap((source) => [
    { source, missing: [UA], headers: EXTRA }, ...V03_MISSING.map((key) => ({ source, has: [header(key)], headers: EXTRA })),
  ]);

  test("without the options both are exactly what they were", () => {
    const off = { observeAgents: false, markdownByAccept: false, trustVercelVerifiedBot: false };
    for (const args of [[], [undefined], [{}], [off], [{ trustVercelVerifiedBot: true }], [{ observableUaValue: CUSTOM_UA_VALUE }]]) {
      assert.equal(JSON.stringify(marqueRewrites(PATHS, ...args)), JSON.stringify(V03_REWRITES));
      assert.equal(JSON.stringify(marqueHeaders(PATHS, EXTRA, ...args)), JSON.stringify(V03_HEADERS));
    }
    assert.equal(marqueRewrites(PATHS, { prefix: "/x" })[1].destination, "/x/pricing");
  });

  test("each option adds its own rules, and none is over Vercel's 16 items", () => {
    const signals = (options) => marqueRewrites(["/pricing"], options).map((rule) => rule.has);
    assert.deepEqual(signals({ markdownByAccept: true }), [[UA], [ACCEPT]], "it needs no markdown option here");
    assert.deepEqual(signals({ markdownByAccept: true, trustVercelVerifiedBot: true }), [[UA], [ACCEPT]]);
    assert.deepEqual(signals({ observeAgents: true }), [[WIDE], [ACCEPT], [SIGNATURE]]);
    assert.deepEqual(signals({ observeAgents: true, observableUaValue: CUSTOM_UA_VALUE }), [[header("user-agent", CUSTOM_UA_VALUE)], [ACCEPT], [SIGNATURE]]);
    assert.deepEqual(signals(ALL_ON), [[WIDE], [ACCEPT], [SIGNATURE], [VERIFIED]]);
    for (const options of ROUTE_OPTIONS) {
      const rewrites = marqueRewrites(PATHS, options);
      const headers = marqueHeaders(PATHS, EXTRA, options);
      assert.equal(headers.length, PATHS.length * 17);
      for (const rule of [...rewrites, ...headers]) for (const list of [rule.has ?? [], rule.missing ?? []]) assert.ok(list.length <= VERCEL_MAX_MISSING);
      for (const rule of rewrites) assert.deepEqual(rule.missing.map(({ key }) => key), V03_MISSING);
    }
  });

  test("a request is rewritten when it has a signal and no unsafe header, and gets the header rules otherwise", () => {
    let rewritten = 0;
    let guarded = 0;
    for (const options of ROUTE_OPTIONS) {
      const rewrites = marqueRewrites(PATHS, options);
      const headerRules = marqueHeaders(PATHS, EXTRA, options);
      for (const signals of SIGNALS) {
        for (const unsafe of [[], ...V03_MISSING.map((name) => [name]), V03_MISSING]) {
          const sent = request({ ...headersOf(signals), ...Object.fromEntries(unsafe.map((name) => [name, "1"])) });
          const expected = unsafe.length === 0 && activeSignals(options, signals).some(Boolean);
          const label = JSON.stringify({ ...options, ...signals, unsafe });
          assert.equal(matchRewrite(rewrites, sent) !== null, expected, label);
          assert.equal(headerRules.some((rule) => rule.source === "/pricing" && conditionsMatch(rule, sent)), !expected, label);
          if (expected) rewritten++;
          else guarded++;
        }
      }
      assert.equal(matchRewrite(rewrites, request(EVERY_SIGNAL, "/other")), null);
    }
    assert.ok(rewritten > 0 && guarded > 0);
  });

  test("bad options are refused", () => {
    for (const call of [(options) => marqueRewrites(PATHS, options), (options) => marqueHeaders(PATHS, EXTRA, options), (options) => createMiddlewareRoutes("/pricing", NAME, options)]) {
      for (const name of ["observeAgents", "markdownByAccept", "trustVercelVerifiedBot"]) {
        for (const value of [null, 1, "true"]) assert.throws(() => call({ [name]: value }), { name: "TypeError", message: `marque: ${name} must be true or false` });
      }
      for (const observableUaValue of [null, "", 1, "(?i)GPTBot", "(", ".*GPTBot.*", buildUaValue(["ChatGPT-User", "Claude-User", "GPTBot"]), "(?:ChatGPT-User|Claude-User|Perplexity-User)"]) assert.throws(() => call({ observeAgents: true, observableUaValue }), /^TypeError: marque: observableUaValue must be/);
    }
  });
});

describe("vercel observation: middleware routes", () => {
  const V03_ROUTE = {
    src: "^/a\\.b/$", caseSensitive: true, methods: ["GET"], has: [UA], missing: V03_MISSING.slice(0, 14).map((key) => header(key)),
    middlewarePath: NAME, middlewareRawSrc: ["/a.b/"], continue: true,
  };
  const pathsOf = (count) => Array.from({ length: count }, (_, i) => `/p${i}`);

  test("without the options there is one route, exactly what it was", () => {
    const expected = JSON.stringify(V03_ROUTE);
    assert.equal(JSON.stringify(createMiddlewareRoute("/a.b/", NAME)), expected);
    for (const args of [[], [{}], [{ trustVercelVerifiedBot: true }]]) assert.equal(JSON.stringify(createMiddlewareRoutes("/a.b/", NAME, ...args)), `[${expected}]`);
    const paths = ["/a.b/", ...pathsOf(31)];
    for (const args of [[], [{}], [{ trustVercelVerifiedBot: true }]]) {
      assert.equal(JSON.stringify(createMiddlewareRoutesForPaths(paths, NAME, ...args)), JSON.stringify(paths.map((p) => createMiddlewareRoute(p, NAME))));
    }
    const v03Config = { version: 3, routes: [{ src: `^/${NAME}(?:/.*)?$`, status: 404 }, V03_ROUTE, { handle: "filesystem" }] };
    assert.equal(JSON.stringify(buildConfig({ paths: ["/a.b/"] })), JSON.stringify(v03Config));
  });

  test("four routes, each with the earlier signals missing, all within 14 conditions", () => {
    assert.equal(MIDDLEWARE_MAX_MISSING, 14);
    const unsafe = (count) => MIDDLEWARE_MISSING_HEADERS.slice(0, count).map((key) => header(key));
    assert.deepEqual(createMiddlewareRoutes("/a.b/", NAME, ALL_ON), [
      { ...V03_ROUTE, has: [WIDE] },
      { ...V03_ROUTE, has: [ACCEPT], missing: [...unsafe(13), WIDE] },
      { ...V03_ROUTE, has: [SIGNATURE], missing: [...unsafe(12), WIDE, ACCEPT] },
      { ...V03_ROUTE, has: [VERIFIED], missing: [...unsafe(11), WIDE, ACCEPT, SIGNATURE] },
    ]);
    for (const each of ROUTE_OPTIONS) {
      for (const { missing, has, ...rest } of createMiddlewareRoutes("/a.b/", NAME, each)) {
        assert.ok(missing.length <= 14 && has.length === 1);
        const { missing: _, has: __, ...same } = V03_ROUTE;
        assert.deepEqual(rest, same);
      }
    }
  });

  test("no request matches two routes, and every request with a signal matches one", () => {
    for (const options of ROUTE_OPTIONS) {
      const routes = createMiddlewareRoutes("/pricing", NAME, options);
      for (const signals of SIGNALS) {
        const active = activeSignals(options, signals);
        const matched = routes.filter((route) => applies(route, request(headersOf(signals))));
        const label = JSON.stringify({ ...options, ...signals });
        assert.equal(matched.length, active.some(Boolean) ? 1 : 0, label);
        if (matched.length === 1) assert.equal(matched[0].has[0].key, SIGNAL_KEYS[active.indexOf(true)], label);
        // The 11 headers all four routes hold keep any request away. The other five are core's to reject.
        for (const name of V03_MISSING) {
          const count = routes.filter((route) => applies(route, request({ ...headersOf(signals), [name]: "1" }))).length;
          assert.ok(count <= (V03_MISSING.indexOf(name) < 11 ? 0 : 1), `${label} ${name}`);
        }
      }
    }
  });

  test("assets, other paths and other methods never reach the function", () => {
    const { routes } = buildConfig({ paths: ["/pricing"], markdown: true, observeAgents: true, markdownByAccept: true, trustVercelVerifiedBot: true });
    const marques = routes.filter((route) => route.middlewarePath);
    assert.equal(marques.length, 4);
    const everything = EVERY_SIGNAL;
    for (const pathname of ["/_astro/a.js", "/favicon.ico", "/", "/pricing/", "/Pricing", "/pricing/a", "/a/pricing", "/%70ricing"]) {
      assert.ok(!marques.some((route) => applies(route, request(everything, pathname))), pathname);
    }
    for (const method of ["HEAD", "POST", "OPTIONS"]) assert.ok(!marques.some((route) => applies(route, request(everything, "/pricing", method))), method);
    assert.ok(marques.some((route) => applies(route, request(everything, "/pricing?plan=team"))));
    for (const paths of [["/pricing*"], ["/%70ricing"], ["/a/../b"], ["/a", "/a"]]) assert.throws(() => buildConfig({ paths, observeAgents: true }), TypeError);
  });

  test("buildConfig checks the options, on or off", () => {
    for (const enabled of BOOLS) {
      const build = (options) => buildConfig({ paths: ["/pricing"], enabled, ...options });
      for (const markdown of [undefined, false]) assert.deepEqual(build({ markdown, markdownByAccept: true, trustVercelVerifiedBot: true }), build({}), "neither does anything alone");
      for (const name of ["observeAgents", "markdownByAccept", "trustVercelVerifiedBot"]) assert.throws(() => build({ markdown: true, [name]: 1 }), new RegExp(`^TypeError: marque: ${name} must be true or false$`));
      const count = build({ markdown: true, markdownByAccept: true }).routes.length;
      assert.equal(count, enabled ? 4 : 1);
      assert.equal(build({ observeAgents: true }).routes.length, enabled ? 5 : 1, "without markdown");
    }
  });

  test("paths share routes when each would need several, or when there are many", () => {
    const groupsOf = (count, options) => createMiddlewareRoutesForPaths(pathsOf(count), NAME, options).map((route) => route.middlewareRawSrc.length);
    assert.deepEqual([MAX_GROUPED_PATHS, MAX_GROUPED_SRC_LENGTH], [16, 512]);
    assert.deepEqual(groupsOf(32), Array(32).fill(1));
    assert.deepEqual(groupsOf(33), [16, 16, 1]);
    assert.deepEqual(groupsOf(17, { markdownByAccept: true }), [16, 16, 1, 1]);
    assert.deepEqual(groupsOf(2, ALL_ON), [2, 2, 2, 2]);
    assert.deepEqual(createMiddlewareRoutesForPaths([], NAME, ALL_ON), []);
    assert.deepEqual(createMiddlewareRoutesForPaths(["/a.b/"], NAME, ALL_ON), createMiddlewareRoutes("/a.b/", NAME, ALL_ON));
    assert.deepEqual(createMiddlewareRoutesForPaths(["/a.b/", "/$c|d"], NAME, ALL_ON)[0], {
      ...V03_ROUTE, src: "^(?:/a\\.b/|/\\$c\\|d)$", has: [WIDE], middlewareRawSrc: ["/a.b/", "/$c|d"],
    });
  });

  test("a group holds at most 16 paths and 512 characters, unless one path alone is longer", () => {
    const long = (length, fill = "a") => `/${fill.repeat(length - 1)}`;
    const paths = ["/", long(600), "/b", long(250, "c"), long(250, "d"), long(250, "e"), long(300, "."), "/|", ...pathsOf(40)];
    const groups = groupEnrolledPaths(paths);
    assert.deepEqual(groups.flat(), paths, "every path once, in order");
    assert.deepEqual(groups.slice(0, 2), [["/"], [long(600)]]);
    const routes = createMiddlewareRoutesForPaths(paths, NAME, ALL_ON);
    assert.equal(routes.length, groups.length * 4);
    for (const { src, middlewareRawSrc } of routes) {
      assert.ok(middlewareRawSrc.length <= 16 && (src.length <= 512 || middlewareRawSrc.length === 1));
      for (const p of paths) assert.equal(new RegExp(src).test(p), middlewareRawSrc.includes(p));
      for (const p of middlewareRawSrc) for (const near of [`${p}x`, `x${p}`, `${p}/`, `/x${p}`, `${p}\n`]) assert.equal(new RegExp(src).test(near), middlewareRawSrc.includes(near));
    }
  });

  test("buildConfig counts every route against Vercel's limit", () => {
    const rules = (count) => Array.from({ length: count }, () => ({ src: "/other", headers: { "x-a": "1" } }));
    const build = (count, options) => buildConfig({ paths: ["/pricing"], headerRules: rules(count), ...options });
    assert.equal(build(VERCEL_MAX_ROUTES - 3).routes.length, VERCEL_MAX_ROUTES);
    assert.throws(() => build(VERCEL_MAX_ROUTES - 2), /would have 2049 routes, over Vercel's 2048/);
    assert.equal(build(VERCEL_MAX_ROUTES - 6, ALL_ON).routes.length, VERCEL_MAX_ROUTES, "four routes for the page, not one");
    assert.throws(() => build(VERCEL_MAX_ROUTES - 4, ALL_ON), /would have 2050 routes, over Vercel's 2048/);
    assert.equal(buildConfig({ paths: pathsOf(4096), ...ALL_ON }).routes.length, 2 + 4 * 256, "4096 pages");
  });

  test("an enrolled path that a redirect answers first is still refused, in any group", () => {
    const paths = [...pathsOf(20).map((p) => `${p}/`), "/late"];
    for (const options of [{}, ALL_ON]) assert.throws(() => buildConfig({ paths, trailingSlash: true, ...options }), /\/late is answered with 308 before Marque runs/);
  });
});

describe("vercel observation: overlay route checks", () => {
  /** Whether the overlay takes a config.json with this route for one that Marque is already in. */
  async function isOrphan(route) {
    const dir = mkdtempSync(path.join(tmpdir(), "marque-observation-test-"));
    try {
      const outputDir = path.join(dir, ".vercel", "output");
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(path.join(outputDir, "config.json"), JSON.stringify({ version: 3, routes: [route, { handle: "filesystem" }] }));
      await overlayBuildOutput({ outputDir, enabled: false, quiet: true });
      return false;
    } catch (error) {
      assert.match(error.message, /the output still has _readers but/);
      return true;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a leftover Marque route is noticed whichever options built it", async () => {
    const options = { ...ALL_ON, observableUaValue: CUSTOM_UA_VALUE };
    const routes = [...createMiddlewareRoutes("/pricing", "_readers", options), ...createMiddlewareRoutes("/pricing", "_readers"), ...createMiddlewareRoutesForPaths(["/", "/pricing"], "_readers", ALL_ON)];
    assert.equal(routes.length, 9);
    for (const route of routes) assert.ok(await isOrphan(route), route.has[0].key);
  });

  test("a site's own middleware for verified bots or Markdown is not Marque's", async () => {
    const own = { src: "^/pricing$", middlewarePath: "_readers", middlewareRawSrc: ["/pricing"], continue: true };
    for (const route of [{ ...own, has: [VERIFIED] }, { ...own, has: [ACCEPT], missing: [header("cookie")] }, { ...own, has: [SIGNATURE], missing: [header("cookie")] }, { ...own, has: [header("user-agent", ".*GPTBot.*")] }, own]) {
      assert.equal(await isOrphan(route), false, JSON.stringify(route.has));
    }
  });

  test("the test helpers of these checks are not part of the public module", () => {
    for (const name of ["excludesReaders", "withoutSiteHeaders"]) assert.equal(name in overlayModule, false, name);
  });
});

describe("vercel observation: published IP ranges", () => {
  const FAMILIES = new Set(AGENT_FAMILIES);
  const normalize = (families, expiresAt = NOT_EXPIRED) => normalizeAgentIpRanges({ expiresAt, families }, FAMILIES);
  /** An IP literal or CIDR as text, in valid and invalid spellings. */
  const ADDRESSES = [
    "0.0.0.0", "203.0.113.7", "255.255.255.255", "::", "::1", "2001:db8::1", "2001:DB8:0:0:0:0:0:1", "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7::", "::ffff:203.0.113.7", "::ffff:cb00:7107", "64:ff9b::192.0.2.1",
  ];
  const NOT_ADDRESSES = [
    "", " ", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "1.2.3.04", "1.2.3.-4", "1.2.3.4 ", " 1.2.3.4", "1.2.3.4\n", "0x1.2.3.4", "1.2.3.4:443", "[::1]", "[::1]:443", "::1%eth0", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9",
    "1::2::3", ":::", "1:2:3:4:5:6:7:8::", "12345::", "g::1", "::1.2.3", "1.2.3.4::", "::1.2.3.4:5", "localhost", "unknown", "1.2.3.4, 5.6.7.8", "1.2.3.4,5.6.7.8", "1.2.3.4/32", "::1/128", `${"0".repeat(60)}::1`, "\uff11.2.3.4",
  ];

  test("off gives null, and a valid option is copied, frozen and counted", () => {
    for (const off of [undefined, null, false]) assert.equal(normalizeAgentIpRanges(off, FAMILIES), null);
    const given = { expiresAt: "2027-01-31T00:00:00.5Z", families: { GPTBot: ["192.0.2.0/24", "2001:db8::/32", "192.0.2.0/24"], "Claude-User": ["198.51.100.7/32"] } };
    for (const known of [FAMILIES, AGENT_FAMILIES]) {
      const ranges = normalizeAgentIpRanges(given, known);
      assert.deepEqual(ranges, {
        expiresAt: given.expiresAt, expiresAtMs: Date.UTC(2027, 0, 31, 0, 0, 0, 500),
        families: { GPTBot: ["192.0.2.0/24", "2001:db8::/32"], "Claude-User": ["198.51.100.7/32"] }, familyCount: 2, prefixCount: 3,
      });
      for (const value of [ranges, ranges.families, ...Object.values(ranges.families)]) assert.ok(Object.isFrozen(value));
      assert.notEqual(ranges.families.GPTBot, given.families.GPTBot);
    }
    assert.equal(normalizeAgentIpRanges(Object.assign(Object.create(null), given), FAMILIES).familyCount, 2);
  });

  test("the shape is exact", () => {
    const { expiresAt, families } = RANGES;
    class Ranges { expiresAt = expiresAt; families = families; }
    const hidden = Object.defineProperty({ expiresAt }, "families", { value: families, enumerable: false });
    for (const value of [
      true, 0, "", "x", [], {}, { expiresAt }, { families }, { expiresAt, families, extra: 1 }, { expiresAt, families, [Symbol("x")]: 1 }, { expiresat: expiresAt, families }, new Ranges(), new Map(), hidden,
      Object.create({ expiresAt, families }), () => {},
    ]) assert.throws(() => normalizeAgentIpRanges(value, FAMILIES), /^TypeError: marque: agentIpRanges must be a plain object with exactly expiresAt and families$/);
    for (const value of [undefined, null, [], {}, "GPTBot", new Map([["GPTBot", ["192.0.2.0/24"]]]), Object.create({ GPTBot: ["192.0.2.0/24"] })]) {
      assert.throws(() => normalize(value), /families must be a plain object with at least one agent family/);
    }
    for (const name of ["NotABot", "gptbot", "Google-NotebookLM", "", "constructor"]) assert.throws(() => normalize({ [name]: ["192.0.2.0/24"] }), /is not an agent family Marque knows/, name);
    assert.throws(() => normalize(JSON.parse('{"__proto__":["192.0.2.0/24"]}')), /is not an agent family/);
    for (const list of [[], undefined, null, "192.0.2.0/24", { 0: "192.0.2.0/24", length: 1 }, new Set(["192.0.2.0/24"])]) assert.throws(() => normalize({ GPTBot: list }), /must be an array of 1 to 4096 CIDR ranges/);
  });

  test("expiresAt is a real time in UTC. One in the past still builds", () => {
    for (const [expiresAt, ms] of [["2020-02-29T23:59:59Z", Date.UTC(2020, 1, 29, 23, 59, 59)], ["1999-01-01T00:00:00.12Z", Date.UTC(1999, 0, 1, 0, 0, 0, 120)], ["2027-06-01T12:00:00.123Z", Date.UTC(2027, 5, 1, 12, 0, 0, 123)]]) {
      assert.equal(normalize(RANGES.families, expiresAt).expiresAtMs, ms);
    }
    for (const expiresAt of [
      undefined, null, 0, Date.now(), new Date(), "", "soon", "2027-01-01", "2027-01-01T00:00Z", "2027-01-01T00:00:00", "2027-01-01T00:00:00+00:00", "2027-01-01T00:00:00+02:00", "2027-01-01 00:00:00Z", "2027-01-01t00:00:00z",
      "2027-02-30T00:00:00Z", "2027-02-29T00:00:00Z", "2027-04-31T00:00:00Z", "2027-13-01T00:00:00Z", "2027-00-01T00:00:00Z", "2027-01-01T24:00:00Z", "2027-01-01T23:60:00Z", "2027-01-01T23:59:60Z", "2027-01-01T00:00:00.1234Z", "2027-01-01T00:00:00.Z",
      " 2027-01-01T00:00:00Z", "2027-01-01T00:00:00Z\n", "+002027-01-01T00:00:00Z",
    ]) assert.throws(() => normalizeAgentIpRanges({ expiresAt, families: RANGES.families }, FAMILIES), /^TypeError: marque: agentIpRanges\.expiresAt must be a real UTC time/, String(expiresAt));
  });

  test("a range is accepted exactly when core can match an address with it", () => {
    let accepted = 0;
    for (const address of [...ADDRESSES, ...NOT_ADDRESSES]) {
      for (const length of ["0", "00", "1", "08", "8", "24", "32", "33", "95", "96", "97", "120", "128", "129", "1000", "", "-1", "+8", "8 ", " 8", "8/8", "a", "1e1", "8\n"]) {
        const range = `${address}/${length}`;
        const isMatched = matchIpCidr(address, range);
        if (isMatched) {
          assert.deepEqual(normalize({ GPTBot: [range] }).families.GPTBot, [range]);
          accepted++;
        } else if (!/^::ffff:/.test(address) || length === "0" || length === "96" || !/^[1-9]\d*$/.test(length) || Number(length) > 128) {
          assert.throws(() => normalize({ GPTBot: [range] }), /\["GPTBot"\]\[0\] must be an IPv4 or IPv6 CIDR range/, JSON.stringify(range));
        }
      }
    }
    assert.ok(accepted > 60);
    for (const range of ["0.0.0.0/0", "::/0", "::ffff:0:0/96", "::ffff:0.0.0.0/96", "0:0:0:0:0:ffff:1.2.3.4/96", "192.0.2.0", "192.0.2.0/024", "192.0.02.0/24", "192.0.2.0 /24", null, 7, ["192.0.2.0/24"], undefined]) {
      assert.throws(() => normalize({ GPTBot: ["192.0.2.0/24", range] }), /\["GPTBot"\]\[1\] must be/, String(range));
    }
    assert.throws(() => normalize({ GPTBot: Array(3) }), /\[0\] must be/, "a sparse array");
  });

  test("4096 ranges fit, for one family and in all. One more does not", () => {
    assert.deepEqual([MAX_AGENT_IP_PREFIXES_PER_FAMILY, MAX_AGENT_IP_TOTAL_PREFIXES], [4096, 4096]);
    const list = (count, first = 10) => Array.from({ length: count }, (_, i) => `${first}.${i >> 8}.${i & 255}.0/24`);
    assert.equal(normalize({ GPTBot: list(4096) }).prefixCount, 4096);
    assert.equal(normalize({ GPTBot: list(2048), CCBot: list(2048) }).prefixCount, 4096);
    assert.throws(() => normalize({ GPTBot: list(4097) }), /must be an array of 1 to 4096 CIDR ranges/);
    assert.throws(() => normalize({ GPTBot: list(4096), CCBot: list(1) }), /at most 4096 CIDR ranges in all/);
    assert.throws(() => normalize({ GPTBot: list(2048), CCBot: Array(2049).fill("192.0.2.0/24") }), /at most 4096 CIDR ranges in all/, "repeated ones count");
  });

  test("the client's address is read from Vercel's own header only, and only when it is one address", () => {
    const read = (value, more = {}) => readSingleVercelClientIp(rawRequest({ ...(value !== undefined && { "x-vercel-forwarded-for": value }), ...more }));
    for (const address of ADDRESSES) {
      assert.equal(read(address), address);
      assert.equal(readSingleVercelClientIp(request({ "x-vercel-forwarded-for": address })), address);
      assert.ok(matchIpCidr(address, `${address}/${address.includes(":") ? 128 : 32}`), "core reads it too");
    }
    for (const value of [...NOT_ADDRESSES, undefined, null, 7, {}, ["1.2.3.4"]]) assert.equal(read(value, { "x-forwarded-for": "192.0.2.1", "x-real-ip": "192.0.2.1" }), null, JSON.stringify(value));
    const names = [];
    readSingleVercelClientIp({ headers: { get: (name) => { names.push(name); return null; } } });
    assert.deepEqual(names, ["x-vercel-forwarded-for"]);
    const repeated = new Headers({ "x-vercel-forwarded-for": "192.0.2.1" });
    repeated.append("x-vercel-forwarded-for", "192.0.2.1");
    assert.equal(readSingleVercelClientIp(request(repeated)), null, "sent twice");
  });
});

describe("vercel observation: the function bundle", async () => {
  const { page } = await optimizeEnrolledHtml(Buffer.from(PRICING_HTML), "/pricing", "pricing.html");
  const build = (options) => createFunctionBundle({ pages: { "/pricing": page }, responseHeaders: { "/pricing": {} }, middlewarePath: NAME, ...options }).files;
  const ON = { observeAgents: true, analytics: true };
  const POSTHOG = { analyticsPostHog: { siteId: "example.com", host: "us" }, analyticsEnv: "test" };
  const VERCEL_NAMES = /x-vercel-(?:verified-bot|bot-|claimed-bot)|createVercelAgentEvidenceGetter|readVercelVerifiedBotMetadata/;
  const IP_NAMES = /x-vercel-forwarded-for|readSingleVercelClientIp|AGENT_IP_RANGES/;

  test("an option without effect changes not one byte", () => {
    const wanted = { observeAgents: true, markdownByAccept: true, trustVercelVerifiedBot: true, agentIpRanges: RANGES };
    assert.deepEqual(build(wanted), build({}), "nothing is counted, and Markdown is off");
    for (const analytics of [{ analytics: true }, { analyticsHttp: true }, POSTHOG]) {
      assert.deepEqual(build({ ...analytics, ...wanted, observeAgents: false }), build(analytics));
      assert.deepEqual(build({ ...analytics, observeAgents: false, markdownByAccept: false, trustVercelVerifiedBot: false, agentIpRanges: null }), build(analytics));
    }
    assert.deepEqual(build({ markdown: true, markdownByAccept: false }), build({ markdown: true }));
    assert.doesNotMatch(build({}).get("index.js"), /observeAgents|markdownByAccept|getAgentEvidence/);
  });

  test("index.js and pages.js name just what each option needs", () => {
    for (const analytics of [{}, { analytics: true }, { analyticsHttp: true }, POSTHOG]) {
      for (const markdown of BOOLS) {
        for (let bits = 0; bits < 16; bits++) {
          const [observeAgents, markdownByAccept, trustVercelVerifiedBot, hasRanges] = [1, 2, 4, 8].map((bit) => Boolean(bits & bit));
          const options = { ...analytics, markdown, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges: hasRanges ? RANGES : null };
          const label = JSON.stringify(options);
          const files = build(options);
          const [index, pages] = [files.get("index.js"), files.get("pages.js")];
          const isObserving = observeAgents && Object.keys(analytics).length > 0;
          const [trusts, ranges] = [isObserving && trustVercelVerifiedBot, isObserving && hasRanges];
          assert.equal(/^ {2}observeAgents: true,$/m.test(index), isObserving, label);
          assert.equal(/^ {2}markdownByAccept: true,$/m.test(index), markdown && markdownByAccept, label);
          assert.equal(/^ {2}getAgentEvidence,$/m.test(index), trusts || ranges, label);
          assert.equal(index.includes("getAgentEvidence"), trusts || ranges, label);
          assert.equal(VERCEL_NAMES.test(index), trusts, label);
          assert.deepEqual([IP_NAMES.test(index), IP_NAMES.test(pages)], [ranges, ranges], label);
          assert.doesNotMatch(index, /x-forwarded-for/i, label);
          assert.doesNotThrow(() => assertPortableBundle(files, options), label);
        }
      }
    }
  });

  test("the options are checked, with an effect or without", () => {
    for (const analytics of BOOLS) {
      for (const observeAgents of BOOLS) {
        assert.throws(() => build({ analytics, observeAgents, agentIpRanges: { ...RANGES, extra: 1 } }), /agentIpRanges must be a plain object/);
        assert.throws(() => assertPortableBundle(new Map(), { analytics, observeAgents, agentIpRanges: {} }), /agentIpRanges must be a plain object/);
      }
      for (const name of Object.keys(ALL_ON)) {
        for (const value of [null, 1, "true"]) {
          for (const run of [() => build({ analytics, [name]: value }), () => assertPortableBundle(new Map(), { analytics, [name]: value })]) {
            assert.throws(run, { name: "TypeError", message: `marque: ${name} must be true or false` });
          }
        }
      }
    }
  });

  test("only a build with the option in effect may name its evidence, and none the header a client can write", () => {
    const files = build({ analytics: true });
    const withCode = (code, name = "index.js") => new Map([...files, [name, `${files.get(name)}\n${code}\n`]]);
    const trusting = { ...ON, trustVercelVerifiedBot: true };
    const withRanges = { ...ON, agentIpRanges: RANGES };
    const both = { ...trusting, agentIpRanges: RANGES };
    const without = [{}, ON, { trustVercelVerifiedBot: true }, { agentIpRanges: RANGES }, { ...both, analytics: false }, { ...both, observeAgents: false }];
    const check = (names, allowed, refused, message) => {
      for (const name of names) {
        for (const code of [`const x = "${name}";`, `const x = { "/a": "${name}" };`, `${name}`]) {
          for (const options of [...without, ...refused]) assert.throws(() => assertPortableBundle(withCode(code), { analytics: true, ...options }), message, `${code} ${JSON.stringify(options)}`);
          for (const options of allowed) assert.doesNotThrow(() => assertPortableBundle(withCode(code), options), code);
        }
      }
    };
    // Without analytics the bundle's own analytics files are refused first, so the message differs there.
    const only = (what) => new RegExp(`which only an? ${what} build may|analytics/index\\.js must not be in`);
    check([...VERCEL_BOT_HEADERS, "X-Vercel-Verified-Bot", "x-vercel-bot-anything", "createVercelAgentEvidenceGetter", "readVercelVerifiedBotMetadata"], [trusting, both], [withRanges], only("trustVercelVerifiedBot"));
    check(["x-vercel-forwarded-for", "X-Vercel-Forwarded-For", "readSingleVercelClientIp", "AGENT_IP_RANGES", "AGENT_IP_RANGES_EXPIRES_AT"], [withRanges, both], [trusting], only("agentIpRanges"));
    check(["getAgentEvidence"], [trusting, withRanges, both], [], only("trustVercelVerifiedBot or agentIpRanges"));
    check(["x-forwarded-for", "X-Forwarded-For"], [], [trusting, withRanges, both], /which no build may|analytics\/index\.js must not be in/);

    const exported = withCode("export const AGENT_IP_RANGES = Object.freeze({});", "pages.js");
    for (const options of [ON, trusting]) assert.throws(() => assertPortableBundle(exported, options), /pages\.js uses AGENT_IP_RANGES, which only an agentIpRanges build may/);
    assert.doesNotThrow(() => assertPortableBundle(exported, withRanges));

    // A function may have such a name: it is only a path. So may a page: it is only text.
    for (const name of ["x-vercel-verified-bot", "my-x-vercel-bot-name", "getAgentEvidence", "x-forwarded-for", "AGENT_IP_RANGES"]) assert.ok(build({ middlewarePath: name }).get("index.js").includes(`"/${name}"`));
    const html = "<p>AGENT_IP_RANGES, x-vercel-forwarded-for\nexport const AGENT_IP_RANGES = 1;</p>";
    assert.doesNotThrow(() => build({ pages: { "/a": { html, bytesBefore: 200, bytesAfter: html.length } }, responseHeaders: { "/a": { "x-a": "AGENT_IP_RANGES" } } }));
  });

  /** The evidence function of a generated index.js, with the real contracts.js and pages.js beside it. */
  async function evidenceOf(options) {
    const dir = writeTree(freshDir(), Object.fromEntries(build(options)));
    const key = `marque-test-${dirs}`;
    writeFileSync(path.join(dir, "adapters/vercel/prebuilt-runtime.js"), `export const createPrebuiltMiddleware = (options) => { globalThis[${JSON.stringify(key)}] = options; return () => {}; };\n`);
    await import(pathToFileURL(path.join(dir, "index.js")).href);
    const given = globalThis[key];
    delete globalThis[key];
    return given;
  }
  const BOT = { "x-vercel-verified-bot": "true", "x-vercel-bot-status": "verified", "x-vercel-bot-name": "GPTBot" };
  const from = (address, ua = OBSERVED_UA, more = {}) => request({ "user-agent": ua, ...(address && { "x-vercel-forwarded-for": address }), ...more });

  test("the generated function gives a client's address until the ranges expire, and core confirms a named agent with it", async (t) => {
    const { getAgentEvidence, observeAgents } = await evidenceOf({ ...ON, agentIpRanges: RANGES });
    assert.equal(observeAgents, true);
    const classify = (sent) => {
      const { family, verification } = classifyAgent(sent, getAgentEvidence(sent));
      return [family, verification];
    };
    assert.deepEqual(getAgentEvidence(from("192.0.2.9")), { clientIp: "192.0.2.9", ipRanges: RANGES.families });
    for (const address of ["192.0.2.9", "2001:db8::7", "::ffff:192.0.2.9"]) assert.deepEqual(classify(from(address)), ["GPTBot", "verified"], address);
    for (const address of ["203.0.113.1", "198.51.100.1", "2001:db9::1", "192.0.2.9, 192.0.2.10", "192.0.2.9:443", undefined]) assert.deepEqual(classify(from(address)), ["GPTBot", "claimed"], address);
    for (const address of ["192.0.2.9, 192.0.2.9", "[2001:db8::7]", undefined]) assert.equal(getAgentEvidence(from(address)), undefined);
    assert.equal(getAgentEvidence(from(undefined, OBSERVED_UA, { "x-forwarded-for": "192.0.2.9", "x-real-ip": "192.0.2.9" })), undefined, "headers the client can write");
    assert.deepEqual(classify(from("192.0.2.9", BROWSER_UA)), [null, "unknown"], "an address alone names nobody");
    assert.equal(getAgentEvidence(from("192.0.2.9", OBSERVED_UA, BOT)).host, undefined, "Vercel's bot headers are not trusted here");

    const end = Date.parse(NOT_EXPIRED);
    const clock = t.mock.method(Date, "now", () => end - 1);
    assert.deepEqual(classify(from("192.0.2.9")), ["GPTBot", "verified"]);
    for (const now of [end, end + 1, NaN]) {
      clock.mock.mockImplementation(() => now);
      assert.equal(getAgentEvidence(from("192.0.2.9")), undefined);
      assert.deepEqual(classify(from("192.0.2.9")), ["GPTBot", "claimed"]);
    }
  });

  test("ranges that had expired by the build give no evidence", async () => {
    const { getAgentEvidence } = await evidenceOf({ ...ON, agentIpRanges: { ...RANGES, expiresAt: "2020-01-01T00:00:00Z" } });
    assert.equal(getAgentEvidence(from("192.0.2.9")), undefined);
  });

  test("Vercel's word for a verified bot works alone, and beside the ranges", async () => {
    const alone = await evidenceOf({ ...ON, trustVercelVerifiedBot: true });
    const both = await evidenceOf({ ...ON, trustVercelVerifiedBot: true, agentIpRanges: RANGES });
    const host = { verified: true, family: "GPTBot" };
    assert.deepEqual(alone.getAgentEvidence(from("192.0.2.9", BROWSER_UA, BOT)), { host });
    assert.equal(alone.getAgentEvidence(from("192.0.2.9")), undefined);
    assert.deepEqual(both.getAgentEvidence(from("192.0.2.9", BROWSER_UA, BOT)), { host, clientIp: "192.0.2.9", ipRanges: RANGES.families });
    assert.deepEqual(both.getAgentEvidence(from(undefined, BROWSER_UA, BOT)), { host });
    assert.deepEqual(both.getAgentEvidence(from("192.0.2.9")), { clientIp: "192.0.2.9", ipRanges: RANGES.families });
    assert.equal(both.getAgentEvidence(from(undefined)), undefined);
    const sent = from("192.0.2.9", BROWSER_UA, BOT);
    assert.deepEqual([classifyAgent(sent, both.getAgentEvidence(sent)).family, classifyAgent(sent, both.getAgentEvidence(sent)).verification], ["GPTBot", "verified"]);
    assert.equal((await evidenceOf(ON)).getAgentEvidence, undefined);
  });
});

describe("vercel observation: createPrebuiltMiddleware", () => {
  const PAGES = { "/pricing": { html: "<p>x</p>", bytesBefore: 9, bytesAfter: 8 } };
  const create = (options = {}) => {
    const collectors = [];
    const middleware = createPrebuiltMiddleware({
      paths: ["/pricing"], pages: PAGES, analytics: { onEvent() {} },
      createCollector: (given) => { collectors.push(given); return { startRequest: () => null }; }, ...options,
    });
    return { middleware, given: collectors[0] };
  };

  test("the collector hears of agents only when they are observed", () => {
    const getAgentEvidence = () => undefined;
    for (const off of [{}, { observeAgents: false }, { getAgentEvidence }, { observeAgents: false, getAgentEvidence }, { markdownByAccept: true }]) {
      assert.deepEqual(Object.keys(create(off).given), ["onEvent", "paths", "adapter"]);
    }
    for (const none of [undefined, null]) assert.deepEqual(Object.keys(create({ observeAgents: true, getAgentEvidence: none }).given), ["onEvent", "paths", "adapter", "observeAgents"]);
    // It gets each answer with its request, so it has no function to ask a second time.
    assert.deepEqual(Object.keys(create({ observeAgents: true, getAgentEvidence }).given), ["onEvent", "paths", "adapter", "observeAgents"]);
    const forEvents = () => undefined;
    const { given } = create({ observeAgents: true, getAgentEvidence, analytics: { onEvent() {}, getAgentEvidence: forEvents } });
    assert.equal(given.getAgentEvidence, forEvents, "the analytics' own is left as it is");
  });

  test("the options are checked", () => {
    for (const name of ["observeAgents", "markdownByAccept"]) {
      for (const value of [null, 1, "true"]) assert.throws(() => create({ [name]: value }), { name: "TypeError", message: `marque: ${name} must be true or false` });
    }
    for (const getAgentEvidence of [false, true, {}, "x"]) assert.throws(() => create({ getAgentEvidence }), /^TypeError: marque: getAgentEvidence must be a function$/);
    assert.doesNotThrow(() => create({ markdown: false, markdownByAccept: true }), "it only does nothing");
  });

  test("a request that is not from a reader continues with one header and nothing else", async () => {
    const { middleware } = create({ observeAgents: true });
    for (const headers of [{ "user-agent": OBSERVED_UA }, { "user-agent": BROWSER_UA, "signature-agent": SIGNED_BY }, { "user-agent": BROWSER_UA }]) {
      const response = await middleware(request(headers));
      assert.deepEqual([response.status, response.body, [...response.headers]], [200, null, [[MIDDLEWARE_NEXT_HEADER, "1"]]]);
    }
  });
});

// ---------------------------------------------------------------- whole builds

const CHROME_SIGNED = { "user-agent": BROWSER_UA, "signature-agent": `sig1=${SIGNED_BY}`, "signature-input": 'sig1=("@authority");tag="web-bot-auth"', signature: "sig1=:AAAA:" };
const CURL_MARKDOWN = { "user-agent": "curl/8.7.1", accept: "text/markdown" };
const BY_VERCEL = { "user-agent": BROWSER_UA, "x-vercel-verified-bot": "true", "x-vercel-bot-status": "verified", "x-vercel-bot-name": "googlebot" };

/** A page's file, its override and its path in the clean-URL layout that all three builders take. */
const fileFor = (enrolledPath) => (enrolledPath === "/" ? "index.html" : `${enrolledPath.slice(1).replace(/\/$/, "")}/index.html`);
const ASSETS = { "_astro/app.js": "export {};", "favicon.ico": "x", "about/index.html": PRICING_HTML };
const siteFiles = (paths) => ({ ...ASSETS, ...Object.fromEntries(paths.map((p) => [fileFor(p), PRICING_HTML.replace("</title>", ` ${p}</title>`)])) });

/** Each builder's output for the same static site. `before` and `hit` are the site's own header routes, where a builder takes them. */
const BUILDERS = {
  async overlay(paths, options, { before = [], hit = [], files = siteFiles(paths) } = {}) {
    const outputDir = path.join(freshDir(), ".vercel", "output");
    writeTree(outputDir, {
      ...Object.fromEntries(Object.entries(files).map(([rel, data]) => [`static/${rel}`, data])),
      "config.json": JSON.stringify({ version: 3, routes: [...before, { handle: "filesystem" }, ...(hit.length > 0 ? [{ handle: "hit" }, ...hit] : [])] }),
    });
    return overlayBuildOutput({ outputDir, paths, quiet: true, ...options });
  },
  async native(paths, options, { before = [], assetRoutes = [], files = siteFiles(paths) } = {}) {
    const siteDir = freshDir();
    const staticDir = writeTree(path.join(siteDir, "dist"), files);
    return buildNativeStaticOutput({ siteDir, staticDir, paths, headerRules: before.map(({ src, headers }) => ({ src, headers })), assetRoutes, quiet: true, ...options });
  },
  async prebuilt(paths, options, { before = [], files = siteFiles(paths) } = {}) {
    const root = freshDir();
    const staticDir = writeTree(path.join(root, "dist"), files);
    return buildStaticOutput({ staticDir, outDir: path.join(root, "out"), paths, headerRules: before.map(({ src, headers }) => ({ src, headers })), quiet: true, ...options });
  },
};
const configOf = ({ outputDir }) => JSON.parse(readFileSync(path.join(outputDir, "config.json"), "utf8"));
const functionFile = ({ outputDir }, name) => readFileSync(path.join(outputDir, "functions", `${NAME}.func`, name), "utf8");
const isMarques = (route) => route.middlewarePath === NAME;

/**
 * Serve an output folder as Vercel does, as far as these builds go: routes up to the filesystem, then the static file
 * with the `hit` routes. Whatever a middleware says beside "continue" lands on the final response, as on Vercel.
 * `merged` are the vercel.json header rules that Vercel puts just before the filesystem in its own build.
 */
async function createRouter({ outputDir }, { merged = [], waitUntil = () => {} } = {}) {
  const { routes, overrides = {} } = configOf({ outputDir });
  const at = routes.findIndex((route) => route.handle === "filesystem");
  const hitAt = routes.findIndex((route) => route.handle === "hit");
  const hit = hitAt === -1 ? [] : routes.slice(hitAt + 1);
  const middleware = (await import(pathToFileURL(path.join(outputDir, "functions", `${NAME}.func`, "index.js")).href)).default;
  const files = new Map();
  const staticDir = path.join(outputDir, "static");
  for (const rel of readdirSync(staticDir, { recursive: true }).map((name) => name.split(path.sep).join("/"))) {
    if (statSync(path.join(staticDir, rel)).isDirectory()) continue;
    const served = `/${overrides[rel]?.path ?? rel}`;
    files.set(served, rel);
    const folder = /^(.*\/)index(?:\.html)?$/.exec(served)?.[1];
    if (folder) for (const name of [folder, folder.slice(0, -1) || "/"]) files.set(name, rel);
  }
  return async function router(sent) {
    const headers = new Headers();
    let calls = 0;
    const respond = (body, status = 200) => ({ calls, status, headers: Object.fromEntries(headers), body });
    const { pathname } = new URL(sent.url);
    for (const route of [...routes.slice(0, at), ...merged]) {
      if (!applies(route, sent)) continue;
      for (const [name, value] of Object.entries(route.headers ?? {})) headers.set(name, value);
      if (isMarques(route)) {
        calls++;
        const response = await middleware(sent, { waitUntil });
        const isPassed = response.headers.get(MIDDLEWARE_NEXT_HEADER) === "1";
        for (const [name, value] of response.headers) if (!name.startsWith("x-middleware-") && !(headers.has(name) && !isPassed)) headers.set(name, value);
        if (!isPassed) return respond(await response.text(), response.status);
      }
      if (route.status !== undefined) return respond("", route.status);
    }
    const rel = files.get(pathname);
    if (rel === undefined) return respond("", 404);
    for (const route of hit) if (applies(route, sent)) for (const [name, value] of Object.entries(route.headers ?? {})) headers.set(name, value);
    return respond(readFileSync(path.join(staticDir, rel), "utf8"));
  };
}

/** Run `fn` with console.log silent, and return the analytics events it logged. Their lines as written are added to `lines`. */
async function loggedEvents(t, fn, lines = []) {
  const log = t.mock.method(console, "log", () => {});
  try {
    await fn();
    await new Promise((resolve) => setImmediate(resolve));
    lines.push(...log.mock.calls.map(({ arguments: [line] }) => line));
    return lines.map((line) => JSON.parse(line));
  } finally {
    log.mock.restore();
  }
}

describe("vercel observation: a site of 150 pages", () => {
  const PATHS = ["/", ...Array.from({ length: 149 }, (_, i) => `/guides/${["liability", "property", "cyber-and-technology"][i % 3]}/${String(i).padStart(3, "0")}-what-it-covers`)];
  const EVERYTHING = { ...ALL_ON, analytics: true, markdown: true, siteOrigin: "https://example.com", agentIpRanges: RANGES };
  const UNENROLLED = ["/_astro/app.js", "/favicon.ico", "/about", "/about/", "/guides", "/guides/liability", `${PATHS[1]}x`, `${PATHS[1]}/more`, `/x${PATHS[1]}`, PATHS[1].toUpperCase()];

  for (const [name, build] of Object.entries(BUILDERS)) {
    test(`${name}: few routes, all within Vercel's limits, and exactly the enrolled pages`, async (t) => {
      const summary = await build(PATHS, EVERYTHING);
      const configText = readFileSync(path.join(summary.outputDir, "config.json"), "utf8");
      const { routes } = JSON.parse(configText);
      const own = routes.filter(isMarques);
      assert.ok(routes.length <= 64, `${routes.length} routes`);
      assert.ok(Buffer.byteLength(configText) < 256 * 1024, `${Buffer.byteLength(configText)} bytes`);
      assert.ok(summary.funcGzipBytes > 0 && summary.funcGzipBytes < EDGE_BUNDLE_LIMIT_BYTES);
      t.diagnostic(`${name}: ${routes.length} routes, ${own.length} of them Marque's, config.json ${Buffer.byteLength(configText)} bytes, function ${summary.funcBytes} bytes, ${summary.funcGzipBytes} after gzip`);
      for (const { src, missing, has, middlewareRawSrc, caseSensitive, methods } of own) {
        assert.ok(src.length <= 512 && middlewareRawSrc.length <= 16 && missing.length <= 14 && has.length === 1);
        assert.deepEqual([caseSensitive, methods], [true, ["GET"]]);
        const keys = missing.map(({ key }) => key);
        for (const key of V03_MISSING.slice(0, 11)) assert.ok(keys.includes(key), key);
      }
      for (const key of SIGNAL_KEYS) assert.deepEqual(own.filter((route) => route.has[0].key === key).flatMap((route) => route.middlewareRawSrc), PATHS, `${key} covers each page once`);
      for (const pathname of UNENROLLED) assert.ok(!own.some((route) => applies(route, request(EVERY_SIGNAL, pathname))), pathname);

      const clients = [
        ["user-agent", { "user-agent": OBSERVED_UA }], ["user-agent", { "user-agent": "Googlebot/2.1" }], ["user-agent", { "user-agent": READER_UA }],
        ["accept", CURL_MARKDOWN], ["signature-agent", CHROME_SIGNED], ["x-vercel-verified-bot", BY_VERCEL], [null, { "user-agent": BROWSER_UA, accept: BROWSER_ACCEPT }],
      ];
      const router = await createRouter(summary);
      const originals = siteFiles(PATHS);
      const outputRouter = name === "prebuilt" ? await createOutputRouter(summary.outputDir) : null;
      await loggedEvents(t, async () => {
        for (const pathname of [PATHS[0], PATHS[1], PATHS[16], PATHS[77], PATHS[149]]) {
          for (const [key, headers] of clients) {
            const matched = own.filter((route) => applies(route, request(headers, pathname)));
            assert.deepEqual(matched.map((route) => route.has[0].key), key === null ? [] : [key]);
            const { calls, status, body } = await router(request(headers, pathname));
            assert.deepEqual([calls, status], [key === null ? 0 : 1, 200], `${pathname} ${key}`);
            if (key !== "accept") assert.equal(body !== originals[fileFor(pathname)], headers["user-agent"] === READER_UA, "only a reader gets a compact page");
            if (outputRouter) {
              const before = outputRouter.middlewareCalls;
              assert.equal((await outputRouter(request(headers, pathname))).status, 200);
              assert.equal(outputRouter.middlewareCalls - before, key === null ? 0 : 1);
            }
          }
        }
        for (const pathname of UNENROLLED) assert.equal((await router(request(EVERY_SIGNAL, pathname))).calls, 0, pathname);
      });
    });
  }
});

describe("vercel observation: a page that Marque passes on keeps the site's headers", () => {
  const PATHS = ["/", "/pricing"];
  const all = (headers) => ({ src: "^/(?:.*)$", headers, continue: true });
  const BEFORE = [all({ "x-frame-options": "DENY", "content-security-policy": "default-src 'self'" }), { src: "^/pricing$", headers: { "x-robots-tag": "noarchive" }, continue: true }];
  const HIT = [all({ "x-site-hit": "1", "x-frame-options": "SAMEORIGIN" })];
  const PASSED = {
    "a crawler": { "user-agent": OBSERVED_UA }, "ChatGPT's agent in a plain browser": CHROME_SIGNED, "an unknown client that asks for Markdown the page does not have": CURL_MARKDOWN,
    "a verified bot": BY_VERCEL, "a reader with Range": { "user-agent": READER_UA, range: "bytes=0-9" }, "a reader with If-None-Match": { "user-agent": READER_UA, "if-none-match": '"x"' },
  };
  // Without Markdown: agents and Accept are still routed, because events say who asked.
  const OPTIONS = { ...ALL_ON, analytics: true, agentIpRanges: RANGES };

  /** What a browser gets, which never meets Marque, is what each of these must get. */
  async function assertKept(t, router, expected, compact = expected) {
    await loggedEvents(t, async () => {
      const browser = await router(request({ "user-agent": BROWSER_UA }));
      assert.deepEqual([browser.calls, browser.headers], [0, expected]);
      for (const [name, headers] of Object.entries(PASSED)) {
        assert.deepEqual(await router(request(headers)), { ...browser, calls: 1 }, name);
      }
      const reader = await router(request({ "user-agent": READER_UA }));
      assert.deepEqual([reader.calls, reader.status, reader.headers["cache-control"]], [1, 200, "private, no-store"]);
      assert.notEqual(reader.body, browser.body);
      for (const [name, value] of Object.entries(compact)) assert.equal(reader.headers[name], value, `the compact page has ${name} too`);
    });
  }

  test("overlay: from routes before the filesystem and in the hit phase", async (t) => {
    const summary = await BUILDERS.overlay(PATHS, OPTIONS, { before: BEFORE, hit: HIT });
    const expected = { "x-frame-options": "SAMEORIGIN", "content-security-policy": "default-src 'self'", "x-robots-tag": "noarchive", "x-site-hit": "1" };
    assert.deepEqual(summary.enrolledSummary.find((entry) => entry.path === "/pricing").responseHeaders, expected, "the function sends what a browser gets");
    // The hit phase never runs for a compact page. In the least favorable order, which this router takes, a route
    // before the filesystem overwrites the function's own value. v0.3 builds are no different.
    await assertKept(t, await createRouter(summary), expected, { ...expected, "x-frame-options": "DENY" });
  });

  test("native: from vercel.json, which Vercel merges in after Marque's routes", async (t) => {
    const assetRoutes = [{ src: "^/_astro/.*$", headers: { "cache-control": "public, max-age=31536000, immutable" }, continue: true }];
    const summary = await BUILDERS.native(PATHS, OPTIONS, { before: BEFORE, assetRoutes });
    const { routes } = configOf(summary);
    assert.deepEqual(routes, [
      { src: `^/${NAME}(?:/.*)?$`, status: 404 }, ...assetRoutes, ...createMiddlewareRoutesForPaths(PATHS, NAME, ALL_ON), { handle: "filesystem" },
    ], "the site's own rules are left for Vercel to add");
    assert.ok(routes.filter(isMarques).every((route) => route.continue === true && !("headers" in route) && !("status" in route) && !("dest" in route)));
    const router = await createRouter(summary, { merged: BEFORE });
    await assertKept(t, router, { "x-frame-options": "DENY", "content-security-policy": "default-src 'self'", "x-robots-tag": "noarchive" });
    assert.deepEqual((await router(request(EVERY_SIGNAL, "/_astro/app.js"))).headers["cache-control"], assetRoutes[0].headers["cache-control"]);
  });

  test("prebuilt: from its own header rules, with the range answered too", async (t) => {
    const summary = await BUILDERS.prebuilt(PATHS, OPTIONS, { before: BEFORE });
    const expected = { "x-frame-options": "DENY", "content-security-policy": "default-src 'self'", "x-robots-tag": "noarchive" };
    await assertKept(t, await createRouter(summary), expected);
    const router = await createOutputRouter(summary.outputDir);
    await loggedEvents(t, async () => {
      const ranged = await router(request(PASSED["a reader with Range"]));
      assert.equal(ranged.status, 206);
      for (const [name, value] of Object.entries(expected)) assert.equal(ranged.headers.get(name), value);
    });
  });

  test("events name an agent verified by its address or by Vercel, and claimed otherwise", async (t) => {
    const router = await createRouter(await BUILDERS.native(PATHS, OPTIONS));
    const events = await loggedEvents(t, async () => {
      for (const headers of [{ "user-agent": OBSERVED_UA }, { "user-agent": OBSERVED_UA, "x-vercel-forwarded-for": "192.0.2.4" }, { "user-agent": OBSERVED_UA, "x-forwarded-for": "192.0.2.4" }, BY_VERCEL, CHROME_SIGNED, { "user-agent": BROWSER_UA, "x-vercel-forwarded-for": "192.0.2.4" }]) {
        await router(request(headers));
      }
    });
    assert.deepEqual(events.map(({ agent }) => [agent.family, agent.verification]), [["GPTBot", "claimed"], ["GPTBot", "verified"], ["GPTBot", "claimed"], ["Googlebot", "verified"], ["ChatGPT-Agent", "claimed"]]);
  });
});

describe("vercel observation: a site's own header routes with Markdown by Accept", () => {
  const rule = (missing) => ({ src: "^/pricing$", missing, headers: { "x-a": "1" }, continue: true });
  const build = (missing, options = {}) => BUILDERS.overlay(["/pricing"], options, { before: [rule(missing)] });
  const BY_ACCEPT = { markdown: true, markdownByAccept: true };
  const refused = /with has\/missing conditions, which compact responses cannot evaluate/;

  test("leaving out the readers is not enough once any client may get Markdown", async () => {
    for (const missing of [[UA], [WIDE], [header("user-agent")]]) {
      for (const options of [{}, { markdown: true }, { markdownByAccept: true }, { observeAgents: true, analytics: true }]) {
        assert.deepEqual((await build(missing, options)).enrolledSummary[0].responseHeaders, {}, JSON.stringify(options));
      }
      await assert.rejects(build(missing, BY_ACCEPT), refused);
      await assert.rejects(build([...missing, header("accept", "text/html")], BY_ACCEPT), refused);
      for (const accept of [ACCEPT, header("accept")]) assert.deepEqual((await build([...missing, accept], BY_ACCEPT)).enrolledSummary[0].responseHeaders, {});
    }
    await assert.rejects(build([ACCEPT], BY_ACCEPT), refused, "readers still match");
    await assert.rejects(build([ACCEPT]), refused);
    // Other methods, and requests core never answers, are no concern of Marque's.
    for (const other of [{ methods: ["POST"] }, { has: [header("cookie")] }]) {
      await assert.doesNotReject(BUILDERS.overlay(["/pricing"], BY_ACCEPT, { before: [{ src: "^/pricing$", headers: { "x-a": "1" }, continue: true, ...other }] }));
    }
  });

  test("the guard rules marqueHeaders() makes with the same options are accepted", async () => {
    for (const options of [{ markdownByAccept: true }, ALL_ON]) {
      const before = marqueHeaders(["/pricing"], [{ key: "x-a", value: "1" }], options)
        .map(({ source, headers, ...conditions }) => ({ src: `^${source}$`, ...conditions, headers: Object.fromEntries(headers.map(({ key, value }) => [key, value])), continue: true }));
      await assert.doesNotReject(BUILDERS.overlay(["/pricing"], { markdown: true, analytics: true, ...options }, { before }));
    }
  });
});

describe("vercel observation: what a build says is on", () => {
  const PATHS = ["/", "/pricing"];
  const POSTHOG = { analyticsPostHog: { siteId: "example.com", host: "us" }, analyticsEnv: "test" };
  const pick = ({ observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges }) => ({ observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges });
  const OFF = { observeAgents: false, markdownByAccept: false, trustVercelVerifiedBot: false, agentIpRanges: false };
  const mixes = Array.from({ length: 32 }, (_, bits) => {
    const [observeAgents, markdown, markdownByAccept, trustVercelVerifiedBot, hasRanges] = [1, 2, 4, 8, 16].map((bit) => Boolean(bits & bit));
    return { observeAgents, markdown, markdownByAccept, trustVercelVerifiedBot, agentIpRanges: hasRanges ? RANGES : null };
  });

  for (const [name, build] of Object.entries(BUILDERS)) {
    test(`${name}: the summary, the routes and the function agree for every mix of options`, async () => {
      for (const [i, analytics] of [{}, { analytics: true }, { analyticsHttp: true }, POSTHOG].entries()) {
        for (const options of i < 2 ? mixes : [mixes[0], mixes[1], mixes[31]]) {
          const label = JSON.stringify({ ...options, ...analytics });
          const summary = await build(PATHS, { ...options, ...analytics });
          const isObserving = options.observeAgents && i > 0;
          const expected = {
            observeAgents: isObserving, markdownByAccept: options.markdown && options.markdownByAccept, trustVercelVerifiedBot: isObserving && options.trustVercelVerifiedBot,
            agentIpRanges: isObserving && options.agentIpRanges !== null ? RANGES_SUMMARY : false,
          };
          assert.deepEqual(pick(summary), expected, label);
          assert.deepEqual(configOf(summary).routes.filter(isMarques), createMiddlewareRoutesForPaths(PATHS, NAME, {
            observeAgents: expected.observeAgents, markdownByAccept: expected.markdownByAccept, trustVercelVerifiedBot: expected.trustVercelVerifiedBot,
          }), label);
          const index = functionFile(summary, "index.js");
          assert.deepEqual(
            ["observeAgents: true", "markdownByAccept: true", "createVercelAgentEvidenceGetter", "readSingleVercelClientIp"].map((text) => index.includes(text)),
            Object.values(expected).map(Boolean), label,
          );
        }
      }
    });

    test(`${name}: with Marque off everything is off, and still checked`, async () => {
      for (const analytics of [{}, { analytics: true }]) {
        const summary = await build(PATHS, { enabled: false, markdown: true, ...ALL_ON, ...analytics, agentIpRanges: RANGES });
        assert.deepEqual(pick(summary), OFF);
        assert.equal(existsSync(path.join(summary.outputDir, "functions")), false);
        for (const enabled of BOOLS) {
          for (const option of Object.keys(ALL_ON)) await assert.rejects(build(PATHS, { enabled, ...analytics, [option]: "true" }), { name: "TypeError", message: `marque: ${option} must be true or false` });
          await assert.rejects(build(PATHS, { enabled, ...analytics, agentIpRanges: { expiresAt: "2027-02-30T00:00:00Z", families: RANGES.families } }), /expiresAt must be a real UTC time/);
          await assert.rejects(build(PATHS, { enabled, ...analytics, agentIpRanges: { ...RANGES, families: { NotABot: ["192.0.2.0/24"] } } }), /not an agent family/);
        }
      }
    });

    test(`${name}: the report says what is on, and what had no effect`, async (t) => {
      const lines = [];
      const log = t.mock.method(console, "log", (text) => { lines.push(text); });
      const everything = { markdown: true, ...ALL_ON, agentIpRanges: RANGES, quiet: false };
      await build(PATHS, { ...everything, analytics: true });
      await build(PATHS, { ...everything, markdown: false });
      await build(PATHS, { ...everything, analytics: true, observeAgents: false });
      await build(PATHS, { quiet: false });
      log.mock.restore();
      const [on, unheard, unobserved, plain] = lines;
      assert.doesNotMatch(on, /no effect/);
      for (const line of [/by Accept {5}on:/, /agents {8}observed, in analytics events only/, /verified bots trusted/, /IP ranges {5}3 of 2 agent families, used until 2999-12-31T23:59:59Z/]) assert.match(on, line);
      for (const line of [/by Accept {5}no effect: Markdown is off/, /agents {8}no effect: analytics is off/, /verified bots no effect: analytics is off/, /IP ranges {5}no effect: analytics is off/]) assert.match(unheard, line);
      for (const line of [/verified bots no effect: agents are not observed/, /IP ranges {5}no effect: agents are not observed/]) assert.match(unobserved, line);
      assert.doesNotMatch(plain, /agents|by Accept|verified bots|IP ranges/);
    });
  }

  test("both commands take the three flags", async (t) => {
    const flags = ["--analytics-json", "--markdown", "--observe-agents", "--markdown-by-accept", "--trust-vercel-verified-bot"];
    const logger = () => ({ lines: [], log(text) { this.lines.push(text); }, error(text) { this.lines.push(text); } });
    const log = t.mock.method(console, "log", () => {});

    const { outputDir } = await BUILDERS.overlay(["/pricing"], { enabled: false });
    const overlayLog = logger();
    assert.equal(await overlayMain(["--output-dir", outputDir, "--paths", "/pricing", ...flags], overlayLog), 0, overlayLog.lines.join("\n"));
    assert.match(overlayLog.lines[0], /agents {8}observed/);

    const root = freshDir();
    const staticDir = writeTree(path.join(root, "dist"), siteFiles(["/pricing"]));
    const prebuiltLog = logger();
    assert.equal(await prebuiltMain(["--static-dir", staticDir, "--out-dir", path.join(root, "out"), "--paths", "/pricing", ...flags], prebuiltLog), 0, prebuiltLog.lines.join("\n"));
    assert.match(log.mock.calls.at(-1).arguments[0], /agents {8}observed/);

    for (const dir of [outputDir, path.join(root, "out", ".vercel", "output")]) {
      assert.deepEqual(configOf({ outputDir: dir }).routes.filter(isMarques), createMiddlewareRoutesForPaths(["/pricing"], NAME, ALL_ON));
    }
    for (const main of [overlayMain, prebuiltMain]) {
      const help = logger();
      assert.equal(await main(["--help"], help), 0);
      for (const flag of flags) assert.ok(help.lines[0].includes(`  ${flag}`), flag);
    }
  });
});

describe("vercel observation: the handler's own fetch", () => {
  test("it carries none of Vercel's bot headers, for a reader or anyone else", async () => {
    assert.deepEqual([...VERCEL_BOT_HEADERS], ["x-vercel-verified-bot", "x-vercel-bot-status", "x-vercel-bot-name", "x-vercel-bot-category", "x-vercel-claimed-bot-name"]);
    const calls = [];
    const upstream = async (sent) => {
      calls.push(sent);
      return new Response(PRICING_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
    };
    const { GET } = createHandler({ paths: ["/pricing"], upstream });
    for (const ua of [READER_UA, BROWSER_UA]) {
      const bot = Object.fromEntries(VERCEL_BOT_HEADERS.map((name) => [name, "true"]));
      const response = await GET(request({ "user-agent": ua, "accept-language": "de", ...bot }, "/api/marque/pricing"));
      assert.equal(response.status, 200);
    }
    assert.equal(calls.length, 2);
    for (const { headers } of calls) {
      for (const name of VERCEL_BOT_HEADERS) assert.equal(headers.has(name), false, name);
      assert.equal(headers.get("accept-language"), "de", "other headers still go on");
      assert.equal(headers.get("x-marque-bypass"), "1");
    }
  });
});

// ---------------------------------------------------------------- what the built function serves, and what it reports

/** A page with a stylesheet and a script, which core removes. */
const sitePage = (title, head, body) => `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${title}</title>${head}
<style>${".card { border: 1px solid #ccc; border-radius: 4px; }\n".repeat(12)}</style>
<script>window.dataLayer = window.dataLayer || []; dataLayer.push({ page: "x" });</script></head>
<body>${body}</body></html>\n`;
const WITH_MARKDOWN = "/coverage";
/** Its own URL is so long that a link to it makes the Markdown larger than the HTML. */
const NO_MARKDOWN = `/${"long-".repeat(40)}name`;
const DAMAGED = "/damaged";
const SERVED_PATHS = [WITH_MARKDOWN, NO_MARKDOWN, DAMAGED];
const COVERAGE_BODY = `<h1>Coverage</h1><p class="lead">General liability covers bodily injury.</p>${Array.from({ length: 8 }, (_, i) =>
  `<div class="card"><h2 class="title">Limit ${i}</h2><p class="text">Up to <strong>$${i + 1},000,000</strong> for each claim.</p></div>`).join("\n")}`;
const COVERAGE_HEAD = '<link rel="canonical" href="https://example.com/coverage"><meta name="robots" content="nofollow">';
const SERVED_FILES = {
  [fileFor(WITH_MARKDOWN)]: sitePage("Coverage", COVERAGE_HEAD, COVERAGE_BODY),
  [fileFor(NO_MARKDOWN)]: sitePage("Short", "", "<p>One plain sentence is all there is on this page.</p>"),
  [fileFor(DAMAGED)]: sitePage("Damaged", "", COVERAGE_BODY),
};
const originalOf = (pathname) => SERVED_FILES[fileFor(pathname)];
const bytesOf = (text) => Buffer.byteLength(text, "utf8");
const everywhere = (headers) => ({ src: "^/(?:.*)$", headers, continue: true });
const SERVED_BEFORE = [
  everywhere({ "x-frame-options": "DENY", "content-security-policy": "default-src 'self'" }),
  { src: `^${WITH_MARKDOWN}$`, headers: { "x-robots-tag": "noarchive, nofollow" }, continue: true },
];
const SERVED_SITE_HEADERS = { "x-frame-options": "DENY", "content-security-policy": "default-src 'self'" };
const PLAIN_BROWSER = { "user-agent": BROWSER_UA, accept: BROWSER_ACCEPT };
const CURL_WANTS_MARKDOWN = { ...CURL_MARKDOWN, "accept-encoding": "gzip, br" };
const BY_ACCEPT_ON = { markdown: true, markdownByAccept: true, siteOrigin: "https://example.com" };
const OBSERVED_ON = { ...BY_ACCEPT_ON, analytics: true, analyticsEnv: "test", observeAgents: true };

/** Spoil one page's Markdown in a built pages.js, and leave its HTML as it was. */
function damageMarkdown({ outputDir }, pathname) {
  const file = path.join(outputDir, "functions", `${NAME}.func`, "pages.js");
  const source = readFileSync(file, "utf8");
  const damaged = source.split("\n").map((line) =>
    (line.startsWith(`  ${JSON.stringify(pathname)}: Object.freeze({"html"`) ? line.replace('"markdown":"', '"markdown":"!') : line)).join("\n");
  assert.notEqual(damaged, source, "the page has Markdown to damage");
  writeFileSync(file, damaged);
}

/** createOutputRouter()'s answers in the shape of createRouter()'s. */
async function createModelRouter({ outputDir }) {
  const router = await createOutputRouter(outputDir);
  return async (sent) => {
    const before = router.middlewareCalls;
    const response = await router(sent);
    return { calls: router.middlewareCalls - before, status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  };
}

/**
 * What Vercel's own build makes of a native output: vercel.json's header rules are merged in just before the filesystem.
 * createOutputRouter() finds an index.html by its folder, and does not know the native build's clean-URL overrides.
 */
function finishNative({ outputDir }) {
  const finished = freshDir();
  cpSync(outputDir, finished, { recursive: true });
  const { overrides, routes, ...config } = configOf({ outputDir });
  const at = routes.findIndex((route) => route.handle === "filesystem");
  writeFileSync(path.join(finished, "config.json"), JSON.stringify({ ...config, routes: [...routes.slice(0, at), ...SERVED_BEFORE, ...routes.slice(at)] }));
  return { outputDir: finished };
}

/** A build of the three pages, and both routers over its output. */
async function serveBuilt(builder, options) {
  const summary = await BUILDERS[builder](SERVED_PATHS, options, { before: SERVED_BEFORE, files: SERVED_FILES });
  if (options.markdown) damageMarkdown(summary, DAMAGED);
  const waits = [];
  const vercel = await createRouter(summary, { merged: builder === "native" ? SERVED_BEFORE : [], waitUntil: (promise) => waits.push(promise) });
  const { default: middleware } = await import(pathToFileURL(path.join(summary.outputDir, "functions", `${NAME}.func`, "index.js")).href);
  return { summary, vercel, waits, middleware, routers: { "Vercel's order": vercel, createOutputRouter: await createModelRouter(builder === "native" ? finishNative(summary) : summary) } };
}

/** The static file exactly as a browser gets it, which never meets Marque, but with the function asked first. */
async function assertUntouched(router, headers, pathname, label) {
  const browser = await router(request(PLAIN_BROWSER, pathname));
  assert.deepEqual([browser.calls, browser.status, browser.body], [0, 200, originalOf(pathname)], label);
  assert.deepEqual(await router(request(headers, pathname)), { ...browser, calls: 1 }, label);
}

/** An event without its time, once it has passed the schema's own check. */
function checked(event) {
  assert.deepEqual(validateAnalyticsEvent(event), { ok: true }, JSON.stringify(event));
  const { ts, ...rest } = event;
  return rest;
}
const agentOf = (family, kind, verification, prefersMarkdown) => ({ schema: "marque.agent.v1", family, kind, verification, prefersMarkdown });
const UNKNOWN_AGENT = agentOf(null, "unknown", "unknown", true);
const observation = ({ page = WITH_MARKDOWN, ...fields }) => ({
  schema: "marque.agent_observation.v1", environment: "test", adapter: "vercel", page, result: "original", format: null,
  htmlBytesBefore: null, htmlBytesAfter: null, ...fields,
});

/** Set these environment variables, or remove those that are undefined, while `fn` runs. */
async function withSettings(settings, fn) {
  const before = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  const apply = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(settings);
  try {
    return await fn();
  } finally {
    apply(before);
  }
}

describe("vercel observation: an unknown client that asks for Markdown, on built outputs", () => {
  /** The Markdown answer, whole: the headers Marque sets, what the page's head says, and the site's own. */
  function assertMarkdown({ calls, status, headers, body }, label) {
    assert.deepEqual([calls, status], [1, 200], label);
    assert.deepEqual(headers, {
      ...SERVED_SITE_HEADERS, "content-type": "text/markdown; charset=utf-8", "cache-control": "private, no-store", vary: "User-Agent, Accept",
      "x-content-type-options": "nosniff", link: '<https://example.com/coverage>; rel="canonical"', "x-robots-tag": "noarchive, nofollow",
    }, label);
    assert.match(body, /^# Coverage$/m, label);
    assert.doesNotMatch(body, /<(?:html|style|script|div)/, label);
  }

  for (const builder of Object.keys(BUILDERS)) {
    test(`${builder}: it gets Markdown or the original page, and without observeAgents no event`, async (t) => {
      const { summary, routers, middleware } = await serveBuilt(builder, { ...BY_ACCEPT_ON, analytics: true });
      assert.deepEqual(summary.enrolledSummary.map(({ markdownBytes }) => markdownBytes === null), [false, true, false]);
      const events = await loggedEvents(t, async () => {
        for (const [name, router] of Object.entries(routers)) {
          assertMarkdown(await router(request(CURL_WANTS_MARKDOWN, WITH_MARKDOWN)), name);
          for (const pathname of [NO_MARKDOWN, DAMAGED]) await assertUntouched(router, CURL_WANTS_MARKDOWN, pathname, `${name} ${pathname}`);
        }
        for (const pathname of [NO_MARKDOWN, DAMAGED]) {
          const passed = await middleware(request(CURL_WANTS_MARKDOWN, pathname));
          assert.deepEqual([passed.status, passed.body, [...passed.headers]], [200, null, [[MIDDLEWARE_NEXT_HEADER, "1"]]]);
        }
      });
      assert.deepEqual(events, [], "only readers are counted");
      const readers = await loggedEvents(t, () => routers.createOutputRouter(request({ "user-agent": READER_UA }, WITH_MARKDOWN)));
      assert.deepEqual(readers.map(({ schema, reader, agent }) => [schema, reader, agent]), [["marque.response.v1", "Claude-User", undefined]]);
    });

    test(`${builder}: with observeAgents each request is one observation`, async (t) => {
      const { summary, routers } = await serveBuilt(builder, { ...OBSERVED_ON, metrics: true });
      const { rawBytes, markdownBytes, compressed } = summary.enrolledSummary[0];
      const noSizes = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
      for (const [name, router] of Object.entries(routers)) {
        const events = await withSettings({ VERCEL_REGION: "iad1" }, () => loggedEvents(t, async () => {
          const served = await router(request(CURL_WANTS_MARKDOWN, WITH_MARKDOWN));
          assertMarkdown(served, name);
          assert.deepEqual([rawBytes, markdownBytes], [bytesOf(originalOf(WITH_MARKDOWN)), bytesOf(served.body)]);
          await assertUntouched(router, CURL_WANTS_MARKDOWN, NO_MARKDOWN, name);
          await assertUntouched(router, CURL_WANTS_MARKDOWN, DAMAGED, name);
        }));
        assert.equal(events.length, 3, "none for the browsers");
        const measured = events.map((event) => {
          const { metrics: { processingUs, ...metrics }, ...rest } = checked(event);
          assert.ok(Number.isSafeInteger(processingUs) && processingUs > 0, `${processingUs}`);
          return { ...rest, metrics };
        });
        const metrics = { schema: "marque.metrics.v1", format: null, region: "iad1", ...noSizes };
        assert.deepEqual(measured, [
          observation({
            agent: UNKNOWN_AGENT, result: "compact", reason: "prebuilt", format: "markdown", htmlBytesBefore: rawBytes, htmlBytesAfter: markdownBytes,
            metrics: { ...metrics, format: "markdown", compression: "br", compressedBytesBefore: compressed.raw.br, compressedBytesAfter: compressed.markdown.br },
          }),
          observation({ page: NO_MARKDOWN, agent: UNKNOWN_AGENT, reason: "markdown_unavailable", metrics }),
          observation({ page: DAMAGED, agent: UNKNOWN_AGENT, result: "error", reason: "adapter_error", metrics }),
        ], name);
      }
    });

    test(`${builder}: a reader still gets compact HTML where there is no usable Markdown`, async (t) => {
      const { routers } = await serveBuilt(builder, OBSERVED_ON);
      for (const [name, router] of Object.entries(routers)) {
        const events = await loggedEvents(t, async () => {
          for (const pathname of [NO_MARKDOWN, DAMAGED]) {
            const { calls, headers, body } = await router(request({ "user-agent": READER_UA, accept: "text/markdown" }, pathname));
            assert.deepEqual([calls, headers["content-type"], headers["cache-control"]], [1, "text/html; charset=utf-8", "private, no-store"], name);
            assert.ok(body.length < originalOf(pathname).length);
          }
        });
        assert.deepEqual(events.map((event) => checked(event)).map(({ schema, result, reason, format }) => [schema, result, reason, format]),
          Array(2).fill(["marque.response.v1", "compact", "prebuilt", "html"]));
      }
    });

    test(`${builder}: markdownByAccept without markdown does nothing`, async (t) => {
      const { summary, vercel, middleware } = await serveBuilt(builder, { markdown: false, markdownByAccept: true, analytics: true });
      assert.equal(summary.markdownByAccept, false);
      const events = await loggedEvents(t, async () => {
        const browser = await vercel(request(PLAIN_BROWSER, WITH_MARKDOWN));
        assert.deepEqual(await vercel(request(CURL_WANTS_MARKDOWN, WITH_MARKDOWN)), browser);
        assert.deepEqual([browser.calls, browser.body], [0, originalOf(WITH_MARKDOWN)]);
        // Even if a request got there.
        assert.deepEqual([...(await middleware(request(CURL_WANTS_MARKDOWN, WITH_MARKDOWN))).headers], [[MIDDLEWARE_NEXT_HEADER, "1"]]);
      });
      assert.deepEqual(events, []);
    });
  }
});

describe("vercel observation: who else gets what, on built outputs", () => {
  const NAVIGATION = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1", "upgrade-insecure-requests": "1" };
  const named = (token) => ({ "user-agent": `Mozilla/5.0 (compatible; ${token}/1.0; +https://example.com/bot)` });
  const SIGNED_CHROME = { "user-agent": BROWSER_UA, "signature-agent": SIGNED_BY };
  const CLAUDE = { "user-agent": READER_UA };
  const VERIFIED_GPTBOT = { "x-vercel-verified-bot": "true", "x-vercel-bot-status": "verified", "x-vercel-bot-name": "gptbot" };
  const ACCEPT_HTML = { accept: BROWSER_ACCEPT };
  const ACCEPT_MARKDOWN = { accept: "text/markdown" };

  /** [name, headers, family, kind, why it does not get Markdown when it asks] */
  const NEVER_REWRITTEN = [
    ["ChatGPT's agent in a plain browser", SIGNED_CHROME, "ChatGPT-Agent", "browser", "interactive_agent"],
    ["GPTBot", named("GPTBot"), "GPTBot", "training", "crawler_not_eligible"],
    ["ClaudeBot", named("ClaudeBot"), "ClaudeBot", "training", "crawler_not_eligible"],
    ["OAI-SearchBot", named("OAI-SearchBot"), "OAI-SearchBot", "search", "crawler_not_eligible"],
    ["Googlebot", named("Googlebot"), "Googlebot", "search", "crawler_not_eligible"],
  ];
  const FETCHERS = [["Google-NotebookLM", "Google-GeminiNotebook"], ["ExaUser", "ExaUser"], ["FirecrawlAgent", "FirecrawlAgent"]];

  for (const builder of Object.keys(BUILDERS)) {
    test(`${builder}: browsers, interactive agents and crawlers always get the original page`, async (t) => {
      const { routers } = await serveBuilt(builder, OBSERVED_ON);
      for (const [name, router] of Object.entries(routers)) {
        const seen = await loggedEvents(t, async () => {
          await assertUntouched(router, { "user-agent": BROWSER_UA, ...ACCEPT_MARKDOWN, ...NAVIGATION }, WITH_MARKDOWN, `${name}: navigation`);
          for (const [who, headers] of NEVER_REWRITTEN) {
            for (const accept of [ACCEPT_MARKDOWN, ACCEPT_HTML, {}]) await assertUntouched(router, { ...headers, ...accept }, WITH_MARKDOWN, `${name}: ${who}`);
          }
          await assertUntouched(router, { ...CURL_MARKDOWN, "if-none-match": '"x"' }, WITH_MARKDOWN, `${name}: conditional`);
        });
        assert.deepEqual(seen.map(checked), [
          observation({ agent: UNKNOWN_AGENT, reason: "navigation_request" }),
          ...NEVER_REWRITTEN.flatMap(([, , family, kind, reason]) => [
            observation({ agent: agentOf(family, kind, "claimed", true), reason }),
            ...Array(2).fill(observation({ agent: agentOf(family, kind, "claimed", false), reason: "markdown_not_preferred" })),
          ]),
          observation({ agent: UNKNOWN_AGENT, reason: "request_bypass" }),
        ], name);
      }
    });

    test(`${builder}: a fetcher gets Markdown when it asks for it, and never compact HTML`, async (t) => {
      const { routers } = await serveBuilt(builder, OBSERVED_ON);
      for (const [name, router] of Object.entries(routers)) {
        for (const [token, family] of FETCHERS) {
          const events = await loggedEvents(t, async () => {
            await assertUntouched(router, { ...named(token), ...ACCEPT_HTML }, WITH_MARKDOWN, `${name}: ${token}`);
            const { calls, headers } = await router(request({ ...named(token), ...ACCEPT_MARKDOWN }, WITH_MARKDOWN));
            assert.deepEqual([calls, headers["content-type"]], [1, "text/markdown; charset=utf-8"], token);
          });
          assert.deepEqual(events.map(checked).map(({ schema, agent, result, reason, format }) => [schema, agent, result, reason, format]), [
            ["marque.agent_observation.v1", agentOf(family, "fetcher", "claimed", false), "original", "markdown_not_preferred", null],
            ["marque.agent_observation.v1", agentOf(family, "fetcher", "claimed", true), "compact", "prebuilt", "markdown"],
          ]);
        }
      }
    });

    test(`${builder}: readers get compact pages and response events, and the original on conflicting evidence`, async (t) => {
      const { routers } = await serveBuilt(builder, { ...OBSERVED_ON, trustVercelVerifiedBot: true });
      for (const [name, router] of Object.entries(routers)) {
        for (const family of ["ChatGPT-User", "Claude-User", "Perplexity-User"]) {
          const events = await loggedEvents(t, async () => {
            for (const [accept, type] of [[ACCEPT_HTML, "text/html"], [ACCEPT_MARKDOWN, "text/markdown"]]) {
              const { calls, headers, body } = await router(request({ ...named(family), ...accept }, WITH_MARKDOWN));
              assert.deepEqual([calls, headers["content-type"], headers["cache-control"]], [1, `${type}; charset=utf-8`, "private, no-store"], name);
              assert.notEqual(body, originalOf(WITH_MARKDOWN));
            }
          });
          assert.deepEqual(events.map(checked).map(({ schema, reader, agent, result, format }) => [schema, reader, agent, result, format]), [
            ["marque.response.v1", family, agentOf(family, "reader", "claimed", false), "compact", "html"],
            ["marque.response.v1", family, agentOf(family, "reader", "claimed", true), "compact", "markdown"],
          ]);
        }
        const conflicts = await loggedEvents(t, async () => {
          for (const accept of [ACCEPT_HTML, ACCEPT_MARKDOWN]) {
            await assertUntouched(router, { ...CLAUDE, ...accept, "signature-agent": SIGNED_BY }, WITH_MARKDOWN, `${name}: signed by another agent`);
            await assertUntouched(router, { ...CLAUDE, ...accept, ...VERIFIED_GPTBOT }, WITH_MARKDOWN, `${name}: verified as a crawler`);
          }
        });
        assert.deepEqual(conflicts.map(checked).map(({ schema, reader, agent, result, reason }) => [schema, reader, agent.family, result, reason]),
          Array(4).fill(["marque.response.v1", "Claude-User", null, "original", "request_bypass"]));
      }
    });

    test(`${builder}: without Markdown an observed agent's event says only that the page was not optimized`, async (t) => {
      const { vercel } = await serveBuilt(builder, { analytics: true, analyticsEnv: "test", observeAgents: true });
      const events = await loggedEvents(t, async () => {
        for (const [who, headers] of NEVER_REWRITTEN) await assertUntouched(vercel, { ...headers, ...ACCEPT_MARKDOWN }, WITH_MARKDOWN, who);
      });
      assert.deepEqual(events.map(checked), NEVER_REWRITTEN.map(([, , family, kind]) =>
        observation({ agent: agentOf(family, kind, "claimed", true), reason: "not_optimized" })));
    });
  }

  test("a verified bot in a plain browser is counted, and gets nothing for being verified", async (t) => {
    const OPERATOR = { "x-vercel-verified-bot": "true", "x-vercel-bot-status": "verified", "x-vercel-bot-name": "chatgpt-operator" };
    const { summary, routers } = await serveBuilt("native", { ...OBSERVED_ON, trustVercelVerifiedBot: true });
    const headers = { ...PLAIN_BROWSER, ...OPERATOR };
    const matched = configOf(summary).routes.filter((route) => isMarques(route) && applies(route, request(headers, WITH_MARKDOWN)));
    assert.deepEqual(matched.map((route) => route.has[0].key), ["x-vercel-verified-bot"]);
    for (const [name, router] of Object.entries(routers)) {
      const events = await loggedEvents(t, async () => {
        await assertUntouched(router, headers, WITH_MARKDOWN, name);
        // Verified as a reader, but the request itself does not say so.
        await assertUntouched(router, { ...headers, "x-vercel-bot-name": "claude-user" }, WITH_MARKDOWN, name);
      });
      assert.deepEqual(events.map(checked), [["ChatGPT-Agent", "browser"], ["Claude-User", "reader"]].map(([family, kind]) =>
        observation({ agent: agentOf(family, kind, "verified", false), reason: "markdown_not_preferred" })));
    }
  });

  test("an address in a published range verifies the agent the request names, and never reaches an event", async (t) => {
    const ADDRESS = "192.0.2.77";
    const from = (more) => ({ ...named("GPTBot"), ...more });
    const cases = [
      [RANGES, from({ "x-vercel-forwarded-for": ADDRESS }), "verified"],
      [RANGES, from({ "x-forwarded-for": ADDRESS }), "claimed"],
      [RANGES, from({ "x-vercel-forwarded-for": `${ADDRESS}, ${ADDRESS}` }), "claimed"],
      [RANGES, from({ "x-vercel-forwarded-for": "203.0.113.9" }), "claimed"],
      [{ ...RANGES, expiresAt: "2020-01-01T00:00:00Z" }, from({ "x-vercel-forwarded-for": ADDRESS }), "claimed"],
    ];
    const built = new Map();
    for (const [ranges, headers, verification] of cases) {
      if (!built.has(ranges)) built.set(ranges, await serveBuilt("native", { ...OBSERVED_ON, agentIpRanges: ranges }));
      for (const [name, router] of Object.entries(built.get(ranges).routers)) {
        const lines = [];
        const events = await loggedEvents(t, async () => {
          await assertUntouched(router, headers, WITH_MARKDOWN, name);
          const browser = await router(request({ ...PLAIN_BROWSER, "x-vercel-forwarded-for": ADDRESS }, WITH_MARKDOWN));
          assert.deepEqual([browser.calls, browser.body], [0, originalOf(WITH_MARKDOWN)], "an address alone names nobody");
        }, lines);
        assert.deepEqual(events.map(checked), [observation({ agent: agentOf("GPTBot", "training", verification, false), reason: "markdown_not_preferred" })], JSON.stringify(headers));
        assert.equal(lines.length, 1);
        assert.doesNotMatch(lines[0], /192\.0\.2|203\.0\.113/, "no address");
      }
    }
  });
});

describe("vercel observation: the real sinks of a built function", () => {
  const POSTHOG_TOKEN = "phc_test_project_token_0123456789";
  const COLLECTOR = "https://collector.example/events";
  const SETTINGS = {
    VERCEL_ENV: "preview", VERCEL_REGION: "iad1", MARQUE_TEST_RUN_ID: undefined, MARQUE_POSTHOG_TOKEN: POSTHOG_TOKEN,
    MARQUE_ANALYTICS_URL: COLLECTOR, MARQUE_ANALYTICS_TOKEN: "collector-token-0123456789",
  };
  const SINKS = {
    PostHog: { analytics: false, analyticsPostHog: { siteId: "example.com", host: "us" } },
    HTTP: { analytics: false, analyticsHttp: true },
  };
  const VISITS = [{ "user-agent": READER_UA }, { "user-agent": OBSERVED_UA }, CURL_WANTS_MARKDOWN];

  /** Send the three visits with `reply` as the network, and wait for every delivery. */
  async function visit(t, sink, reply) {
    const { vercel, waits } = await serveBuilt("overlay", { ...OBSERVED_ON, ...SINKS[sink], metrics: true });
    const sent = [];
    const errors = t.mock.method(console, "error", () => {});
    const fetched = t.mock.method(globalThis, "fetch", async (url, init) => {
      sent.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return reply(init);
    });
    try {
      return await withSettings(SETTINGS, async () => {
        const responses = await Promise.all(VISITS.map((headers) => vercel(request(headers, WITH_MARKDOWN))));
        await Promise.all(waits);
        return { responses, sent, waits, errors: errors.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)) };
      });
    } finally {
      fetched.mock.restore();
      errors.mock.restore();
    }
  }

  function assertServed(responses) {
    assert.deepEqual(responses.map(({ calls, status, headers }) => [calls, status, headers["content-type"]]), [
      [1, 200, "text/html; charset=utf-8"], [1, 200, undefined], [1, 200, "text/markdown; charset=utf-8"], // createRouter() gives static files no type
    ]);
    assert.notEqual(responses[0].body, originalOf(WITH_MARKDOWN));
    assert.equal(responses[1].body, originalOf(WITH_MARKDOWN));
  }

  test("PostHog gets one event for each visit, under two names", async (t) => {
    const { responses, sent, errors } = await visit(t, "PostHog", async () => Response.json({ status: "Ok" }));
    assertServed(responses);
    assert.deepEqual(errors, []);
    assert.deepEqual(sent.map(({ url }) => url), Array(3).fill("https://us.i.posthog.com/i/v0/e/"));
    const bodyFor = (id) => {
      const found = sent.filter(({ body }) => body.distinct_id === `marque:v1:example.com:test:${id}`);
      assert.equal(found.length, 1, id);
      assert.equal(found[0].body.api_key, POSTHOG_TOKEN);
      return found[0].body;
    };
    const pick = (properties, expected) => Object.fromEntries(Object.keys(expected).map((name) => [name, properties[name]]));

    const reader = bodyFor("Claude-User");
    assert.equal(reader.event, "marque_reader_response");
    const ofReader = {
      marque_schema: "marque.response.v1", marque_reader: "Claude-User", marque_agent_schema: "marque.agent.v1", marque_agent_family: "Claude-User",
      marque_agent_kind: "reader", marque_agent_verification: "claimed", marque_prefers_markdown: false, marque_result: "compact", marque_format: "html",
    };
    assert.deepEqual(pick(reader.properties, ofReader), ofReader);

    const observed = bodyFor("agent:GPTBot");
    assert.equal(observed.event, "marque_agent_observation");
    const ofObserved = {
      marque_schema: "marque.agent_observation.v1", marque_agent_family: "GPTBot", marque_agent_kind: "training", marque_agent_verification: "claimed",
      marque_prefers_markdown: false, marque_result: "original", marque_reason: "markdown_not_preferred",
    };
    assert.deepEqual(pick(observed.properties, ofObserved), ofObserved);

    const unknown = bodyFor("agent:unknown");
    assert.equal(unknown.event, "marque_agent_observation");
    const ofUnknown = {
      marque_agent_kind: "unknown", marque_agent_verification: "unknown", marque_prefers_markdown: true, marque_result: "compact", marque_reason: "prebuilt",
      marque_format: "markdown", marque_region: "iad1", marque_compression: "br", marque_html_bytes_after: bytesOf(responses[2].body),
    };
    assert.deepEqual(pick(unknown.properties, ofUnknown), ofUnknown);
    assert.ok(!("marque_agent_family" in unknown.properties));
    for (const { properties } of [observed, unknown]) assert.ok(!("marque_reader" in properties), "never counted as a reader");
  });

  test("an HTTP collector gets each event as it is", async (t) => {
    const { responses, sent, errors } = await visit(t, "HTTP", async (init) =>
      new Response(null, { status: 204, headers: { "idempotency-key": new Headers(init.headers).get("idempotency-key") } }));
    assertServed(responses);
    assert.deepEqual(errors, []);
    assert.deepEqual(sent.map(({ url }) => url), Array(3).fill(COLLECTOR));
    assert.deepEqual(sent.map(({ body }) => checked(body)).map(({ schema, agent, result }) => `${schema} ${agent.family} ${result}`).sort(), [
      "marque.agent_observation.v1 GPTBot original", "marque.agent_observation.v1 null compact", "marque.response.v1 Claude-User compact",
    ]);
  });

  const OUTAGES = { "answers 503": async () => new Response("down", { status: 503 }), "cannot be reached": async () => { throw new Error("outage"); } };
  for (const sink of Object.keys(SINKS)) {
    for (const [what, reply] of Object.entries(OUTAGES)) {
      test(`${sink} ${what}: every page is served all the same`, async (t) => {
        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
          const { responses, sent, waits, errors } = await visit(t, sink, reply);
          assertServed(responses);
          assert.deepEqual([waits.length, sent.length], [3, 9], "one try and two retries each, none of which a client waits for");
          assert.equal(errors.length, 3);
          await new Promise((resolve) => setImmediate(resolve));
          assert.deepEqual(unhandled, []);
        } finally {
          process.off("unhandledRejection", onUnhandled);
        }
      });
    }
  }
});

describe("vercel observation: evidence in createPrebuiltMiddleware", () => {
  const PAGES = { "/pricing": { html: "<p>compact</p>", bytesBefore: 99, bytesAfter: 14, markdown: "compact", markdownBytesAfter: 7 } };
  const GPTBOT = Object.freeze({ host: Object.freeze({ verified: true, family: "GPTBot" }) });
  const create = (getAgentEvidence, options = {}) => {
    const events = [];
    const middleware = createPrebuiltMiddleware({
      paths: ["/pricing"], pages: PAGES, markdown: true, markdownByAccept: true, prefersMarkdown, observeAgents: true, getAgentEvidence,
      analytics: (event) => { events.push(event); }, createCollector: createAnalyticsCollector, ...options,
    });
    return { events, send: async (headers, ...rest) => (await middleware(request(headers, ...rest))).headers.get("content-type") };
  };
  const READER = { "user-agent": READER_UA };

  test("it is asked for once, for the collector and for core together, with or without an answer", async () => {
    const answers = [GPTBOT, undefined, null, 7, "x", [], () => {}, {}, { then: 1 }, Promise.resolve(GPTBOT), Promise.reject(new Error("late")), { get then() { throw new Error("x"); } }];
    for (const [i, answer] of answers.entries()) {
      for (const analyticsOption of [{}, { analytics: undefined, analyticsForRequest: () => () => {} }, { analytics: false }]) {
        let asked = 0;
        const { send } = create(() => { asked++; return answer; }, analyticsOption);
        assert.equal(await send(READER), i === 0 ? null : "text/html; charset=utf-8", `answer ${i}`);
        assert.equal(asked, 1, `answer ${i}`);
        await send(READER, "/pricing", "HEAD");
        await send(READER, "/other");
        await send({ ...READER, "x-marque-bypass": "1" });
        assert.equal(asked, 1, "not for a request that is never counted or answered");
      }
    }
    let asked = 0;
    const { send, events } = create(() => { asked++; throw new Error("x"); });
    assert.equal(await send(READER), "text/html; charset=utf-8");
    assert.deepEqual([asked, events.length, events[0].agent.verification], [1, 1, "claimed"]);
  });

  const HTML = "text/html; charset=utf-8";
  const COUNTED = { analytics: undefined, analyticsForRequest: undefined };

  test("it refuses a conflicting reader whatever the other options say, and is asked for once", async () => {
    for (const family of ["GPTBot", "ChatGPT-Agent"]) {
      for (const observeAgents of BOOLS) {
        for (const markdown of BOOLS) {
          for (const markdownByAccept of BOOLS) {
            for (const counted of BOOLS) {
              const options = { observeAgents, markdown, markdownByAccept, ...(counted ? {} : { analytics: false }) };
              const label = JSON.stringify({ family, ...options });
              let asked = 0;
              let evidence = { host: { verified: true, family } };
              const { send, events } = create(() => { asked++; return evidence; }, options);
              assert.equal(await send(READER), null, label);
              assert.equal(asked, 1, label);
              assert.deepEqual(events.map(({ result, reason }) => [result, reason]), counted ? [["original", "request_bypass"]] : [], label);
              evidence = undefined;
              assert.equal(await send(READER), HTML, label);
              assert.equal(asked, 2, label);
            }
          }
        }
      }
    }
  });

  test("a refused request is passed on with one header and nothing else", async () => {
    const middleware = createPrebuiltMiddleware({
      paths: ["/pricing"], pages: PAGES, analytics: false, observeAgents: false, markdownByAccept: false, getAgentEvidence: () => GPTBOT,
    });
    const response = await middleware(request(READER));
    assert.deepEqual([response.status, response.body, [...response.headers]], [200, null, [[MIDDLEWARE_NEXT_HEADER, "1"]]]);
  });

  test("no answer, an error or a late one is asked for once, and costs nobody the page", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const late = () => Promise.reject(new Error("late"));
      const answers = {
        nothing: () => undefined, "an error": () => { throw new Error("x"); }, "a rejection": late, "a field that is a rejection": () => ({ host: late() }),
        "a field that cannot be read": () => ({ get host() { throw new Error("x"); } }),
      };
      for (const [what, answer] of Object.entries(answers)) {
        for (const observeAgents of BOOLS) {
          for (const analytics of [{}, { analytics: false }]) {
            const label = JSON.stringify({ what, observeAgents, ...analytics });
            let asked = 0;
            const { send, events } = create(() => { asked++; return answer(); }, { observeAgents, ...analytics });
            assert.equal(await send(READER), HTML, label);
            assert.equal(asked, 1, label);
            assert.deepEqual(events.map(({ result, agent }) => [result, agent?.verification]),
              analytics.analytics === false ? [] : [["compact", observeAgents ? "claimed" : undefined]], label);
          }
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("evidence inside analytics is for events alone, and never changes a response", async () => {
    for (const perRequest of BOOLS) {
      const events = [];
      let askedForEvents = 0;
      const own = { onEvent: (event) => { events.push(event); }, getAgentEvidence: () => { askedForEvents++; return GPTBOT; } };
      const analytics = perRequest ? { ...COUNTED, analyticsForRequest: () => own } : { analytics: own };
      const alone = create(undefined, analytics);
      const silent = create(undefined, { analytics: false });
      for (const accept of ["text/html", "text/markdown"]) {
        const type = await alone.send({ ...READER, accept });
        assert.equal(type, `${accept}; charset=utf-8`);
        assert.equal(type, await silent.send({ ...READER, accept }));
      }
      assert.equal(askedForEvents, 2);
      assert.deepEqual(events.map(checked).map(({ agent, result, format }) => [agent, result, format]), [
        [agentOf(null, "unknown", "unknown", false), "compact", "html"], [agentOf(null, "unknown", "unknown", true), "compact", "markdown"],
      ], "the conflict is only recorded");

      const unobserved = create(undefined, { ...analytics, observeAgents: false });
      assert.equal(await unobserved.send(READER), HTML);
      assert.equal(askedForEvents, 2, "no event has a use for it");
    }
  });

  test("with both, each is asked once, for its own purpose", async () => {
    const claude = { host: { verified: true, family: "Claude-User" } };
    for (const [forServing, forEvents, type, family] of [[claude, GPTBOT, HTML, null], [GPTBOT, claude, null, "Claude-User"]]) {
      const events = [];
      const asked = [];
      const { send } = create(() => { asked.push("serving"); return forServing; }, {
        analytics: { onEvent: (event) => { events.push(event); }, getAgentEvidence: () => { asked.push("events"); return forEvents; } },
      });
      assert.equal(await send(READER), type);
      assert.deepEqual(asked.sort(), ["events", "serving"]);
      assert.deepEqual(events.map(({ agent }) => agent.family), [family]);
    }
  });

  test("a query string is named before a cf-access header, as core names it, and conflicting evidence after", async () => {
    const other = { "cf-access-other": "x" };
    for (const observeAgents of BOOLS) {
      const { send, events } = create(() => GPTBOT, { observeAgents });
      for (const [headers, pathname] of [[other, "/pricing?a=1"], [{ cookie: "a=b" }, "/pricing?a=1"], [other], [{ ...other, "if-none-match": '"x"' }]]) {
        assert.equal(await send({ ...READER, ...headers }, pathname), null);
      }
      assert.deepEqual(events.map(({ reason }) => reason), ["query_string", "query_string", "unsafe_request_header", "unsafe_request_header"]);
    }
    const { send, events } = create(undefined);
    await send({ "user-agent": OBSERVED_UA, ...other });
    await send({ "user-agent": OBSERVED_UA, ...other }, "/pricing?a=1");
    assert.deepEqual(events.map(({ agent, reason }) => [agent.family, reason]), [["GPTBot", "unsafe_request_header"], ["GPTBot", "query_string"]]);
  });

  test("it can refuse a request, never grant one, and never change an option", async () => {
    const claude = { host: { verified: true, family: "Claude-User" } };
    for (const accept of ["text/html", "text/markdown"]) assert.equal(await create(() => GPTBOT).send({ ...READER, accept }), null, "it contradicts the reader");
    assert.equal(await create(() => claude).send(READER), "text/html; charset=utf-8");
    assert.equal(await create(() => claude).send({ "user-agent": BROWSER_UA }), null, "verified, but the request does not name a reader");
    const off = create(() => ({ markdown: true, markdownByAccept: true }), { markdown: false });
    assert.equal(await off.send(CURL_MARKDOWN), null);
    assert.equal(await off.send({ ...READER, accept: "text/markdown" }), "text/html; charset=utf-8");
    // With Markdown on for readers only, nothing but the evidence could let an unknown client in.
    assert.equal(await create(() => ({ markdownByAccept: true }), { markdownByAccept: false }).send(CURL_MARKDOWN), null);
    assert.equal(await create(() => ({ markdown: false, markdownByAccept: false })).send(CURL_MARKDOWN), "text/markdown; charset=utf-8");
  });

  test("a refused reader is a bypass for any collector, and another agent keeps core's own reason", async () => {
    const reasons = [];
    const createCollector = () => ({
      startRequest: (incoming) => ({
        reader: incoming.headers.get("user-agent") === READER_UA ? "Claude-User" : null,
        recordBypassResponse: (_response, _request, _paths, { reason }) => { reasons.push(reason); },
      }),
    });
    const { send } = create(undefined, { createCollector });
    const navigation = { "sec-fetch-mode": "navigate" };
    for (const headers of [{ ...READER, ...navigation }, { ...CURL_MARKDOWN, ...navigation }]) assert.equal(await send(headers), null);
    assert.deepEqual(reasons, ["request_bypass", "navigation_request"]);
  });

  test("a site's own prefersMarkdown has the last word, and never means compact HTML for an unknown client", async () => {
    const { send, events } = create(undefined, { prefersMarkdown: () => false });
    assert.equal(await send(CURL_MARKDOWN), null);
    assert.deepEqual(events.map(({ result, reason, format }) => [result, reason, format]), [["original", "markdown_not_preferred", null]]);
  });
});

describe("vercel observation: createServingEvidenceReader", () => {
  const { EVIDENCE_KEYS, NO_EVIDENCE, SERVING_EVIDENCE_KEYS, createServingEvidenceReader } = contracts;

  test("there is no reader when there is nobody to ask, and only a function can be asked", () => {
    for (const none of [undefined, {}, { getAgentEvidence: undefined }, { getAgentEvidence: null }, { trustVercelVerifiedBot: false }]) assert.equal(createServingEvidenceReader(none), null);
    for (const getAgentEvidence of [false, 0, "", "x", {}, []]) {
      assert.throws(() => createServingEvidenceReader({ getAgentEvidence }), { name: "TypeError", message: "marque: getAgentEvidence must be a function" });
    }
    assert.deepEqual([SERVING_EVIDENCE_KEYS, EVIDENCE_KEYS], [["host", "verifiedSignature", "verifySignature"], ["host", "verifiedSignature", "verifySignature", "clientIp", "ipRanges"]]);
    for (const value of [SERVING_EVIDENCE_KEYS, EVIDENCE_KEYS, NO_EVIDENCE]) assert.ok(Object.isFrozen(value));
  });

  test("core gets what it serves by, the collector all of it, and both the same check", () => {
    const sent = request();
    const given = [];
    const host = { verified: true, family: "GPTBot" };
    const raw = { host, clientIp: "192.0.2.1", ipRanges: {}, markdown: true, onDecision() {}, verifySignature(...args) { given.push([this, args]); return host; } };
    const { serving, analytics, failed } = createServingEvidenceReader({ getAgentEvidence: () => raw })(sent);
    assert.deepEqual([Object.keys(serving), Object.keys(analytics), failed], [["host", "verifySignature"], ["host", "verifySignature", "clientIp", "ipRanges"], false]);
    assert.equal(serving.verifySignature, analytics.verifySignature);
    assert.equal(given.length, 0, "not checked before somebody asks");
    assert.deepEqual([serving.verifySignature(request({}, "/api/marque/pricing")), analytics.verifySignature()], [host, host]);
    assert.equal(given.length, 1);
    assert.ok(given[0][0] === raw && given[0][1].length === 1 && given[0][1][0] === sent, "about the request it was read for");
  });

  test("only an answer that is late or cannot be read is a failure", () => {
    const read = (getAgentEvidence, options) => createServingEvidenceReader({ getAgentEvidence, ...options })(request(BY_VERCEL));
    const failure = { serving: undefined, analytics: undefined, failed: true };
    for (const answer of [
      () => { throw new Error("x"); }, async () => ({}), () => ({ then() {} }), () => Object.assign(() => {}, { then() {} }), () => ({ get then() { throw new Error("x"); } }),
      () => ({ clientIp: "192.0.2.1", get host() { throw new Error("x"); } }),
    ]) assert.deepEqual(read(answer), failure, String(answer));
    for (const answer of [undefined, null, 1, "x", [], {}, () => {}, { then: 1 }, { host: undefined }, { host: Promise.resolve() }]) assert.deepEqual(read(() => answer), { ...failure, failed: false });
    const host = { verified: true, family: "Googlebot" };
    const trusting = { trustVercelVerifiedBot: true };
    assert.deepEqual(read(undefined, trusting), { serving: { host }, analytics: { host }, failed: false });
    assert.deepEqual(read(() => { throw new Error("x"); }, trusting), { serving: { host }, analytics: { host }, failed: true }, "what Vercel says still stands");
    assert.deepEqual(read(() => ({ clientIp: "192.0.2.1" }), trusting), { serving: { host }, analytics: { host, clientIp: "192.0.2.1" }, failed: false });
  });
});

describe("vercel observation: createPrebuiltMiddleware checks a signature once, and a hook that fails stops only Markdown by Accept", () => {
  const PAGES = { "/pricing": { html: "<p>compact</p>", bytesBefore: 99, bytesAfter: 14, markdown: "compact", markdownBytesAfter: 7 } };
  const HTML = "text/html; charset=utf-8";
  const MARKDOWN = "text/markdown; charset=utf-8";
  const SECRET = "sentinel-evidence";
  const SIGNED = { "signature-agent": '"https://api.firecrawl.dev"', "signature-input": 'sig1=("@authority");keyid="k";tag="web-bot-auth"', signature: "sig1=:AAAA:" };
  const FETCHER = { "user-agent": "FirecrawlAgent/1.0", accept: "text/markdown", ...SIGNED };
  const READER = { "user-agent": READER_UA };
  const hostIs = (family) => ({ host: { verified: true, family } });
  const agentIs = (family, kind, verification, wants) => ({ schema: "marque.agent.v1", family, kind, verification, prefersMarkdown: wants });

  function rig(options) {
    const events = [];
    const middleware = createPrebuiltMiddleware({
      paths: ["/pricing"], pages: PAGES, markdown: true, markdownByAccept: true, prefersMarkdown, observeAgents: true,
      analytics: (event) => { events.push(event); }, createCollector: createAnalyticsCollector, ...options,
    });
    /** The type of the answer, null for the site's own file, and the event it sent, if any. */
    return async (headers) => {
      const seen = events.length;
      const response = await middleware(request(headers));
      const type = response.headers.get("content-type");
      assert.equal(response.status, 200);
      if (type === null) assert.deepEqual([...response.headers], [[MIDDLEWARE_NEXT_HEADER, "1"]]);
      else assert.equal(await response.text(), type === HTML ? PAGES["/pricing"].html : PAGES["/pricing"].markdown);
      const added = events.slice(seen);
      assert.ok(added.length <= 1);
      for (const event of added) assert.deepEqual(validateAnalyticsEvent(event), { ok: true });
      assert.ok(!JSON.stringify([added, [...response.headers]]).includes(SECRET));
      return { type, event: added[0] ?? null };
    };
  }

  async function withoutUnhandled(fn) {
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await fn();
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }

  /** A check that accepts each signature once, as one that remembers nonces does. */
  function replayProtected(family) {
    const urls = [];
    const verifySignature = ({ url }) => { urls.push(url); return urls.length === 1 ? { verified: true, family } : { verified: false }; };
    return { urls, getAgentEvidence: () => ({ verifySignature }) };
  }

  test("a check that refuses replays accepts the one signature, for the page and for the event", async () => {
    for (const [headers, family, kind, type] of [
      [FETCHER, "FirecrawlAgent", "fetcher", MARKDOWN], [READER, "Claude-User", "reader", HTML], [{ ...READER, accept: "text/markdown" }, "Claude-User", "reader", MARKDOWN],
    ]) {
      const { urls, getAgentEvidence } = replayProtected(family);
      const { type: served, event } = await rig({ getAgentEvidence })(headers);
      assert.equal(served, type);
      assert.deepEqual(urls, [`${ORIGIN_URL}/pricing`]);
      assert.deepEqual(event.agent, agentIs(family, kind, "verified", "accept" in headers));
      assert.deepEqual([event.schema, event.result, event.format], [kind === "reader" ? "marque.response.v1" : "marque.agent_observation.v1", "compact", type === HTML ? "html" : "markdown"]);
    }
  });

  test("a signature that contradicts a reader refuses it, after one check", async () => {
    // Signature headers alone already refuse a reader. Without them only the check does.
    for (const signed of [{}, SIGNED]) {
      const { urls, getAgentEvidence } = replayProtected("ChatGPT-Agent");
      const { type, event } = await rig({ getAgentEvidence })({ ...READER, ...signed });
      assert.deepEqual([type, urls.length], [null, 1]);
      assert.deepEqual([event.schema, event.reader, event.result, event.reason, event.agent.family], ["marque.response.v1", "Claude-User", "original", "request_bypass", null]);
    }
  });

  test("a check that throws or answers late proves nothing, and is not asked again", async () => {
    await withoutUnhandled(async () => {
      for (const answer of [() => { throw new Error(SECRET); }, () => Promise.reject(new Error(SECRET)), async () => ({ verified: true, family: "GPTBot" })]) {
        for (const [headers, type] of [[FETCHER, MARKDOWN], [READER, HTML]]) {
          let calls = 0;
          const { type: served, event } = await rig({ getAgentEvidence: () => ({ verifySignature: () => { calls++; return answer(); } }) })(headers);
          assert.deepEqual([served, calls, event.result, event.agent.verification], [type, 1, "compact", "claimed"], String(answer));
        }
      }
    });
  });

  /** As BAD_HOOKS in integration/agent-observation.test.mjs. */
  const BAD_HOOKS = {
    throws: { answer: () => { throw new Error(SECRET); }, hasFailed: true },
    rejects: { answer: () => Promise.reject(new Error(SECRET)), hasFailed: true },
    "returns a promise": { answer: async () => hostIs("GPTBot"), hasFailed: true },
    "returns null": { answer: () => null },
    "returns a string": { answer: () => SECRET },
    "returns a number": { answer: () => 1 },
    "returns an array": { answer: () => [hostIs("GPTBot")] },
  };
  const READER_UAS = ["ChatGPT-User/1.0", "Claude-User/1.0", "Perplexity-User/1.0"];

  test("a hook that fails stops Markdown by Accept, and nothing for a reader", async () => {
    await withoutUnhandled(async () => {
      for (const [failure, { answer, hasFailed = false }] of Object.entries(BAD_HOOKS)) {
        const label = `a hook that ${failure}`;
        const send = rig({ getAgentEvidence: answer });
        const { type, event } = await send(CURL_MARKDOWN);
        assert.equal(type, hasFailed ? null : MARKDOWN, label);
        assert.deepEqual([event.schema, event.agent, event.result, event.reason, event.format], [
          "marque.agent_observation.v1", agentIs(null, "unknown", "unknown", true), ...(hasFailed ? ["original", "not_optimized", null] : ["compact", "prebuilt", "markdown"]),
        ], label);
        for (const ua of READER_UAS) {
          for (const [accept, expected] of [["text/html", HTML], ["text/markdown", MARKDOWN]]) {
            const reader = await send({ "user-agent": ua, accept });
            assert.deepEqual([reader.type, reader.event.result, reader.event.agent.verification], [expected, "compact", "claimed"], `${ua}, ${label}`);
          }
        }
        assert.equal((await rig({ getAgentEvidence: answer, analytics: false })(CURL_MARKDOWN)).type, hasFailed ? null : MARKDOWN, `${label}, without analytics`);
      }
    });
  });

  test("whatever the hook of the analytics does, the response stays the same", async () => {
    const answers = {
      ...Object.fromEntries(Object.entries(BAD_HOOKS).map(([failure, { answer }]) => [failure, answer])),
      "contradicts the client": () => hostIs("GPTBot"),
      "changes the request": (sent) => { sent.headers.set("user-agent", "GPTBot/1.0"); sent.headers.set("cookie", "a=b"); return undefined; },
    };
    await withoutUnhandled(async () => {
      for (const [what, answer] of Object.entries(answers)) {
        for (const perRequest of BOOLS) {
          for (const serving of [{}, { getAgentEvidence: () => undefined }]) {
            let asked = 0;
            const seen = [];
            const own = { onEvent: (event) => { seen.push(event); }, getAgentEvidence: (sent) => { asked++; return answer(sent); } };
            const send = rig({ ...serving, ...(perRequest ? { analytics: undefined, analyticsForRequest: () => own } : { analytics: own }) });
            assert.equal((await send(CURL_MARKDOWN)).type, MARKDOWN, what);
            assert.equal((await send(READER)).type, HTML, what);
            assert.deepEqual([asked, seen.length], [2, 2], what);
            assert.ok(!JSON.stringify(seen).includes(SECRET), what);
          }
        }
      }
    });
  });
});

describe("vercel observation: the metrics of an observed reader's event", () => {
  const SIZES = { raw: { br: 90, gzip: 95 }, html: { br: 12, gzip: 13 }, markdown: { br: 6, gzip: 7 } };
  const PAGES = { "/pricing": { html: "<p>compact</p>", bytesBefore: 99, bytesAfter: 14, markdown: "compact", markdownBytesAfter: 7, compressed: SIZES } };
  const NO_SIZES = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
  const CASES = [["html", "text/html"], ["markdown", "text/markdown"]];

  /** The one event of a reader's request to createPrebuiltMiddleware(). */
  async function readerEvent(options, headers = {}) {
    const events = [];
    const middleware = createPrebuiltMiddleware({
      paths: ["/pricing"], pages: PAGES, prefersMarkdown, observeAgents: true, analytics: (event) => { events.push(event); },
      createCollector: createAnalyticsCollector, ...options,
    });
    const response = await middleware(request({ "user-agent": READER_UA, ...headers }));
    assert.equal(events.length, 1);
    return { event: checked(events[0]), type: response.headers.get("content-type") };
  }

  function assertReader({ schema, reader, agent, result, format }, expected, label) {
    assert.deepEqual([schema, reader, agent.family, result, format], ["marque.response.v1", "Claude-User", "Claude-User", "compact", expected], label);
  }

  test("runtime: without the option there is a format and no metrics", async () => {
    for (const markdown of BOOLS) {
      for (const [format, accept] of CASES) {
        const { event, type } = await readerEvent({ markdown, metrics: false, nowMs: () => 1, readRegion: () => "iad1" }, { accept, "accept-encoding": "br" });
        const served = markdown ? format : "html";
        assert.equal(type, `text/${served}; charset=utf-8`);
        assertReader(event, served);
        assert.ok(!("metrics" in event));
      }
    }
  });

  test("runtime: with it the metrics are whole, and repeat the event's format", async () => {
    for (const [format, accept] of CASES) {
      let ms = 10;
      const { event } = await readerEvent({ markdown: true, metrics: true, nowMs: () => (ms += 0.5), readRegion: () => "iad1" }, { accept, "accept-encoding": "gzip, br" });
      assertReader(event, format);
      assert.deepEqual(event.metrics, {
        schema: "marque.metrics.v1", format, processingUs: 500, region: "iad1", compression: "br", compressedBytesBefore: 90, compressedBytesAfter: SIZES[format].br,
      });
    }
  });

  test("runtime: with nothing to measure they are still there, and say so", async () => {
    for (const [format, accept] of CASES) {
      const { event } = await readerEvent({ markdown: true, metrics: true, nowMs: () => undefined, readRegion: () => undefined }, { accept });
      assertReader(event, format);
      assert.deepEqual(event.metrics, { schema: "marque.metrics.v1", format, processingUs: null, region: null, ...NO_SIZES });
    }
  });

  test("a generated function: the same, with the option and without", async (t) => {
    for (const metrics of BOOLS) {
      const { summary, middleware } = await serveBuilt("prebuilt", { ...OBSERVED_ON, metrics });
      const { compressed } = summary.enrolledSummary[0];
      for (const [format, accept] of CASES) {
        const visit = async (headers) => {
          const events = await loggedEvents(t, async () => {
            const response = await middleware(request({ "user-agent": READER_UA, accept, ...headers }, WITH_MARKDOWN));
            assert.equal(response.headers.get("content-type"), `text/${format}; charset=utf-8`);
          });
          assert.equal(events.length, 1);
          const event = checked(events[0]);
          assertReader(event, format, `metrics: ${metrics}`);
          return event;
        };
        const measured = await withSettings({ VERCEL_REGION: "iad1" }, () => visit({ "accept-encoding": "br" }));
        const clock = t.mock.method(performance, "now", () => undefined);
        let unmeasured;
        try {
          unmeasured = await withSettings({ VERCEL_REGION: undefined }, () => visit({}));
        } finally {
          clock.mock.restore();
        }
        if (!metrics) {
          assert.ok(!("metrics" in measured) && !("metrics" in unmeasured));
          continue;
        }
        const { processingUs, ...rest } = measured.metrics;
        assert.ok(Number.isSafeInteger(processingUs) && processingUs > 0, `${processingUs}`);
        assert.deepEqual(rest, {
          schema: "marque.metrics.v1", format, region: "iad1", compression: "br", compressedBytesBefore: compressed.raw.br, compressedBytesAfter: compressed[format].br,
        });
        assert.deepEqual(unmeasured.metrics, { schema: "marque.metrics.v1", format, processingUs: null, region: null, ...NO_SIZES });
      }
    }
  });
});

describe("vercel observation: what must not have changed", () => {
  const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");

  test("vercel.json is what marqueRewrites() gives without options", () => {
    assert.deepEqual(JSON.parse(read("./vercel.json")), { $schema: "https://openapi.vercel.sh/vercel.json", rewrites: marqueRewrites(["/pricing", "/guides/migration"]) });
  });

  test("the preview verifier's offline rehearsal still passes", async () => {
    const lines = [];
    const stream = { write(text) { lines.push(text); return true; } };
    assert.equal(await verifyPilotMain([], { stdout: stream, stderr: stream }), 0, lines.join(""));
  });

  test("the runtime imports only core's policy and the contracts, and knows every reason a response event has no name for", () => {
    const source = read("./prebuilt-runtime.mjs");
    assert.deepEqual([...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]), ["../../core/policy.mjs", "./contracts.mjs"]);
    const listed = /NON_LEGACY_REASONS = new Set\(\[([^\]]*)\]\)/.exec(source)[1];
    assert.deepEqual([...listed.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]).sort(), [...AGENT_OBSERVATION_EXTRA_REASONS].sort());
  });

  test("the runtime's conditional headers are the contracts' own", () => {
    assert.equal(prebuiltRuntime.CONDITIONAL_REQUEST_HEADERS, contracts.CONDITIONAL_REQUEST_HEADERS);
    assert.equal(prebuiltRuntime.hasConditionalHeader, contracts.hasConditionalHeader);
  });

  test("a build without analytics has no analytics code, with Markdown by Accept or without", async () => {
    for (const build of Object.values(BUILDERS)) {
      const { outputDir } = await build(["/pricing"], { ...BY_ACCEPT_ON, observeAgents: true });
      assert.equal(existsSync(path.join(outputDir, "functions", `${NAME}.func`, "analytics")), false);
    }
  });
});
