import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as negotiation from "./negotiation.mjs";
import { parseHtmlContentType } from "./policy.mjs";

const { prefersMarkdown, rejectsMarkdown } = negotiation;

function assertAll(expected, headers) {
  for (const header of headers) assert.equal(prefersMarkdown(header), expected, JSON.stringify(header));
}

function assertRejects(expected, headers) {
  for (const header of headers) assert.equal(rejectsMarkdown(header), expected, JSON.stringify(header));
}

test("the module exports two single-parameter functions", () => {
  assert.deepEqual(Object.keys(negotiation), ["prefersMarkdown", "rejectsMarkdown"]);
  assert.equal(prefersMarkdown.length, 1);
  assert.equal(rejectsMarkdown.length, 1);
});

test("the module imports nothing and uses no Node-only API", () => {
  const source = readFileSync(new URL("./negotiation.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\b/m);
  assert.doesNotMatch(source, /^\s*export\b.*\bfrom\b/m);
  for (const banned of ["node:", "import(", "require", "process.", "Buffer", "__dirname", "__filename", "global."]) {
    assert.ok(!source.includes(banned), banned);
  }
});

test("explicit Markdown is preferred", () => {
  assertAll(true, [
    "text/markdown",
    "TEXT/Markdown",
    "  text/markdown\t",
    "text/markdown;q=1",
    "text/markdown;Q=0.5",
    "text/markdown \t; \tq=0.5",
    "text/markdown;q=0.001",
    "text/markdown, */*",
    "*/*, text/markdown",
    "text/markdown, text/*",
    "text/markdown, */*;q=0.8",
    "text/markdown;q=0.9, text/html;q=0.8",
    "text/html;q=0.8, text/markdown;q=0.9",
    "text/markdown;q=0.9,text/html;q=0.899",
    "text/markdown;q=0.1, text/html;q=0",
    "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8",
    "text/markdown;q=0.5, application/json",
    "text/markdown;variant=GFM",
  ]);
});

test("every qvalue form in the RFC grammar is accepted", () => {
  assertAll(true, ["1", "1.", "1.0", "1.00", "1.000", "0.1", "0.12", "0.123"].map(q => `text/markdown;q=${q}`));
  assertAll(false, ["0", "0.", "0.0", "0.00", "0.000"].map(q => `text/markdown;q=${q}`));
});

test("empty list elements are allowed", () => {
  assertAll(true, [",text/markdown", "text/markdown,", ", ,,text/markdown , ,\t, text/html;q=0.5,,"]);
  assertAll(false, [",", ",,", " , ,\t"]);
});

test("ties and higher-priority HTML keep HTML", () => {
  assertAll(false, [
    "text/markdown, text/html",
    "text/html, text/markdown",
    "text/markdown;q=0.8, text/html;q=0.8",
    "text/markdown;q=0.8, text/html;q=0.80",
    "text/markdown, text/html;q=1.000",
    "text/markdown;q=0.7, text/html;q=0.9",
    "text/markdown;q=0.5, TEXT/HTML",
    "text/markdown;q=0.5, text/*",
    "text/markdown;q=0.5, */*;q=0.8",
  ]);
});

test("the most specific HTML range decides", () => {
  assertAll(true, [
    "text/markdown;q=0.5, text/html;q=0.4, text/*, */*",
    "text/markdown;q=0.5, text/*;q=0.5, */*",
    "text/markdown;q=0.5, */*, text/*;q=0",
  ]);
  assertAll(false, [
    "text/markdown;q=0.5, text/html;q=0.5, */*;q=0.1",
    "text/markdown;q=0.5, text/*;q=0.6, */*;q=0.1",
  ]);
});

test("repeated ranges resolve towards HTML", () => {
  assertAll(false, [
    "text/markdown;q=0.8, text/html;q=0.1, text/html;q=0.9",
    "text/markdown;q=0.8, text/html;q=0.9, text/html;q=0.1",
    "text/markdown;q=0.8, text/html;level=1;q=0.9, text/html;q=0.1",
    "text/markdown;q=0.5, text/*;q=0.1, text/*;q=0.6",
    "text/markdown;q=0.5, */*;q=0.6, */*;q=0.1",
    "text/markdown;q=0.9, text/markdown;q=0.3, text/html;q=0.5",
    "text/markdown;q=0.3, text/markdown;q=0.9, text/html;q=0.5",
  ]);
  assertAll(true, ["text/markdown;q=0.9, text/markdown;q=0.6, text/html;q=0.5"]);
});

test("wildcards alone, browser defaults and other types are not a Markdown request", () => {
  assertAll(false, [
    "*/*",
    "text/*",
    "text/*, */*;q=0.1",
    "text/html",
    "text/html;q=0, */*",
    "text/html, application/xhtml+xml, application/xml;q=0.9, */*;q=0.8",
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    "application/json",
    "text/plain",
    "text/x-markdown",
    "text/markdownx",
    "application/markdown",
  ]);
});

test("q=0 excludes Markdown wherever it appears", () => {
  assertAll(false, [
    "text/markdown;q=0",
    "text/markdown;q=0.000",
    "text/markdown;q=0, */*",
    "text/markdown;q=0.9, text/markdown;q=0",
    "text/markdown;q=0, text/markdown;q=0.9",
    "text/markdown;charset=utf-8;q=0, text/markdown",
    "text/markdown;q=0, text/html;q=0",
  ]);
});

test("quoted parameters cannot hide or invent media ranges", () => {
  assertAll(false, [
    'text/html; profile="a, text/markdown; q=1"; q=0.5',
    'text/html; profile="\\", text/markdown; q=1"; q=0.5',
    'text/html; profile="a\\\\\\", text/markdown"',
    // The \\ pair ends before the closing quote, so the text/html after it is real.
    'text/markdown; profile="a\\\\", text/html; profile="b"',
  ]);
  assertAll(true, [
    'text/markdown; profile="a, text/html; q=1"; q=0.9, text/html; q=0.5',
    'text/markdown; profile="\\", text/html, \\""; q=0.9, text/html; q=0.5',
    'text/markdown; profile="a\\\\"; q=0.9, text/html; q=0.5',
    'text/html; profile="a\\\\"; q=0.5, text/markdown',
    'text/markdown; profile=""',
    'text/markdown; profile="tab\there \xe9"',
    'text/markdown; profile=";q=0"',
  ]);
});

test("extension parameters after the weight may omit their value", () => {
  assertAll(true, [
    "text/markdown; q=0.9; ext=1; flag, text/html; q=0.5",
    'text/markdown; q=0.9; ext="a, b; c"; flag',
    "text/markdown;q=0.9;flag;ext=1",
  ]);
  assertAll(false, [
    "text/markdown; flag",
    "text/markdown; flag; q=0.9",
    "text/markdown; q=0.9; ext=",
    "text/markdown; q=0.9; q",
    "text/markdown; q=0.9; charset",
  ]);
});

test("UTF-8 charset labels match, in step with policy.mjs", () => {
  for (const label of ["utf-8", "utf8", "unicode-1-1-utf-8", "unicode11utf8", "unicode20utf8", "x-unicode20utf8", "UTF-8"]) {
    assert.deepEqual(parseHtmlContentType(`text/html; charset=${label}`), { charset: "utf-8" }, label);
    assertAll(true, [
      `text/markdown; charset=${label}`,
      `text/markdown; Charset="${label}"`,
      `text/markdown; charset=" ${label} "; q=0.9, text/html; q=0.8`,
      `text/markdown; q=0.9; charset=${label}`,
    ]);
  }
  assertAll(true, ['text/markdown; charset="utf\\-8"']);
});

test("a range with another charset does not match the UTF-8 Markdown", () => {
  assertAll(false, [
    "text/markdown; charset=iso-8859-1",
    'text/markdown; charset="utf-16"',
    'text/markdown; charset=""',
    "text/markdown; charset=us-ascii, */*",
    "text/markdown; q=0.9; charset=iso-8859-1",
    "text/markdown; charset=iso-8859-1, text/markdown; q=0.5, text/html; q=0.8",
  ]);
  assertAll(true, [
    "text/markdown; charset=iso-8859-1, text/markdown; charset=utf-8",
    "text/markdown; charset=iso-8859-1; q=0, text/markdown",
  ]);
});

test("malformed headers fail closed, even next to a valid Markdown range", () => {
  const malformed = [
    // quoted-string
    'text/plain; a="b',
    'text/plain; a="',
    'text/plain; a="b\\',
    'text/plain; a="b\\"',
    'text/plain; a="b"c',
    'text/plain; a="b" c',
    'text/plain; a=b"c"',
    "text/plain; a=b\\c",
    'text/plain"',
    '"text/plain"',
    // q
    ...["1.5", "-0.1", "0.1234", "1.001", "1.0000", '"0.9"', "abc", "", ".5", "2", "+1", "1e0", "00", "0,5", "0.5 0.6"]
      .map(q => `text/plain;q=${q}`),
    "text/plain;q",
    "text/plain;q=0.9;q=0.9",
    "text/plain;q=0.9;Q=0.8",
    "text/plain;q=0.9;ext=1;q=0.8",
    // media range
    "*/markdown",
    "*/html",
    "text",
    "text/",
    "/plain",
    "/",
    "*",
    "text /plain",
    "text/ plain",
    "text/plain/x",
    "text/plain text/html",
    "text/pl@in",
    "tex\xe9/plain",
    // parameters
    "text/plain;",
    "text/plain;;q=0.5",
    "text/plain; ;q=0.5",
    "text/plain;q=0.5;",
    "text/plain;=b",
    "text/plain;a=",
    "text/plain;a",
    "text/plain;a =b",
    "text/plain;a= b",
    "text/plain;a=b=c",
    "text/plain;charset=utf-8;charset=utf-8",
  ];
  // Every case is rejected for the header as a whole, whichever side it is on.
  assertAll(false, malformed);
  assertAll(false, malformed.map(m => `text/markdown, ${m}`));
  assertAll(false, malformed.filter(m => !/"$|\\$/.test(m)).map(m => `${m}, text/markdown`));
  // The same defects on the Markdown range itself.
  assertAll(false, malformed.map(m => m.replaceAll("text/plain", "text/markdown")));
  assert.equal(prefersMarkdown("text/markdown, text/plain;q=0.5"), true, "control: the valid form is accepted");
});

test("control characters and non-octet characters fail closed anywhere", () => {
  const codes = [...Array(0x20).keys(), 0x7f, 0x100, 0x2028, 0xd800].filter(c => c !== 0x09);
  for (const code of codes) {
    const c = String.fromCharCode(code);
    assertAll(false, [
      `${c}text/markdown`,
      `text/markdown${c}`,
      `text/markdown;${c}q=0.9`,
      `text/markdown;a="b${c}c"`,
      `text/markdown;a="b\\${c}c"`,
    ]);
  }
  assertAll(false, ["text/markdown\r\n", "text/markdown,\r\n text/html;q=0.5"]);
});

test("empty and whitespace-only headers are false", () => {
  assertAll(false, ["", " ", "\t", " \t "]);
});

test("headers over 4096 characters are rejected without parsing", () => {
  const pad = length => "text/markdown" + " ".repeat(length - "text/markdown".length);
  assert.equal(pad(4096).length, 4096);
  assert.equal(prefersMarkdown(pad(4096)), true);
  assert.equal(prefersMarkdown(pad(4097)), false);
  assert.equal(prefersMarkdown("text/markdown" + ",".repeat(1_000_000)), false);
});

test("non-strings are false and never throw", () => {
  const hostile = { toString() { throw new Error("no"); }, get length() { throw new Error("no"); } };
  for (const value of [
    undefined, null, true, 0, 1, NaN, 1n, Symbol("text/markdown"), {}, [], ["text/markdown"], () => "text/markdown",
    new String("text/markdown"), new Headers({ accept: "text/markdown" }), hostile,
  ]) assert.equal(prefersMarkdown(value), false);
  assert.equal(prefersMarkdown(), false);
});

test("rejectsMarkdown: missing, empty, or omitting text/markdown returns false", () => {
  assertRejects(false, [
    undefined,
    null,
    "",
    " ",
    "\t",
    ",",
    ",,",
    "text/html",
    "text/html,application/xhtml+xml",
    "text/html, application/xhtml+xml, application/xml;q=0.9, */*;q=0.8",
    "*/*",
    "text/*",
    "application/json",
    "text/markdown",
    "text/markdown;q=0.5, text/html",
    "text/markdown;charset=iso-8859-1;q=0",
    "text/markdown;charset=utf-8;q=0.5, text/*;q=0, */*;q=0",
    "text/html, text/*;q=0.5, */*;q=0",
    'text/html; profile="text/markdown;q=0"',
  ]);
  assert.equal(rejectsMarkdown(), false);
});

test("rejectsMarkdown: explicit q=0 refusal returns true", () => {
  assertRejects(true, [
    "text/markdown;q=0",
    "TEXT/Markdown;Q=0",
    "text/markdown;q=0.000",
    "text/markdown;q=0.",
    "text/markdown;q=0, */*",
    "text/markdown;q=0.9, text/markdown;q=0",
    "text/markdown;q=0, text/markdown;q=0.9",
    "text/markdown;charset=utf-8;q=0",
    "text/markdown;charset=UTF-8;q=0, text/html",
    "text/*;q=0",
    "text/*;charset=utf-8;q=0, text/html",
    "text/html, */*;q=0",
    "*/*;q=0",
  ]);
});

test("rejectsMarkdown: malformed, oversized, control-char, or non-string input fails closed (true)", () => {
  const hostile = { toString() { throw new Error("no"); }, get length() { throw new Error("no"); } };
  assertRejects(true, [
    "text/markdown;q=2",
    "text/markdown;;",
    'text/html; a="unclosed',
    "*/markdown",
    "text/html\r\n",
    `text/html\u0000`,
    "text/html" + " ".repeat(4097),
    true,
    false,
    0,
    1,
    NaN,
    {},
    [],
    ["text/html"],
    new String("text/html"),
  ]);
  assert.equal(rejectsMarkdown(hostile), true);
});

test("prefersMarkdown(h) implies !rejectsMarkdown(h)", () => {
  for (const h of [
    "text/markdown",
    "text/markdown;q=0.9, text/html;q=0.8",
    "text/markdown, */*;q=0",
    "text/markdown;charset=utf-8, text/*;q=0",
  ]) {
    assert.equal(prefersMarkdown(h), true, h);
    assert.equal(rejectsMarkdown(h), false, h);
  }
});
