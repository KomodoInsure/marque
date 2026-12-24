import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as agents from "./agents.mjs";
import {
  AGENT_FAMILIES, AGENT_KINDS, AGENT_PATTERN_FLAGS, AGENT_PATTERN_SOURCE, AGENT_VERIFICATIONS, agentKindForFamily,
  classifyAgent, inspectAgent, isValidAgentClassification, isValidAgentFamily, isValidAgentKind,
  isValidAgentVerification, matchIpCidr, matchIpRanges, parseSignatureAgent,
} from "./agents.mjs";
import { READER_FAMILIES, READER_PATTERN_SOURCE } from "./reader.mjs";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FAMILIES = {
  reader: ["ChatGPT-User", "Claude-User", "Perplexity-User"],
  fetcher: ["Google-GeminiNotebook", "MistralAI-User", "ExaUser", "Shap-User", "FirecrawlAgent", "DuckAssistBot",
    "Meta-ExternalFetcher"],
  browser: ["Claude-Agent", "Google-Agent", "ChatGPT-Agent"],
  search: ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Googlebot", "Bingbot", "DuckDuckBot", "Applebot",
    "ExaSearchBot", "ShapBot"],
  training: ["GPTBot", "ClaudeBot", "CCBot", "Bytespider", "Meta-ExternalAgent"],
};
const AUTHORITIES = {
  "https://chatgpt.com": "ChatGPT-Agent",
  "https://agent.bot.goog": "Google-Agent",
  "https://api.firecrawl.dev": "FirecrawlAgent",
  "https://shap-user.parallel.ai": "Shap-User",
  "https://shapbot.parallel.ai": "ShapBot",
};
const CHATGPT = '"https://chatgpt.com"';

const req = (headers = {}) => new Request("https://site.example/pricing", { headers });
const ua = (value, more = {}) => req({ "user-agent": value, ...more });
const signed = (value, userAgent = CHROME) => ua(userAgent, { "signature-agent": value });
// Holds header values that the Headers class itself would refuse.
const raw = headers => ({ headers: { get: name => headers[name] ?? null } });

/** Classifies, checks the output contract, and returns "family/verification". */
function identify(request, options) {
  const result = classifyAgent(request, options);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(Object.keys(result), ["family", "kind", "verification", "prefersMarkdown"]);
  assert.ok(isValidAgentClassification(result), JSON.stringify(result));
  return result.family === null ? "unknown" : `${result.family}/${result.verification}`;
}

// --- Registry and output contract ---------------------------------------------

test("enums are closed, frozen and consistent", () => {
  assert.deepEqual(AGENT_KINDS, ["reader", "fetcher", "browser", "search", "training", "unknown"]);
  assert.deepEqual(AGENT_VERIFICATIONS, ["verified", "claimed", "unknown"]);
  assert.deepEqual(AGENT_FAMILIES, Object.values(FAMILIES).flat());
  assert.deepEqual(AGENT_FAMILIES.slice(0, READER_FAMILIES.length), READER_FAMILIES);
  for (const list of [AGENT_FAMILIES, AGENT_KINDS, AGENT_VERIFICATIONS]) assert.ok(Object.isFrozen(list));

  for (const family of AGENT_FAMILIES) assert.ok(isValidAgentFamily(family));
  for (const kind of AGENT_KINDS) assert.ok(isValidAgentKind(kind));
  for (const verification of AGENT_VERIFICATIONS) assert.ok(isValidAgentVerification(verification));
  for (const value of [null, undefined, 0, {}, [], ["GPTBot"], "", "gptbot", "Google-NotebookLM", "Hermes", "__proto__"]) {
    assert.equal(isValidAgentFamily(value), false);
    assert.equal(isValidAgentKind(value), false);
    assert.equal(isValidAgentVerification(value), false);
    assert.equal(agentKindForFamily(value), null);
  }
});

test("isValidAgentClassification rejects open shapes and inconsistent identities", () => {
  const valid = { family: "ExaUser", kind: "fetcher", verification: "claimed", prefersMarkdown: false };
  const none = { family: null, kind: "unknown", verification: "unknown", prefersMarkdown: true };
  assert.ok(isValidAgentClassification(valid));
  assert.ok(isValidAgentClassification(none));
  const { prefersMarkdown, ...missing } = valid;
  for (const value of [
    null, undefined, "ExaUser", [], () => {}, missing, new (class { constructor() { Object.assign(this, valid); } })(),
    { ...valid, extra: 1 }, { ...valid, [Symbol("x")]: 1 }, { ...missing, get prefersMarkdown() { return false; } },
    { ...valid, prefersMarkdown: "false" }, { ...valid, family: "Hermes" }, { ...valid, kind: "reader" },
    { ...valid, verification: "unknown" }, { ...valid, verification: "trusted" }, { ...valid, family: null },
    { ...none, kind: "reader" }, { ...none, verification: "claimed" },
    new Proxy({}, { ownKeys() { throw new Error("hostile"); } }),
  ]) assert.equal(isValidAgentClassification(value), false);
});

test("the module is portable and classifyAgent has arity 1", () => {
  assert.equal(classifyAgent.length, 1);
  const source = readFileSync(new URL("./agents.mjs", import.meta.url), "utf8");
  const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(m => m[1]);
  assert.deepEqual(imports, ["./reader.mjs", "./negotiation.mjs"]);
  assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(|["']node:|process\.|Buffer|__dirname|__filename|global\./);
});

// --- User-Agent ---------------------------------------------------------------

test("every family is claimed by its product token", () => {
  for (const [kind, families] of Object.entries(FAMILIES)) {
    for (const family of families) {
      assert.equal(agentKindForFamily(family), kind);
      for (const value of [
        family, `${family}/1.0`, family.toLowerCase(), family.toUpperCase(),
        `Mozilla/5.0 (compatible; ${family}/2.1; +https://agent.example/bot)`, `Mozilla/5.0 (${family})`,
      ]) {
        assert.equal(identify(ua(value)), `${family}/claimed`, value);
        assert.equal(classifyAgent(ua(value)).kind, kind);
      }
    }
  }
});

test("Google-NotebookLM is an alias, not a second family", () => {
  assert.equal(identify(ua("Google-NotebookLM")), "Google-GeminiNotebook/claimed");
  assert.equal(identify(ua("Google-GeminiNotebook/1.0 Google-NotebookLM/1.0")), "Google-GeminiNotebook/claimed");
});

test("Firecrawl is never attributed to a parent harness", () => {
  assert.equal(identify(ua("FirecrawlAgent/1.0 (Hermes; hermes-agent)")), "FirecrawlAgent/claimed");
  assert.equal(identify(ua("Hermes-Agent/1.0")), "unknown");
});

test("browsers, unnamed clients and lookalikes are unknown", () => {
  for (const value of [
    CHROME, "curl/8.7.1", "node", "python-requests/2.32",
    "NotGoogle-Agent", "Google-AgentPreview", "Google-Agent-Preview", "FirecrawlAgents", "X-ExaUser", "Bingbot2",
    "Googlebot-Image/1.0", "ChatGPT_User/1.0", "/GPTBot", "GPTBot,ExaUser", "(+https://openai.com/gptbot)",
  ]) {
    assert.equal(identify(ua(value)), "unknown", value);
    assert.equal(inspectAgent(ua(value)).ambiguous, false, value);
  }
  assert.equal(identify(req()), "unknown");
});

test("the exported pattern is ES5, complete and in step with detection", () => {
  assert.equal(AGENT_PATTERN_FLAGS, "i");
  assert.doesNotMatch(AGENT_PATTERN_SOURCE, /\(\?<|\\[pPk]\{|\\u\{/);
  const tokens = [...AGENT_FAMILIES, "Google-NotebookLM"];
  assert.equal(AGENT_PATTERN_SOURCE, READER_PATTERN_SOURCE.replace(READER_FAMILIES.join("|"), tokens.join("|")));
  const rebuilt = new RegExp(AGENT_PATTERN_SOURCE, AGENT_PATTERN_FLAGS);
  for (const token of tokens) {
    for (const value of [token, `x (${token}/1.0)`, `Not${token}`, `${token}2`, `${token}-Preview`, `X-${token}`]) {
      assert.equal(rebuilt.test(value), identify(ua(value)) !== "unknown", value);
    }
  }
  // Case folding is ASCII-only: long s (U+017F) is not "s", Kelvin sign is not "k".
  for (const value of ["ExaU\u017fer/1.0", "Duc\u212aAssistBot"]) {
    assert.equal(rebuilt.test(value), false);
    assert.equal(identify(raw({ "user-agent": value })), "unknown");
  }
});

test("a malformed or oversized User-Agent names nobody", () => {
  for (const value of [
    "GPTBot/1.0\0", "GPTBot/1.0\u001b[0m", "GPTBot\r\nX: y", "GPTBot\x7f", "GPTBot \u4e2d", "GPTBot ".padEnd(4097, "x"), 42,
  ]) {
    const inspected = inspectAgent(raw({ "user-agent": value }));
    assert.equal(inspected.malformedUserAgent, true);
    assert.equal(inspected.ambiguous, true);
    assert.equal(identify(raw({ "user-agent": value })), "unknown");
  }
  assert.equal(identify(ua("GPTBot ".padEnd(4096, "x"))), "GPTBot/claimed");
  assert.equal(identify(ua("GPTBot caf\xe9")), "GPTBot/claimed");
});

test("different families in one User-Agent conflict", () => {
  for (const value of [
    "FirecrawlAgent/1.0 GPTBot/1.0", "Claude-Agent/1.0 ExaUser/1.0", "ChatGPT-User/1.0 Claude-User/1.0",
    "GPTBot ExaUser", "Mozilla/5.0 (compatible; Googlebot/2.1; Bingbot/2.0)",
  ]) {
    assert.equal(identify(ua(value)), "unknown", value);
    assert.equal(inspectAgent(ua(value)).conflictingSignals, true, value);
  }
  assert.equal(identify(ua("GPTBot/1.0 (GPTBot; gptbot)")), "GPTBot/claimed");
});

test("prefersMarkdown follows strict Accept negotiation, whoever asks", () => {
  for (const [accept, expected] of [
    ["text/markdown", true],
    ["text/markdown, text/html;q=0.9", true],
    ["text/markdown, text/html", false],
    ["text/markdown;q=0, */*", false],
    ["*/*", false],
    ['text/markdown;x="', false],
  ]) {
    for (const agent of ["Claude-User/1.0", CHROME, "GPTBot ExaUser"]) {
      assert.equal(classifyAgent(ua(agent, { accept })).prefersMarkdown, expected, accept);
    }
  }
});

// --- Signature-Agent ----------------------------------------------------------

test("parseSignatureAgent accepts string items and dictionaries of strings", () => {
  for (const [value, ...authorities] of [
    ['"https://chatgpt.com"', "https://chatgpt.com"],
    ['  "HTTPS://ChatGPT.com:443/"  ', "https://chatgpt.com"],
    ['"https://a.example";v=1;b;c="x\\"y";d=?1;e=:YQ==:;f=tok/en; g=-1.5', "https://a.example"],
    ['sig1="https://a.example"', "https://a.example"],
    ['sig1="https://a.example";p=1 ,\t*k="https://a.example/"', "https://a.example"],
    ['a="https://a.example", b="https://b.example"', "https://a.example", "https://b.example"],
  ]) assert.deepEqual(parseSignatureAgent(value), { valid: true, authorities }, value);
});

test("parseSignatureAgent rejects everything else", () => {
  for (const value of [
    null, undefined, 1, {}, "", " ", "https://chatgpt.com", '"https://chatgpt.com', 'https://chatgpt.com"', '""',
    '"https://chatgpt\\.com"', '"https://chatgpt.com\\', '"https://chatgpt.com\0"', '"https://chatgpt.com"\r\n',
    '"https://chatgpt.com\xe9"', '"https://chatgpt.com" x', '"https://chatgpt.com";', '"https://chatgpt.com";A=1',
    '"https://chatgpt.com";a=', '"https://chatgpt.com";a=1.2345', '"https://chatgpt.com", "https://chatgpt.com"',
    'sig1', "sig1=", "sig1=tok", 'sig1=("https://chatgpt.com")', 'Sig1="https://chatgpt.com"',
    'sig1 ="https://chatgpt.com"', 'sig1="https://chatgpt.com",', ',sig1="https://chatgpt.com"',
    '"http://chatgpt.com"', '"https://u@chatgpt.com"', '"https://chatgpt.com:8443"', '"https://chatgpt.com/x"',
    '"https://chatgpt.com?x"', '"https://chatgpt.com#x"', '"https://chatgpt.com."', '"https://.chatgpt.com"',
    `"https://chatgpt.com"${" ".repeat(1024)}`,
  ]) assert.deepEqual(parseSignatureAgent(value), { valid: false, authorities: [] }, String(value));
});

test("a documented Signature-Agent is a claim, with or without a signature", () => {
  for (const [authority, family] of Object.entries(AUTHORITIES)) {
    for (const value of [`"${authority}"`, `sig1="${authority}/"`]) {
      assert.equal(identify(signed(value)), `${family}/claimed`);
      assert.equal(identify(signed(value, `${family}/1.0`)), `${family}/claimed`);
      assert.equal(identify(ua(CHROME, {
        "signature-agent": value, signature: "sig1=:YQ==:", "signature-input": 'sig1=("@authority");tag="web-bot-auth"',
      })), `${family}/claimed`);
    }
  }
});

test("an unrecognized authority identifies nobody and is not echoed", () => {
  const request = signed('"https://secret-agent.example"');
  assert.equal(identify(request), "unknown");
  const inspected = inspectAgent(request);
  assert.equal(inspected.ambiguous, false);
  assert.equal(inspected.hasSignatureHeaders, true);
  assert.doesNotMatch(JSON.stringify(inspected), /secret/);
  assert.equal(identify(signed('"https://chatgpt.com.evil.example"')), "unknown");
});

test("Exa's shared authority identifies neither ExaUser nor ExaSearchBot", () => {
  for (const signatureAgent of ["https://crawler.exa.ai", "https://exauser.crawler.exa.ai"]) {
    const verifiedSignature = { verified: true, signatureAgent };
    assert.equal(identify(signed(`"${signatureAgent}"`)), "unknown");
    assert.equal(identify(signed(`"${signatureAgent}"`), { verifiedSignature }), "unknown");
    for (const family of ["ExaUser", "ExaSearchBot"]) {
      assert.equal(identify(signed(`"${signatureAgent}"`, family), { verifiedSignature }), `${family}/claimed`);
    }
  }
});

test("malformed or contradictory Signature-Agent values fail safe", () => {
  for (const value of ['"https://chatgpt.com', `x=${CHATGPT}, y="https://agent.bot.goog"`, `x=${CHATGPT}, y="https://b.example"`]) {
    assert.equal(identify(signed(value)), "unknown");
    assert.equal(identify(signed(value, "ChatGPT-Agent/1.0")), "unknown");
    assert.equal(inspectAgent(signed(value)).ambiguous, true);
  }
  assert.equal(inspectAgent(signed('"https://chatgpt.com')).malformedSignatureAgent, true);
  assert.equal(identify(signed(CHATGPT, "ExaUser/1.0")), "unknown");
});

// --- Trusted evidence ---------------------------------------------------------

const VERIFIED_CHATGPT = { verified: true, family: "ChatGPT-Agent" };

test("request headers never verify anything", () => {
  const spoofed = Object.fromEntries(["x-forwarded-for", "cf-connecting-ip", "true-client-ip", "x-real-ip"]
    .map(name => [name, "203.0.113.7"]));
  const request = ua("ExaUser/1.0", {
    ...spoofed, forwarded: "for=203.0.113.7", "x-verified-bot": "true", signature: "sig1=:YQ==:", "signature-input": "sig1=()",
  });
  assert.equal(identify(request), "ExaUser/claimed");
  assert.equal(identify(request, { ipRanges: { ExaUser: ["203.0.113.0/24"] } }), "ExaUser/claimed");
});

test("host metadata verifies only an explicit, known family", () => {
  assert.equal(identify(ua("ChatGPT-Agent"), { host: VERIFIED_CHATGPT }), "ChatGPT-Agent/verified");
  assert.equal(identify(ua(CHROME), { host: VERIFIED_CHATGPT }), "ChatGPT-Agent/verified");
  assert.equal(identify(signed(CHATGPT), { host: VERIFIED_CHATGPT }), "ChatGPT-Agent/verified");
  for (const host of [
    { family: "GPTBot" }, { verified: true }, { verified: true, family: "Hermes" }, { verified: true, family: "gptbot" },
    { verified: "true", family: "GPTBot" }, { verified: 1, family: "GPTBot" }, { verified: undefined, family: "GPTBot" },
    { verified: false }, Object.create({ verified: true, family: "GPTBot" }), [], "GPTBot", null,
    { verified: true, get family() { throw new Error("hostile"); } },
  ]) {
    assert.equal(identify(ua("GPTBot/1.0"), { host }), "GPTBot/claimed");
    assert.equal(identify(ua(CHROME), { host }), "unknown");
  }
});

test("host metadata that rejects or contradicts the claim fails safe", () => {
  const rejected = { host: { verified: false, family: "GPTBot" } };
  assert.equal(identify(ua("GPTBot/1.0"), rejected), "unknown");
  assert.equal(inspectAgent(ua("GPTBot/1.0"), rejected).verificationFailed, true);
  assert.equal(identify(ua("ExaUser/1.0"), rejected), "ExaUser/claimed");
  assert.equal(identify(ua("FirecrawlAgent"), { host: { verified: true, family: "Claude-Agent" } }), "unknown");
});

test("signature results verify a known family or documented authority", () => {
  for (const result of [
    VERIFIED_CHATGPT,
    { verified: true, signatureAgent: "https://chatgpt.com/" },
    { verified: true, family: null, signatureAgent: "https://chatgpt.com" },
    { ...VERIFIED_CHATGPT, signatureAgent: "https://chatgpt.com" },
  ]) {
    for (const options of [{ verifiedSignature: result }, { verifySignature: () => result }]) {
      assert.equal(identify(signed(CHATGPT), options), "ChatGPT-Agent/verified");
      assert.equal(identify(ua(CHROME), options), "ChatGPT-Agent/verified");
      assert.equal(identify(ua("ExaUser"), options), "unknown");
    }
  }
  const request = signed(CHATGPT);
  let received;
  classifyAgent(request, { verifySignature(...args) { received = [this.marker, ...args]; }, marker: 1 });
  assert.deepEqual(received, [1, request]);
});

test("unusable signature results are ignored", async () => {
  const unusable = [
    null, undefined, true, "ChatGPT-Agent", [], {}, { family: "ChatGPT-Agent" }, { verified: true },
    { ...VERIFIED_CHATGPT, verified: 1 }, { verified: true, family: "Hermes" },
    { verified: true, family: "Hermes", signatureAgent: "https://chatgpt.com" },
    { ...VERIFIED_CHATGPT, signatureAgent: "https://evil.example" }, { ...VERIFIED_CHATGPT, then() {} },
    Promise.resolve(VERIFIED_CHATGPT), Promise.reject(new Error("must not surface as unhandled")),
    { get verified() { throw new Error("hostile"); } },
  ];
  for (const result of unusable) {
    assert.equal(identify(signed(CHATGPT), { verifiedSignature: result }), "ChatGPT-Agent/claimed");
    assert.equal(identify(signed(CHATGPT), { verifySignature: () => result }), "ChatGPT-Agent/claimed");
  }
  for (const verifySignature of [async () => VERIFIED_CHATGPT, () => { throw new Error("boom"); }, "nope", {}]) {
    assert.equal(identify(signed(CHATGPT), { verifySignature }), "ChatGPT-Agent/claimed");
  }
  await new Promise(resolve => setImmediate(resolve)); // an unhandled rejection would fail this test
});

const FAILED_SIGNATURE = [{ verifiedSignature: { verified: false } }, { verifySignature: () => ({ verified: false }) }];
const IN_RANGE = {
  clientIp: "203.0.113.7", ipRanges: { "ChatGPT-User": ["203.0.113.0/24"], ExaUser: ["203.0.113.0/24"] },
};
const host = family => ({ host: { verified: true, family } });

/** Checks the identity, and that verificationFailed and ambiguous are both `failed`. */
function assertEvidence(request, options, identity, failed) {
  const label = `${request.headers.get("user-agent")} ${JSON.stringify(options)}`;
  const { ambiguous, verificationFailed } = inspectAgent(request, options);
  assert.equal(identify(request, options), identity, label);
  assert.deepEqual({ ambiguous, verificationFailed }, { ambiguous: failed, verificationFailed: failed }, label);
}

test("a failed signature check says nothing about an unsigned request", () => {
  for (const failed of FAILED_SIGNATURE) {
    for (const [agent, evidence, identity] of [
      ["ChatGPT-User/1.0", {}, "ChatGPT-User/claimed"],
      [CHROME, {}, "unknown"],
      ["ChatGPT-User/1.0", IN_RANGE, "ChatGPT-User/verified"],
      ["ExaUser/1.0", IN_RANGE, "ExaUser/verified"],
      ["ChatGPT-User/1.0", host("ChatGPT-User"), "ChatGPT-User/verified"],
      ["ExaUser/1.0", host("ExaUser"), "ExaUser/verified"],
      [CHROME, host("ChatGPT-Agent"), "ChatGPT-Agent/verified"],
    ]) assertEvidence(ua(agent), { ...evidence, ...failed }, identity, false);
  }
  assertEvidence(ua("ExaUser/1.0"), { ...IN_RANGE, ...FAILED_SIGNATURE[0], ...FAILED_SIGNATURE[1] }, "ExaUser/verified", false);
});

test("a failed signature check on a signed request outweighs any other evidence", () => {
  for (const failed of FAILED_SIGNATURE) {
    for (const name of ["signature", "signature-input"]) {
      for (const [agent, evidence] of [
        ["ChatGPT-Agent", {}], [CHROME, {}], ["ChatGPT-User/1.0", IN_RANGE], ["ExaUser/1.0", IN_RANGE],
        ["ChatGPT-User/1.0", host("ChatGPT-User")], [CHROME, host("ChatGPT-Agent")],
      ]) assertEvidence(ua(agent, { [name]: "sig1=:YQ==:" }), { ...evidence, ...failed }, "unknown", true);
    }
    assertEvidence(signed(CHATGPT), failed, "unknown", true);
    assertEvidence(signed(CHATGPT), { ...host("ChatGPT-Agent"), ...failed }, "unknown", true);
  }
});

test("signature checks that contradict each other fail safe, signed or not", () => {
  const no = { verified: false };
  for (const options of [
    { verifiedSignature: VERIFIED_CHATGPT, verifySignature: () => no },
    { verifiedSignature: no, verifySignature: () => VERIFIED_CHATGPT },
  ]) {
    for (const request of [signed(CHATGPT), ua(CHROME), ua("ChatGPT-Agent")]) assertEvidence(request, options, "unknown", true);
  }
  // An unsupported positive result is ignored, so it contradicts nothing.
  for (const verifiedSignature of [{ verified: true }, { verified: true, signatureAgent: "https://crawler.exa.ai" }]) {
    assertEvidence(ua("ExaUser/1.0"), { ...IN_RANGE, verifiedSignature, verifySignature: () => no }, "ExaUser/verified", false);
  }
});

test("trusted sources that disagree fail safe", () => {
  const google = { verified: true, family: "Google-Agent" };
  for (const options of [
    { host: google, verifiedSignature: VERIFIED_CHATGPT },
    { verifiedSignature: google, verifySignature: () => VERIFIED_CHATGPT },
    { verifiedSignature: { ...google, signatureAgent: "https://chatgpt.com" } },
  ]) {
    assert.equal(identify(ua(CHROME), options), "unknown");
    assert.equal(inspectAgent(ua(CHROME), options).conflictingSignals, true);
  }
});

// --- IP ranges ----------------------------------------------------------------

test("matchIpCidr compares exact boundaries", () => {
  for (const [cidr, inside, outside] of [
    ["203.0.113.0/24", ["203.0.113.0", "203.0.113.255", "::ffff:203.0.113.7", "::ffff:cb00:7107"], ["203.0.112.255", "203.0.114.0", "::203.0.113.7"]],
    ["198.51.100.7/32", ["198.51.100.7"], ["198.51.100.6", "198.51.100.8"]],
    ["203.0.113.128/25", ["203.0.113.128"], ["203.0.113.127"]],
    ["128.0.0.0/1", ["128.0.0.0", "255.255.255.255"], ["127.255.255.255"]],
    ["2001:db8::/32", ["2001:db8::", "2001:DB8:ffff:ffff:ffff:ffff:ffff:ffff", "2001:db8:0:0:0:0:0:1"], ["2001:db7:ffff::", "2001:db9::", "203.0.113.7"]],
    ["2001:db8::1/128", ["2001:db8::1", "2001:db8::0.0.0.1"], ["2001:db8::2"]],
    ["::ffff:203.0.113.0/120", ["203.0.113.7", "::ffff:203.0.113.7"], ["203.0.114.7"]],
    ["::/1", ["::1"], ["8000::", "203.0.113.7", "::ffff:203.0.113.7"]],
  ]) {
    for (const ip of inside) assert.equal(matchIpCidr(ip, cidr), true, `${ip} in ${cidr}`);
    for (const ip of outside) assert.equal(matchIpCidr(ip, cidr), false, `${ip} not in ${cidr}`);
  }
});

test("matchIpCidr refuses whole-internet ranges and malformed input", () => {
  for (const cidr of [
    "0.0.0.0/0", "::/0", "::ffff:0:0/96", "203.0.113.7/0", "203.0.113.7", "203.0.113.7/", "203.0.113.7/33", "203.0.113.7/032",
    "203.0.113.7/+32", "203.0.113.7/32/32", " 203.0.113.7/32", "203.0.113.07/32", "2001:db8::1/129", "/32", "", null, 32, {},
  ]) for (const ip of ["203.0.113.7", "2001:db8::1"]) assert.equal(matchIpCidr(ip, cidr), false, `${ip} ${cidr}`);
  for (const ip of [
    "203.0.113", "203.0.113.7.1", "203.0.113.256", "203.0.113.07", "0xcb.0.113.7", "203.0.113.7 ", "203.0.113.7\n", "3405803783", "",
    "::ffff:203.0.113.256", "::203.0.113.7:1", null, undefined, 3405803783, ["203.0.113.7"],
  ]) assert.equal(matchIpCidr(ip, "128.0.0.0/1"), false, String(ip));
  for (const ip of [
    ":", ":::", "::1::", "1::2::3", ":1:2:3:4:5:6:7", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7::8", "::12345", "::g",
    "::1%eth0", " ::1", "[::1]", `::${"0".repeat(64)}1`,
  ]) assert.equal(matchIpCidr(ip, "::/1"), false, ip);
});

test("matchIpRanges reads CIDR lists and published JSON, within bounds", () => {
  const published = { prefixes: [null, {}, { ipv6Prefix: "2001:db8::/32" }, { ipv4Prefix: "203.0.113.0/24" }] };
  for (const ranges of [published, ["bad", null, "0.0.0.0/0", "203.0.113.0/24", "2001:db8::/32"]]) {
    assert.equal(matchIpRanges("203.0.113.7", ranges), true);
    assert.equal(matchIpRanges("2001:db8::7", ranges), true);
    assert.equal(matchIpRanges("198.51.100.7", ranges), false);
  }
  const list = length => Array(length).fill("203.0.113.7/32");
  assert.equal(matchIpRanges("203.0.113.7", list(4096)), true);
  assert.equal(matchIpRanges("203.0.113.7", list(4097)), false);
  for (const ranges of [
    null, undefined, "203.0.113.0/24", {}, { prefixes: {} }, { prefixes: ["203.0.113.0/24"] }, [["203.0.113.0/24"]],
    { prefixes: [{ ipv6Prefix: "203.0.113.0/24" }] }, { get prefixes() { throw new Error("hostile"); } },
  ]) assert.equal(matchIpRanges("203.0.113.7", ranges), false);
});

test("an address confirms a named family and never invents one", () => {
  const ranges = { ExaUser: ["203.0.113.0/24"], "ChatGPT-Agent": { prefixes: [{ ipv4Prefix: "203.0.113.0/24" }] } };
  for (const ipRanges of [ranges, new Map(Object.entries(ranges))]) {
    const options = { clientIp: "203.0.113.7", ipRanges };
    assert.equal(identify(ua("ExaUser/1.0"), options), "ExaUser/verified");
    assert.equal(identify(ua("ExaUser/1.0"), { ...options, clientIp: "::ffff:203.0.113.7" }), "ExaUser/verified");
    assert.equal(identify(signed(CHATGPT), options), "ChatGPT-Agent/verified");
    assert.equal(identify(ua(CHROME), options), "unknown");
    assert.equal(identify(ua("GPTBot/1.0"), options), "GPTBot/claimed"); // no ranges for this family
    assert.equal(identify(ua("ExaUser GPTBot"), options), "unknown");
    for (const clientIp of ["198.51.100.7", "203.0.113.7, 198.51.100.7", null, undefined]) {
      assert.equal(identify(ua("ExaUser/1.0"), { ...options, clientIp }), "ExaUser/claimed");
    }
  }
});

// --- Diagnostics and hostile input --------------------------------------------

test("inspectAgent exposes frozen facts for policy", () => {
  const plain = inspectAgent(ua("Claude-User/1.0"));
  assert.ok(Object.isFrozen(plain) && Object.isFrozen(plain.classification) && Object.isFrozen(plain.matchedKinds));
  assert.deepEqual(plain, {
    classification: { family: "Claude-User", kind: "reader", verification: "claimed", prefersMarkdown: false },
    ambiguous: false,
    matchedKinds: ["reader"],
    hasSignatureHeaders: false,
    hasSignedBrowserHint: false,
    hasKnownFetcherSignature: false,
    malformedUserAgent: false,
    malformedSignatureAgent: false,
    conflictingSignals: false,
    hasInteractiveConflict: false,
    hasCrawlerConflict: false,
    verificationFailed: false,
  });
  for (const name of ["signature", "signature-input", "signature-agent"]) {
    assert.equal(inspectAgent(ua(CHROME, { [name]: CHATGPT })).hasSignatureHeaders, true, name);
  }
  assert.equal(inspectAgent(signed('"https://api.firecrawl.dev"')).hasKnownFetcherSignature, true);
  assert.equal(inspectAgent(ua("FirecrawlAgent", { signature: "x" })).hasKnownFetcherSignature, false);
  assert.equal(inspectAgent(signed(CHATGPT)).hasSignedBrowserHint, true);
});

test("conflicts with a reader token say which kinds are involved", () => {
  const facts = (request, options) => {
    const { matchedKinds, conflictingSignals, hasInteractiveConflict, hasCrawlerConflict } = inspectAgent(request, options);
    return [matchedKinds.join("+"), conflictingSignals, hasInteractiveConflict, hasCrawlerConflict];
  };
  for (const reader of FAMILIES.reader) {
    for (const family of FAMILIES.browser) {
      assert.deepEqual(facts(ua(`${reader}/1.0 ${family}/1.0`)), ["reader+browser", true, true, false]);
    }
    for (const kind of ["search", "training"]) {
      assert.deepEqual(facts(ua(`${FAMILIES[kind][0]}/1.0 ${reader}/1.0`)), [`reader+${kind}`, true, false, true]);
    }
    assert.deepEqual(facts(signed(CHATGPT, reader)), ["reader+browser", true, true, false]);
    assert.equal(inspectAgent(signed(CHATGPT, reader)).hasSignedBrowserHint, true);
    assert.deepEqual(facts(ua(reader), { host: VERIFIED_CHATGPT }), ["reader+browser", true, true, false]);
    assert.deepEqual(facts(ua(`${reader} ExaUser`)), ["reader+fetcher", true, false, false]);
  }
  assert.deepEqual(facts(ua("ChatGPT-User Claude-User")), ["reader", true, false, false]);
  assert.deepEqual(facts(ua("Google-Agent")), ["browser", false, false, false]);
});

test("nothing throws on hostile requests or options", () => {
  const hostile = new Proxy({}, {
    get() { throw new Error("get"); },
    has() { throw new Error("has"); },
    getOwnPropertyDescriptor() { throw new Error("descriptor"); },
  });
  for (const request of [
    undefined, null, 1, "GPTBot", {}, hostile, { headers: null }, { headers: {} }, { headers: hostile },
    { get headers() { throw new Error("headers"); } }, { headers: { get() { throw new Error("get"); } } },
  ]) {
    assert.equal(identify(request, { host: VERIFIED_CHATGPT }), "unknown");
    assert.equal(inspectAgent(request).ambiguous, true);
  }
  for (const options of [
    null, 1, "x", [], hostile, { host: hostile }, { verifiedSignature: hostile }, { verifySignature: () => hostile },
    { clientIp: "203.0.113.7", ipRanges: hostile }, { clientIp: "203.0.113.7", ipRanges: { GPTBot: hostile } },
  ]) assert.equal(identify(ua("GPTBot/1.0"), options), "GPTBot/claimed");
  // One broken source does not hide a sound one.
  assert.equal(identify(ua(CHROME), { host: VERIFIED_CHATGPT, verifiedSignature: hostile }), "ChatGPT-Agent/verified");
});

test("exports are exactly the Stage 1 surface", () => {
  assert.deepEqual(Object.keys(agents).sort(), [
    "AGENT_FAMILIES", "AGENT_KINDS", "AGENT_PATTERN_FLAGS", "AGENT_PATTERN_SOURCE", "AGENT_VERIFICATIONS",
    "agentKindForFamily", "classifyAgent", "inspectAgent", "isValidAgentClassification", "isValidAgentFamily",
    "isValidAgentKind", "isValidAgentVerification", "matchIpCidr", "matchIpRanges", "parseSignatureAgent",
  ]);
});
