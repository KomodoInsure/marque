import { test } from "node:test";
import assert from "node:assert/strict";
import { isReader } from "./index.mjs";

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
