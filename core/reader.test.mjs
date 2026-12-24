import { test } from "node:test";
import assert from "node:assert/strict";
import * as core from "./index.mjs";
import { isReader } from "./index.mjs";
import { READER_FAMILIES, READER_PATTERN_FLAGS, READER_PATTERN_SOURCE, readerFamily } from "./reader.mjs";

test("user-initiated retrieval hints are readers", () => {
  for (const agent of [
    "ChatGPT-User",
    "ChatGPT-User/1.0",
    "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://example.org)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
    "Claude-User",
    "Claude-User/1.0",
    "perplexity-user/1.0",
    "Perplexity-User",
    "Mozilla/5.0 (Claude-User)",
    "Something; claude-user",
  ]) assert.equal(isReader(agent), true, agent);
});

test("browsers, crawlers, training bots and ambiguous substrings are not readers", () => {
  for (const agent of [
    "Mozilla/5.0",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
    "OAI-SearchBot",
    "OAI-SearchBot/1.0",
    "GPTBot",
    "GPTBot/1.1",
    "ClaudeBot",
    "ClaudeBot/1.0",
    "PerplexityBot",
    "PerplexityBot/1.0",
    "NotChatGPT-User",
    "Claude-UserPreview",
    "Claude-User-Preview",
    "X-ChatGPT-User/1.0",
    "ChatGPT-Users",
    "",
  ]) assert.equal(isReader(agent), false, agent);
});

test("non-strings are not readers", () => {
  for (const value of [undefined, null, 0, 1, true, {}, [], ["ChatGPT-User"], { toString: () => "ChatGPT-User" }]) {
    assert.equal(isReader(value), false);
  }
});

test("exported pattern source/flags rebuild a RegExp identical to isReader", async () => {
  const { READER_PATTERN_SOURCE, READER_PATTERN_FLAGS } = await import("./index.mjs");
  assert.equal(READER_PATTERN_FLAGS, "i");
  assert.equal(READER_PATTERN_SOURCE, "(?:^|[\\s(;])(?:ChatGPT-User|Claude-User|Perplexity-User)(?=\\/|[\\s;)]|$)");
  // ES5 / CloudFront Functions compatible: no lookbehind, named groups or Unicode property escapes.
  assert.doesNotMatch(READER_PATTERN_SOURCE, /\(\?<[=!]|\(\?<[A-Za-z]|\\[pPk]\{|\\u\{/);
  assert.match(READER_PATTERN_FLAGS, /^[imgy]*$/);
  const rebuilt = new RegExp(READER_PATTERN_SOURCE, READER_PATTERN_FLAGS);
  assert.equal(rebuilt.global, false);
  for (const ua of [
    "ChatGPT-User", "ChatGPT-User/1.0", "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://example.org)",
    "Claude-User", "Claude-User/1.0 (+https://www.anthropic.com/claude-user)", "perplexity-user/1.0",
    "Mozilla/5.0 (Claude-User)", "Something; claude-user",
    "Mozilla/5.0", "OAI-SearchBot/1.0", "GPTBot", "ClaudeBot", "PerplexityBot", "NotChatGPT-User",
    "Claude-UserPreview", "Claude-User-Preview", "X-ChatGPT-User/1.0", "ChatGPT-Users", "",
  ]) {
    assert.equal(rebuilt.test(ua), isReader(ua), ua);
    assert.equal(rebuilt.test(ua), isReader(ua), `${ua} (repeat: no lastIndex state)`);
  }
});

// --- readerFamily ------------------------------------------------------------

const NON_READERS = [
  "Mozilla/5.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
  "OAI-SearchBot/1.0", "GPTBot/1.1", "ClaudeBot/1.0", "PerplexityBot/1.0", "Googlebot/2.1",
  "NotChatGPT-User", "NotClaude-User/1.0", "X-ChatGPT-User/1.0", "ChatGPT-Users", "Claude-UserPreview",
  "Claude-User-Preview", "Perplexity-User2", "ChatGPT_User/1.0", "ChatGPT-User,Claude-User", "/Claude-User",
  // Case folding must stay ASCII-only: long s (U+017F) is not "s".
  "ChatGPT-U\u017fer/1.0", "Claude-U\u017fer", "",
];

test("READER_FAMILIES is frozen and in pattern order", () => {
  assert.deepEqual(READER_FAMILIES, ["ChatGPT-User", "Claude-User", "Perplexity-User"]);
  assert.ok(Object.isFrozen(READER_FAMILIES));
  assert.ok(READER_PATTERN_SOURCE.includes(`(?:${READER_FAMILIES.join("|")})`));
});

test("readerFamily returns the canonical name for every casing and token boundary", () => {
  const mixed = s => [...s].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join("");
  for (const family of READER_FAMILIES) {
    for (const token of [family, family.toLowerCase(), family.toUpperCase(), mixed(family)]) {
      for (const before of ["", " ", "\t", "(", ";", "Mozilla/5.0 (", "Mozilla/5.0 (compatible; "]) {
        for (const after of ["", "/", "/1.0", " ", "\t", ";", ")", "/1.0; +https://example.org)"]) {
          const ua = before + token + after;
          assert.equal(readerFamily(ua), family, JSON.stringify(ua));
          assert.equal(isReader(ua), true, JSON.stringify(ua));
        }
      }
    }
  }
});

test("the leftmost valid product token wins", () => {
  for (const [ua, family] of [
    ["Claude-User/1.0 ChatGPT-User/1.0", "Claude-User"],
    ["ChatGPT-User/1.0 Claude-User/1.0", "ChatGPT-User"],
    ["Perplexity-User/1.0; Claude-User/1.0", "Perplexity-User"],
    ["perplexity-user chatgpt-user claude-user", "Perplexity-User"],
    ["Mozilla/5.0 (compatible; Claude-User/1.0) Perplexity-User/1.0", "Claude-User"],
    ["NotChatGPT-User/1.0 Claude-User/1.0", "Claude-User"],
    ["ChatGPT-UserPreview/1.0 Perplexity-User/1.0", "Perplexity-User"],
    ["GPTBot/1.0 (ClaudeBot) Claude-User", "Claude-User"],
  ]) assert.equal(readerFamily(ua), family, ua);
});

test("readerFamily is null exactly when isReader is false, with no state between calls", () => {
  const positives = [
    ...READER_FAMILIES, "ChatGPT-User/1.0", "perplexity-user/1.0", "Something; claude-user",
    "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://example.org)", "NotChatGPT-User/1.0 Claude-User/1.0",
  ];
  const vectors = [...positives.map(ua => [ua, true]), ...NON_READERS.map(ua => [ua, false])];
  for (let round = 0; round < 3; round++) {
    for (const [ua, expected] of vectors) {
      for (let repeat = 0; repeat < 2; repeat++) {
        assert.equal(isReader(ua), expected, ua);
        assert.equal(readerFamily(ua) !== null, expected, ua);
      }
    }
  }
});

test("readerFamily is null for non-strings", () => {
  for (const value of [undefined, null, 0, 1, true, {}, [], ["ChatGPT-User"], { toString: () => "ChatGPT-User" }, Symbol("x")]) {
    assert.equal(readerFamily(value), null);
    assert.equal(isReader(value), false);
  }
});

test("the reader pattern and the core public exports are unchanged", () => {
  assert.equal(READER_PATTERN_SOURCE, "(?:^|[\\s(;])(?:ChatGPT-User|Claude-User|Perplexity-User)(?=\\/|[\\s;)]|$)");
  assert.equal(READER_PATTERN_FLAGS, "i");
  assert.deepEqual(Object.keys(core).sort(), [
    "AGENT_FAMILIES", "AGENT_KINDS", "AGENT_PATTERN_FLAGS", "AGENT_PATTERN_SOURCE", "AGENT_VERIFICATIONS",
    "DEFAULT_MAX_BYTES", "DELIVERY_MODES", "READER_PATTERN_FLAGS", "READER_PATTERN_SOURCE", "UNSAFE_REQUEST_HEADERS",
    "agentKindForFamily", "classifyAgent", "extractActions", "htmlToMarkdown", "inspectRequestDelivery", "isReader",
    "isValidAgentClassification", "isValidAgentFamily", "isValidAgentKind", "isValidAgentVerification",
    "optimize", "optimizeHtml", "prefersMarkdown", "prepareActions", "previewActions", "shouldOptimize",
  ]);
});
