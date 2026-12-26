// The Redis store without a server. A small interpreter runs the store's real Lua
// scripts on an in-process copy of the few commands they use, and refuses what
// Redis Cluster would. ./redis-live.mjs repeats the important parts on a server.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { runCacheStoreConformanceTests } from "./conformance.mjs";
import { createCompactHtmlCache, createMemoryCacheStore, isCacheStore } from "./index.mjs";
import { createEntryRecord, scopeKey } from "./policy.mjs";
import { DEFAULT_REDIS_STORE_OPTIONS, createRedisCacheStore, isRedisCacheStore } from "./redis.mjs";

// --- Lua ---------------------------------------------------------------------------
//
// Only what the scripts use: functions return one value, and only # counts bytes.
// nil is undefined. Anything unknown throws, as it would in Redis.

class LuaTable {
  constructor(items = []) { this.map = new Map(items.map((item, i) => [i + 1, item])); }
  get(key) { return this.map.get(key); }
  set(key, value) { if (value === undefined) this.map.delete(key); else this.map.set(key, value); }
  get length() {
    let n = 0;
    while (this.map.has(n + 1)) n++;
    return n;
  }
  toArray() { return Array.from({ length: this.length }, (_, i) => this.get(i + 1)); }
}

const isTrue = value => value !== undefined && value !== false;
/** Lua 5.1 writes numbers as %.14g, so a large one loses digits. */
const luaText = value => {
  if (typeof value !== "number") return String(value);
  return Number.isInteger(value) && Math.abs(value) < 1e14 ? String(value) : value.toExponential(13);
};
function luaNumber(value) {
  if (typeof value === "number") return value;
  return typeof value === "string" && /^\s*-?\d+(?:\.\d+)?(?:e[+-]?\d+)?\s*$/i.test(value) ? Number(value) : undefined;
}

const LUA_TOKEN = /\s+|--[^\n]*|(?<name>[A-Za-z_]\w*)|(?<number>\d+(?:\.\d+)?)|'(?<string>(?:[^'\\\n]|\\\d+)*)'|(?<symbol>\.\.|[=~<>]=|[-+#<>=(){}[\],.])/y;
const LUA_KEYWORDS = new Set("and do else elseif end false for function if in local nil not or return then true while".split(" "));
const BINARY = [["or"], ["and"], ["<", ">", "<=", ">=", "~=", "=="], [".."], ["+", "-"]]; // loosest first

function tokenize(source) {
  const tokens = [];
  LUA_TOKEN.lastIndex = 0;
  while (LUA_TOKEN.lastIndex < source.length) {
    const at = LUA_TOKEN.lastIndex;
    const match = LUA_TOKEN.exec(source);
    assert.ok(match, `Lua the tests understand, at: ${source.slice(at, at + 40)}`);
    const { name, number, string, symbol } = match.groups;
    if (name !== undefined) tokens.push(LUA_KEYWORDS.has(name) ? { type: name } : { type: "name", value: name });
    else if (number !== undefined) tokens.push({ type: "number", value: Number(number) });
    else if (string !== undefined) {
      tokens.push({ type: "string", value: string.replace(/\\(\d+)/g, (_, code) => String.fromCharCode(Number(code))) });
    } else if (symbol !== undefined) tokens.push({ type: symbol });
  }
  return tokens;
}

function applyBinary(operator, a, b) {
  if (operator === "==") return a === b;
  if (operator === "~=") return a !== b;
  if (operator === "..") {
    for (const side of [a, b]) assert.ok(["string", "number"].includes(typeof side), `attempt to concatenate a ${typeof side}`);
    return luaText(a) + luaText(b);
  }
  if (operator === "+" || operator === "-") {
    assert.ok(typeof a === "number" && typeof b === "number", "arithmetic on numbers");
    return operator === "+" ? a + b : a - b;
  }
  assert.ok(typeof a === "number" && typeof b === "number", `attempt to compare ${typeof a} with ${typeof b}`);
  return { "<": a < b, ">": a > b, "<=": a <= b, ">=": a >= b }[operator];
}

/** Compile a script to a function of its global variables. Expressions become functions of a scope. */
function compileLua(source) {
  const tokens = tokenize(source);
  let at = 0;
  const peek = type => tokens[at]?.type === type;
  const accept = type => (peek(type) ? tokens[at++] : null);
  const expect = type => accept(type) ?? assert.fail(`expected ${type}, got ${JSON.stringify(tokens.slice(at, at + 5))}`);
  const list = parse => {
    const items = [parse()];
    while (accept(",")) items.push(parse());
    return items;
  };

  const find = (scope, name) => {
    for (let s = scope; s; s = s.parent) if (s.vars.has(name)) return s.vars;
    return assert.fail(`undefined Lua variable ${name}`);
  };
  const child = (parent, entries = []) => ({ parent, vars: new Map(entries) });

  function parsePrimary() {
    const token = tokens[at++];
    let node;
    if (token.type === "name") node = { get: s => find(s, token.value).get(token.value), set: (s, v) => find(s, token.value).set(token.value, v) };
    else if (token.type === "(") {
      node = { get: parseExpression().get };
      expect(")");
    } else if (token.type === "{") {
      const items = peek("}") ? [] : list(parseExpression);
      expect("}");
      return { get: s => {
        const table = new LuaTable();
        items.forEach((item, i) => table.set(i + 1, item.get(s)));
        return table;
      } };
    } else {
      const constants = { string: token.value, number: token.value, nil: undefined, true: true, false: false };
      assert.ok(Object.hasOwn(constants, token.type), `unexpected ${token.type}`);
      return { get: () => constants[token.type] };
    }
    for (;;) {
      const object = node.get;
      if (accept("(")) {
        const args = peek(")") ? [] : list(parseExpression);
        expect(")");
        node = { isCall: true, get: s => object(s)(...args.map(arg => arg.get(s))) };
      } else if (peek(".") || peek("[")) {
        let key;
        if (accept(".")) {
          const { value } = expect("name");
          key = () => value;
        } else {
          expect("[");
          key = parseExpression().get;
          expect("]");
        }
        const tableOf = s => {
          const table = object(s);
          assert.ok(table instanceof LuaTable, "attempt to index something that is no table");
          return table;
        };
        node = { get: s => tableOf(s).get(key(s)), set: (s, v) => tableOf(s).set(key(s), v) };
      } else return node;
    }
  }

  function parseUnary() {
    if (accept("not")) {
      const operand = parseUnary();
      return { get: s => !isTrue(operand.get(s)) };
    }
    if (accept("#")) {
      const operand = parseUnary();
      return { get: s => {
        const value = operand.get(s);
        if (typeof value === "string") return Buffer.byteLength(value);
        assert.ok(value instanceof LuaTable, "the length of a table or string");
        return value.length;
      } };
    }
    return parsePrimary();
  }

  function parseBinary(level) {
    if (level === BINARY.length) return parseUnary();
    let left = parseBinary(level + 1);
    for (let operator; (operator = BINARY[level].find(accept));) {
      const [a, b, name] = [left, parseBinary(level + 1), operator];
      if (name === "or") left = { get: s => { const value = a.get(s); return isTrue(value) ? value : b.get(s); } };
      else if (name === "and") left = { get: s => { const value = a.get(s); return isTrue(value) ? b.get(s) : value; } };
      else left = { get: s => applyBinary(name, a.get(s), b.get(s)) };
    }
    return left;
  }
  const parseExpression = () => parseBinary(0);
  const parseName = () => expect("name").value;

  /** Statements return undefined, or `{ value }` once `return` ran. */
  function parseBlock(...ends) {
    const statements = [];
    while (at < tokens.length && !ends.some(peek)) statements.push(parseStatement());
    return scope => {
      for (const run of statements) {
        const result = run(scope);
        if (result) return result;
      }
      return undefined;
    };
  }

  function parseFunction() {
    expect("(");
    const names = peek(")") ? [] : list(parseName);
    expect(")");
    const body = parseBlock("end");
    expect("end");
    return scope => (...args) => body(child(scope, names.map((name, i) => [name, args[i]])))?.value;
  }

  function parseStatement() {
    if (accept("local")) {
      if (accept("function")) {
        const name = parseName();
        const make = parseFunction();
        return s => { s.vars.set(name, undefined); s.vars.set(name, make(s)); };
      }
      const names = list(parseName);
      const values = accept("=") ? list(parseExpression) : [];
      return s => {
        const results = values.map(value => value.get(s));
        names.forEach((name, i) => s.vars.set(name, results[i]));
      };
    }
    if (accept("if")) {
      const branches = [];
      let otherwise = null;
      do {
        const condition = parseExpression();
        expect("then");
        branches.push([condition, parseBlock("elseif", "else", "end")]);
      } while (accept("elseif"));
      if (accept("else")) otherwise = parseBlock("end");
      expect("end");
      return s => {
        const branch = branches.find(([condition]) => isTrue(condition.get(s)));
        return (branch ? branch[1] : otherwise)?.(child(s));
      };
    }
    if (accept("while")) {
      const condition = parseExpression();
      expect("do");
      const body = parseBlock("end");
      expect("end");
      return s => {
        for (let i = 0; isTrue(condition.get(s)); i++) {
          assert.ok(i < 10_000, "a loop that ends");
          const result = body(child(s));
          if (result) return result;
        }
        return undefined;
      };
    }
    if (accept("for")) {
      const names = list(parseName);
      const isNumeric = accept("=") !== null;
      if (!isNumeric) expect("in");
      const values = list(parseExpression);
      expect("do");
      const body = parseBlock("end");
      expect("end");
      return s => {
        const [first, last, step = 1] = values.map(value => value.get(s));
        const rounds = isNumeric ? Array.from({ length: Math.max(0, Math.floor((last - first) / step) + 1) }, (_, i) => [first + i * step]) : first;
        for (const round of rounds) {
          const result = body(child(s, names.map((name, i) => [name, round[i]])));
          if (result) return result;
        }
        return undefined;
      };
    }
    if (accept("return")) {
      const value = parseExpression();
      return s => ({ value: value.get(s) });
    }
    const targets = list(parsePrimary);
    if (targets.length === 1 && targets[0].isCall) return s => { targets[0].get(s); };
    expect("=");
    const values = list(parseExpression);
    return s => {
      const results = values.map(value => value.get(s));
      targets.forEach((target, i) => target.set(s, results[i]));
    };
  }

  const block = parseBlock();
  return globals => block(child({ parent: null, vars: new Map(Object.entries(globals)) }))?.value;
}

const luaLibrary = functions => {
  const table = new LuaTable();
  for (const [name, value] of Object.entries(functions)) table.set(name, value);
  return table;
};
const LUA_GLOBALS = {
  tonumber: luaNumber,
  tostring: luaText,
  ipairs: table => table.toArray().map((value, i) => [i + 1, value]),
  math: luaLibrary({ min: Math.min, max: Math.max }),
  string: luaLibrary({
    gmatch(text, pattern) {
      assert.equal(pattern, "[^,]+");
      return text.split(",").filter(Boolean).map(item => [item]);
    },
  }),
  table: luaLibrary({
    concat: (table, separator) => table.toArray().map(luaText).join(separator),
    remove(table, position) {
      const items = table.toArray();
      const [removed] = items.splice(position - 1, 1);
      table.map = new LuaTable(items).map;
      return removed;
    },
  }),
};

// --- Redis -------------------------------------------------------------------------

/** The Redis Cluster slot of a key: CRC16 of its first hash tag, or of all of it. */
function slotOf(key) {
  const hashed = /^[^{]*\{([^}]+)\}/.exec(key)?.[1] ?? key;
  let crc = 0;
  for (const byte of Buffer.from(hashed)) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc % 16_384;
}

const sha1 = text => createHash("sha1").update(text).digest("hex");
const sha256 = text => createHash("sha256").update(text).digest("hex");
const compiled = new Map(); // script text -> function

/** A Redis Cluster node in memory that allows only what the store may use. `log` lists the commands it got. */
function createFakeRedis(clock = Date.now) {
  const data = new Map(); // key -> { hash, expiresAtMs }
  const scripts = new Map(); // sha1 -> text
  const log = [];
  const calls = []; // what scripts did, without the values they wrote

  function live(key) {
    if (data.get(key)?.expiresAtMs < clock()) data.delete(key); // still there in its last millisecond
    return data.get(key);
  }
  const commands = {
    HMGET: (key, ...fields) => new LuaTable(fields.map(field => live(key)?.hash.get(field) ?? false)),
    HGET: (key, field) => live(key)?.hash.get(field) ?? false,
    HSET(key, ...pairs) {
      assert.ok(pairs.length > 0 && pairs.length % 2 === 0, "HSET gets pairs");
      if (!live(key)) data.set(key, { hash: new Map(), expiresAtMs: Infinity });
      for (let i = 0; i < pairs.length; i += 2) live(key).hash.set(pairs[i], pairs[i + 1]);
      return pairs.length / 2;
    },
    HDEL(key, ...fields) {
      const removed = fields.filter(field => live(key)?.hash.delete(field)).length;
      if (live(key)?.hash.size === 0) data.delete(key);
      return removed;
    },
    HINCRBY(key, field, increment) {
      const value = BigInt(live(key)?.hash.get(field) ?? "0") + BigInt(increment);
      commands.HSET(key, field, String(value));
      return Number(value);
    },
    DEL: key => (live(key) ? Number(data.delete(key)) : 0),
    PTTL(key) {
      const entry = live(key);
      if (!entry) return -2;
      return entry.expiresAtMs === Infinity ? -1 : entry.expiresAtMs - clock();
    },
    PEXPIRE(key, ttl) {
      const ms = Number(ttl);
      assert.ok(/^\d+$/.test(ttl) && ms > 0, `PEXPIRE with ${ttl}`);
      if (live(key)) live(key).expiresAtMs = clock() + ms;
      return live(key) ? 1 : 0;
    },
  };

  /** What a client gets for what a script returned: a table ends at its first nil, and false is null. */
  function toReply(value) {
    if (value instanceof LuaTable) return value.toArray().map(toReply);
    if (value === undefined || value === false) return null;
    return typeof value === "number" ? Math.trunc(value) : value;
  }

  function runScript(text, count, rest) {
    const keys = rest.slice(0, Number(count));
    if (new Set(keys.map(slotOf)).size !== 1) throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
    if (!compiled.has(text)) compiled.set(text, compileLua(text));
    const call = (name, key, ...args) => {
      assert.ok(Object.hasOwn(commands, name), `a script may not use ${name}`);
      assert.ok(keys.includes(key), `${name} on a key that was not declared`);
      for (const arg of args) assert.ok(typeof arg === "string" || Number.isSafeInteger(arg), `${name} gets text or integers, not ${typeof arg}`);
      calls.push([name, key.replace(/^.*\}:/, "").slice(0, 1), ...args.filter(arg => /^[a-z_]\w*(?::|$)/i.test(arg))].join(" "));
      return commands[name](key, ...args.map(String));
    };
    const reply = compiled.get(text)({
      ...LUA_GLOBALS, KEYS: new LuaTable(keys), ARGV: new LuaTable(rest.slice(Number(count))), redis: luaLibrary({ call }),
    });
    return toReply(reply);
  }

  function execute(args) {
    assert.ok(Array.isArray(args) && args.every(arg => typeof arg === "string"), "every argument is a string");
    log.push(args);
    const [command, subject, count, ...rest] = args;
    assert.ok(command === "EVALSHA" || command === "EVAL", `${command} is never sent`);
    if (command === "EVAL") scripts.set(sha1(subject), subject);
    const text = command === "EVAL" ? subject : scripts.get(subject);
    if (text === undefined) throw new Error("NOSCRIPT No matching script. Please use EVAL.");
    return runScript(text, count, rest);
  }

  return {
    log,
    calls,
    scripts,
    sendCommand: async args => execute(args),
    keys: () => [...data.keys()].filter(live),
    hash: key => live(key)?.hash,
    ttl: key => commands.PTTL(key),
    del: key => commands.DEL(key),
    expire: (key, ms) => commands.PEXPIRE(key, String(ms)),
    get generationKey() { return this.keys().find(key => key.endsWith("}:g")); },
    get pageKeys() { return this.keys().filter(key => key.includes("}:u:")); },
  };
}

function createClock() {
  const clock = () => clock.ms;
  clock.ms = Date.now();
  clock.advance = delta => { clock.ms += delta; };
  return clock;
}

// --- Fixtures ------------------------------------------------------------------------

const URL_A = "https://example.com/pricing";
const NO_CACHE = Object.freeze({ "cache-control": "no-cache" });
const LANGUAGE = Object.freeze({ vary: "Accept-Language" });
const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const CHECK = Object.freeze({ endpoint: "/api/check", format: "markdown" });
const [EN, FR] = ["en", "fr"].map(language => Object.freeze({ "accept-language": language }));

/** An entry as the cache makes it. `language` null: the page does not vary. */
function createEntry(clock, {
  url = URL_A, language = null, vary = language === null ? "" : "accept-language", body = "page", etag = '"v1"', order = 1,
  lineageId = `l${order}`, freshMs = 60_000, staleMs = 3_600_000, ...more
} = {}) {
  const splitting = vary === "" ? [] : [vary];
  const variant = splitting.map(name => `${name}=1:${language}`).join("");
  return createEntryRecord({
    canonicalUrl: url, pathname: new URL(url).pathname, varySignature: vary, variantKey: `${vary}\x1f${variant}`, splitting, absent: [], variant,
    etag, initialAgeMs: 0, responseTimeMs: clock(), freshUntilMs: clock() + freshMs, requiresRevalidation: false,
    cdnHeaders: [], replayHeaders: [["content-type", "text/html"]], compactVary: "User-Agent", order, lineageId,
    bodyBytes: new TextEncoder().encode(body), ...more,
  }, { maxStaleRevalidateMs: staleMs });
}

/** A store on an empty fake server, with the virtual clock of both. */
function setup(options = {}) {
  const clock = createClock();
  const redis = createFakeRedis(clock);
  const store = createRedisCacheStore({ sendCommand: redis.sendCommand, now: clock, ...options });
  /** Fetch and store one page. */
  const save = async (fields = {}) => {
    const token = await store.beginFetch(fields.url ?? URL_A);
    const entry = createEntry(clock, { order: token.order, ...fields });
    return { entry, token, result: await store.put(entry, { token }) };
  };
  return { clock, redis, store, save };
}

const bodiesOf = ({ entries }) => entries.map(({ bodyBytes }) => new TextDecoder().decode(bodyBytes)).sort();
const supersedeWith = ({ varySignature, variantKey }, more) => ({ varySignature, variantKey, etag: null, ...more });

/** A public page. `headers` override; null removes. */
const page = (version, headers = {}) => new Response(`full ${version}`, {
  headers: Object.entries({ "content-type": "text/html", "cache-control": "public, max-age=600", etag: `"${version}"`, ...headers }).filter(([, value]) => value !== null),
});
const transform = async response => (response.status === 200
  ? { response: new Response((await response.text()).replace("full ", ""), { headers: response.headers }), rewritten: true }
  : { response, rewritten: false });

/** The same as Markdown, with one action, as core reports it. */
const toMarkdown = async upstream => {
  const { response, rewritten } = await transform(upstream);
  if (!rewritten) return { response, rewritten };
  for (const [name, value] of Object.entries({ "content-type": MARKDOWN_TYPE, "x-content-type-options": "nosniff", link: `<${URL_A}>; rel="canonical"` })) response.headers.set(name, value);
  return { response, rewritten, deliveredActions: [CHECK] };
};

/** One server instance on a store. `origin.answer` makes the response of every fetch. `last` is what resolve() returned last. */
function createInstance(store, clock, origin, { transform: ownTransform = transform, ...options } = {}) {
  const failures = [];
  const instance = { last: null };
  const cache = createCompactHtmlCache({ now: clock, onStoreError: ({ op, reason }) => { failures.push(`${op} ${reason}`); }, ...options, store });
  const get = async (headers = {}, url = URL_A) => {
    const result = await cache.resolve({
      request: new Request(url, { headers }),
      fetchUpstream: async () => { origin.fetches++; return origin.answer(url); },
      transform: ownTransform,
    });
    instance.last = result;
    return `${result.cacheStatus} ${await result.response.text()}`;
  };
  return Object.assign(instance, { cache, get, failures });
}

/** Timeouts do not keep a process alive, so a test that only waits for one must. */
function stayAlive(t) {
  const timer = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(timer));
}
const createOrigin = () => ({ fetches: 0, answer: () => page("v1") });

/** Send a request whose answer is on its way until the returned function is called. */
async function startSlow(instance, origin, answer, headers) {
  let arrive;
  origin.answer = () => new Promise(resolve => { arrive = () => resolve(answer); });
  const result = instance.get(headers);
  while (!arrive) await delay(1);
  return () => { arrive(); return result; };
}

/** What another instance does while an older page is on its way: the origin's answer to it, or a purge. */
const NEWER = {
  "new-public": one => one.get(),
  "new-variant": (one, origin) => { origin.answer = () => page("new", LANGUAGE); return one.get(); },
  ...Object.fromEntries(["no-cache", "private", "no-store", "no-transform"].map(directive =>
    [directive, (one, origin) => { origin.answer = () => page("new", { "cache-control": directive }); return one.get(); }])),
  "page-gone": (one, origin) => { origin.answer = () => new Response("gone", { status: 404 }); return one.get(); },
  "a reader's no-store": one => one.get({ "cache-control": "no-store" }),
  purge: one => one.cache.invalidate(URL_A),
};

// --- Module --------------------------------------------------------------------------

test("the module uses Web APIs only, imports only the policy, and is itself opt-in", () => {
  const source = readFileSync(new URL("./redis.mjs", import.meta.url), "utf8");
  for (const forbidden of [/["']node:/, /\bBuffer\b/, /\bprocess\./, /\brequire\(/, /\bimport\(/, /\beval\(/, /new Function/, /\bcjson\b/]) {
    assert.doesNotMatch(source, forbidden);
  }
  assert.deepEqual([...source.matchAll(/\bfrom "([^"]+)"/g)].map(match => match[1]), ["./policy.mjs"]);
  for (const file of ["index", "policy", "memory", "front"]) {
    assert.doesNotMatch(readFileSync(new URL(`./${file}.mjs`, import.meta.url), "utf8"), /redis\.mjs/, file);
  }
});

test("importing the module and creating a store use no clock, timer, random number or connection", async t => {
  const refuse = () => { throw new Error("not allowed outside a request"); };
  for (const [object, name] of [[globalThis.crypto, "getRandomValues"], [Date, "now"], [globalThis, "setTimeout"]]) t.mock.method(object, name, refuse);
  const { createRedisCacheStore: create } = await import("./redis.mjs?fresh");
  assert.ok(isRedisCacheStore(create({ sendCommand: refuse })), "a store of another copy is recognised too");
});

test("isRedisCacheStore() is true only for a store itself", () => {
  const { store } = setup();
  assert.ok(isRedisCacheStore(store) && isCacheStore(store) && Object.isFrozen(store));
  for (const other of [{ ...store }, Object.create(store), createMemoryCacheStore(), null, undefined, "store", new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("no"); } })]) {
    assert.equal(isRedisCacheStore(other), false);
  }
  assert.equal(store.stats(), null);
});

// --- Options -------------------------------------------------------------------------

test("options are checked", () => {
  assert.ok(Object.isFrozen(DEFAULT_REDIS_STORE_OPTIONS));
  assert.deepEqual({ ...DEFAULT_REDIS_STORE_OPTIONS }, {
    keyPrefix: "marque:cache", maxEntryBytes: 524_288, maxVariantsPerUrl: 4, maxTtlMs: 3_900_000, generationTtlMs: 4_200_000, operationTimeoutMs: 500,
  });
  const sendCommand = async () => null;
  const client = { sendCommand };
  for (const options of [undefined, null, [], {}, { client: null }, { client, sendCommand }, { client: {} }, { client: "redis://" }, { sendCommand: client },
    // Every function has a call(), which is not that of ioredis.
    { client: () => {} }, { client: sendCommand }, { client: Object.assign(() => {}, client) }, { client: Object.create(Function.prototype) }]) {
    assert.throws(() => createRedisCacheStore(options), { name: "TypeError", message: /^marque: / });
  }
  const bad = {
    keyPrefix: ["", "a{b", "a}b", "a b", "a\n", "a*", "a?", "[a]", "x".repeat(65), 1, null],
    maxEntryBytes: [255, 1.5, "1024", null], maxVariantsPerUrl: [0, 33], maxTtlMs: [999, 2_592_000_001, Infinity],
    generationTtlMs: [999, 2_592_000_001], operationTimeoutMs: [0, 30_001], now: [1], namespace: ["a b"], version: [""], typo: [1],
  };
  for (const [name, values] of Object.entries(bad)) {
    for (const value of values) {
      assert.throws(() => createRedisCacheStore({ sendCommand, [name]: value }), { name: "TypeError", message: /^marque: / }, `${name}: ${value}`);
    }
  }
  createRedisCacheStore({ sendCommand, client: undefined, keyPrefix: "a.b_c:d-1", maxTtlMs: 2_592_000_000, maxVariantsPerUrl: 32, operationTimeoutMs: 30_000 });
});

test("purges are remembered longer than any page lives", async () => {
  for (const [options, expectedMs] of [
    [{}, 4_200_000], [{ maxTtlMs: 5_000 }, 4_200_000], [{ maxTtlMs: 7_200_000 }, 7_500_000], [{ maxTtlMs: 2_592_000_000 }, 2_592_000_000],
    [{ generationTtlMs: 600_000 }, 600_000], [{ maxTtlMs: 10_000, generationTtlMs: 20_000 }, 20_000],
  ]) {
    const { store, redis } = setup(options);
    await store.beginFetch(URL_A);
    assert.equal(redis.ttl(redis.generationKey), expectedMs);
  }
  const explicit = setup({ maxTtlMs: 10_000, generationTtlMs: 20_000 });
  await explicit.save();
  await explicit.store.invalidatePath("/pricing");
  assert.equal(explicit.redis.ttl(explicit.redis.generationKey), 20_000, "an explicit one that is long enough holds for writes too");

  const { redis, save, store } = setup({ generationTtlMs: 1_000 });
  await save();
  assert.equal(redis.ttl(redis.generationKey), 3_660_000 + 300_000, "a page outlives a short generationTtlMs");
  await store.beginFetch(URL_A);
  assert.equal(redis.ttl(redis.generationKey), 3_660_000 + 300_000, "and nothing shortens it again");
});

// --- Clients -------------------------------------------------------------------------

describe("clients", () => {
  /** A page stored, read, confirmed, renewed and purged. */
  async function exercise(options) {
    const clock = createClock();
    const store = createRedisCacheStore({ now: clock, ...options });
    const token = await store.beginFetch(URL_A);
    const entry = createEntry(clock, { order: token.order, language: "\u00fcn" });
    assert.equal((await store.put(entry, { token })).stored, true);
    const { variantKey, lineageId, order } = entry;
    const read = await store.getUrl(URL_A, { varyValues: new Map([["accept", "0"], ["accept-language", "1:\u00fcn"]]) });
    assert.deepEqual(bodiesOf(read), ["page"]);
    assert.deepEqual(await store.validate(URL_A, { variantKey, token: read.token, lineageId, order }), { valid: true });
    assert.equal(await store.invalidateUrl(URL_A), 1);
    assert.equal(await store.invalidatePath("/pricing"), null);
    assert.equal(await store.clear(), undefined);
    assert.deepEqual((await store.getUrl(URL_A)).entries, []);
  }

  test("a sendCommand callback, and node-redis clients and pools", async () => {
    await exercise({ sendCommand: createFakeRedis().sendCommand });
    const redis = createFakeRedis();
    const client = { redis, sendCommand(args, options) { assert.equal(options, undefined); return this.redis.sendCommand(args); } };
    await exercise({ client });
  });

  test("a node-redis cluster gets the key first and is never read from a replica", async () => {
    const short = send => (firstKey, isReadonly, args) => send(firstKey, isReadonly, args);
    const full = send => (firstKey, isReadonly, args, options) => send(firstKey, isReadonly, args, options);
    for (const [shape, wrap] of [
      [{ slots: {}, masters: [] }, full], [{}, full], [{}, short], [{ slots: {}, release() {} }, short], [{ getNodeClientForKey() {}, release() {} }, short],
    ]) {
      const redis = createFakeRedis();
      const calls = [];
      const sendCommand = wrap((firstKey, isReadonly, args, options) => {
        assert.equal(options, undefined);
        calls.push({ firstKey, isReadonly, args });
        return redis.sendCommand(args);
      });
      const client = { ...shape, sendCommand };
      await exercise({ client });
      const tags = new Set();
      for (const { firstKey, isReadonly, args } of calls) {
        assert.equal(isReadonly, false);
        const keys = args.slice(3, 3 + Number(args[2]));
        assert.equal(firstKey, keys[0]);
        for (const key of keys) tags.add(/^marque:cache:(\{[^{}]+\}):(?:g|u:[0-9a-f]{32})$/.exec(key)[1]);
      }
      assert.equal(tags.size, 1);
    }
  });

  test("a node-redis sentinel, or a client acquired from one, gets no key, and is never read from a replica", async () => {
    for (const shape of [{ getSentinelNode() {} }, { release() {} }]) {
      const redis = createFakeRedis();
      const client = { ...shape, sendCommand(isReadonly, args, options) { assert.deepEqual([isReadonly, options], [false, undefined]); return redis.sendCommand(args); } };
      await exercise({ client });
    }
  });

  test("ioredis is called by its own method, not by its sendCommand()", async () => {
    const internal = () => assert.fail("takes a Command object");
    const redis = createFakeRedis();
    const call = (command, ...args) => redis.sendCommand([command, ...args]);
    await exercise({ client: { call } });
    await exercise({ client: { call, sendCommand(command, stream) { return internal(command, stream); } } });
    await exercise({ client: { call, slots: [], sendCommand(command, stream, node) { return internal(command, stream, node); } } });
  });

  test("replies as bytes or BigInt are understood", async () => {
    const redis = createFakeRedis();
    const convert = value => {
      if (Array.isArray(value)) return value.map(convert);
      return typeof value === "string" ? new TextEncoder().encode(value) : typeof value === "number" ? BigInt(value) : value;
    };
    await exercise({ sendCommand: async args => convert(await redis.sendCommand(args)) });
  });
});

// --- Conformance -----------------------------------------------------------------------

runCacheStoreConformanceTests({
  name: "Redis (simulated)",
  supportsCoherency: true,
  supportsSyncStats: false,
  supportsExactCounts: false,
  async createHarness() {
    const clock = createClock();
    const redis = createFakeRedis(clock);
    const open = () => createRedisCacheStore({ sendCommand: redis.sendCommand, now: clock, operationTimeoutMs: 10_000 });
    return { store: open(), createSecondStore: open, clock };
  },
});

// --- Keys and scripts ----------------------------------------------------------------

test("all keys of a scope share one hash tag, and no two scopes share one", async () => {
  const { store, redis } = setup({ keyPrefix: "p:1" });
  const long = "n".repeat(64);
  const scopes = [
    { namespace: "a:b", version: "c" }, { namespace: "a", version: "b:c" }, { namespace: "a-b", version: "c" },
    { namespace: long, version: long }, { namespace: long, version: `${long.slice(1)}x` },
  ];
  const generations = new Set();
  for (const scope of scopes) {
    redis.log.length = 0;
    await store.supersede(URL_A, { scope, varySignature: "", variantKey: "\x1f", order: 0 });
    const [, , , generationKey, pageKey] = redis.log[0];
    const [, tag] = /^p:1:\{([A-Za-z0-9._-]{1,64})\}:g$/.exec(generationKey);
    assert.ok(tag.endsWith(`_${sha256(scopeKey(scope)).slice(0, 16)}`));
    assert.equal(pageKey, `p:1:{${tag}}:u:${sha256(URL_A).slice(0, 32)}`);
    assert.equal(slotOf(generationKey), slotOf(pageKey));
    generations.add(generationKey);
  }
  assert.equal(generations.size, scopes.length);
});

test("hashes agree with Node's, whatever the length and characters", async () => {
  const { store, redis } = setup();
  for (const length of [0, 1, 54, 55, 56, 63, 64, 65, 119, 120, 1000]) {
    const variantKey = `\u20ac${"x".repeat(length)}`;
    redis.log.length = 0;
    await store.deleteEntry(URL_A, variantKey);
    assert.equal(redis.log.at(-1)[3 + 2 + 6], sha256(variantKey).slice(0, 16), `${length}`);
  }
  for (const [command, name] of redis.log) if (command === "EVALSHA") assert.ok(redis.scripts.has(name), "SHA-1 as Redis computes it");
});

test("script text is sent only when the server does not know it", async () => {
  const { store, redis } = setup();
  const sent = async () => {
    redis.log.length = 0;
    await store.beginFetch(URL_A);
    return redis.log.map(([command]) => command);
  };
  assert.deepEqual([await sent(), await sent()], [["EVALSHA", "EVAL"], ["EVALSHA"]]);
  redis.scripts.clear(); // a restart or failover
  assert.deepEqual([await sent(), await sent()], [["EVALSHA", "EVAL"], ["EVALSHA"]]);
});

// --- Methods ---------------------------------------------------------------------------

test("getUrl() transfers only the variant asked for, and use protects it from eviction", async () => {
  const { store, save, redis } = setup({ maxVariantsPerUrl: 2 });
  await save({ language: "en", body: "en" });
  await save({ language: "fr", body: "fr" });
  assert.deepEqual(bodiesOf(await store.getUrl(URL_A)), ["en", "fr"]);
  const read = language => store.getUrl(URL_A, { varyValues: new Map([["accept", "0"], ["accept-language", `1:${language}`]]) });
  assert.deepEqual([bodiesOf(await read("en")), bodiesOf(await read("de"))], [["en"], []]);
  assert.equal((await save({ language: "de", body: "de" })).result.evicted, 1);
  assert.deepEqual(bodiesOf(await store.getUrl(URL_A)), ["de", "en"], "fr was used least recently");
  assert.equal([...redis.hash(redis.pageKeys[0]).keys()].filter(field => field.startsWith("b:")).length, 2);
});

test("put() refuses what is invalid, too large, purged, older or outdated, and replaces what is older", async () => {
  const { store, save, clock } = setup({ maxEntryBytes: 1024 });
  const outcome = async (entry, context) => { const { stored, reason } = await store.put(entry, context); return stored ? "stored" : reason; };
  assert.equal(await outcome({ url: URL_A }), "invalid_entry");
  assert.equal(await outcome(createEntry(clock, { body: "x".repeat(1024) })), "too_large");
  assert.equal(await outcome(createEntry(clock), { maxEntryBytes: 128 }), "too_large");
  const tokens = [await store.beginFetch(URL_A), await store.beginFetch(URL_A), await store.beginFetch(URL_A)];
  const entries = tokens.map(({ order }) => createEntry(clock, { order, body: `body ${order}` }));
  assert.equal(await outcome(entries[1], { token: tokens[1] }), "stored");
  assert.equal(await outcome(entries[0], { token: tokens[0] }), "outdated");
  assert.equal(await outcome(entries[2], { token: tokens[2] }), "stored");
  assert.deepEqual(bodiesOf(await store.getUrl(URL_A)), ["body 3"]);
  for (const token of [{}, "token", { ...tokens[2], seed: "0" }, { ...tokens[2], c: 1 }, { ...tokens[2], u: -1 }]) {
    assert.equal(await outcome(entries[2], { token }), "invalidated");
  }
  for (const purge of [() => store.invalidateUrl(URL_A), () => store.invalidatePath("/pricing"), () => store.clear()]) {
    const token = await store.beginFetch(URL_A);
    await purge();
    assert.equal(await outcome(createEntry(clock, { order: token.order }), { token }), "invalidated");
    assert.equal((await save()).result.stored, true);
  }
});

test("a page that expired before it could be stored still outdates the one it replaces", async () => {
  const { store, save, clock, redis } = setup();
  await save();
  const token = await store.beginFetch(URL_A);
  const entry = createEntry(clock, { order: token.order, etag: null, freshMs: 1_000 });
  clock.advance(1_001);
  assert.deepEqual(await store.put(entry, { token }), { stored: false, reason: "expired", evicted: 0, invalidated: 1 });
  assert.deepEqual((await store.getUrl(URL_A)).entries, []);
  assert.ok(![...redis.hash(redis.pageKeys[0]).keys()].some(field => field.startsWith("b:")));
});

test("keys expire with their last page, never later than maxTtlMs, and expired variants are removed", async () => {
  const { store, save, clock, redis } = setup({ maxTtlMs: 100_000 });
  await save({ language: "en", etag: null, freshMs: 40_000 });
  const [key] = redis.pageKeys;
  assert.equal(redis.ttl(key), 40_000);
  await save({ language: "fr", etag: null, freshMs: 90_000.5 });
  assert.equal(redis.ttl(key), 90_001);
  await save({ language: "en", etag: null, freshMs: 10_000 });
  assert.equal(redis.ttl(key), 90_001, "a shorter one does not shorten it");
  clock.advance(10_001);
  const { entries, evicted } = await store.getUrl(URL_A);
  assert.deepEqual([entries.map(({ variant }) => variant), evicted], [["accept-language=1:fr"], 1]);
  clock.advance(80_001);
  assert.deepEqual(redis.pageKeys, []);
  await save({ freshMs: 200_000 });
  assert.equal(redis.ttl(key), 100_000);
});

test("orders keep every digit", async () => {
  const { store, clock } = setup();
  const [older, newer] = [9_007_199_254_740_000, 9_007_199_254_740_001];
  assert.equal((await store.put(createEntry(clock, { order: newer }))).stored, true);
  assert.equal((await store.put(createEntry(clock, { order: older }))).reason, "outdated");
  assert.equal((await store.beginFetch(URL_A)).order, newer + 1, "the counter went along");
  const [{ variantKey, lineageId, order }] = (await store.getUrl(URL_A)).entries;
  assert.equal(order, newer);
  assert.equal(await store.deleteEntry(URL_A, variantKey, { lineageId, order: older }), false);
  assert.equal(await store.deleteEntry(URL_A, variantKey, { lineageId, order }), true);
});

test("renew() replaces only the page a 304 confirmed", async () => {
  const { store, save, clock } = setup();
  const { entry } = await save({ language: "en" });
  await save({ language: "fr" });
  const tokens = [await store.beginFetch(URL_A), await store.beginFetch(URL_A), await store.beginFetch(URL_A)];
  const { lineageId, etag, varySignature, order: baseOrder, variantKey } = entry;
  const renew = (i, more = {}) => store.renew(
    createEntry(clock, { language: "en", lineageId, order: tokens[i].order, compactVary: `User-Agent, x-${i}` }),
    { token: tokens[i], expectedLineageId: lineageId, expectedEtag: etag, expectedVarySignature: varySignature, baseOrder, ...more });

  for (const wrong of [{ expectedLineageId: "other" }, { expectedEtag: '"v2"' }, { expectedVarySignature: "" }]) {
    assert.equal((await renew(1, wrong)).reason, "lineage_mismatch");
  }
  assert.equal((await renew(1, { maxEntryBytes: 128 })).reason, "too_large");
  const renewed = await renew(1);
  assert.deepEqual([renewed.stored, renewed.entry.order], [true, tokens[1].order]);
  const newer = await renew(0);
  assert.deepEqual([newer.stored, newer.reason, newer.entry.compactVary], [false, "newer_same_lineage", "User-Agent, x-1"]);
  const concurrent = await renew(2);
  assert.deepEqual([concurrent.stored, concurrent.reason, concurrent.entry.order], [false, "concurrent_same_lineage", tokens[1].order]);
  assert.equal((await renew(2, { baseOrder: tokens[1].order })).stored, true);
  assert.equal((await store.getUrl(URL_A)).entries.length, 2);

  // An answer with the same etag confirms the page, one with another outdates it.
  const late = [await store.beginFetch(URL_A), await store.beginFetch(URL_A), await store.beginFetch(URL_A), await store.beginFetch(URL_A)];
  tokens.push(...late);
  assert.deepEqual(await store.supersede(URL_A, { varySignature, variantKey, etag, order: late[1].order }), { invalidated: 0 });
  assert.equal((await renew(3, { baseOrder: tokens[2].order })).stored, true);
  assert.deepEqual(await store.supersede(URL_A, { varySignature, variantKey, etag: '"v2"', order: late[2].order }), { invalidated: 1 });
  assert.equal((await renew(6)).reason, "lineage_mismatch");
  await store.invalidateUrl(URL_A);
  assert.equal((await renew(6)).reason, "invalidated");
});

test("renew() neither sends nor replaces the body, whatever its size", async () => {
  for (const body of ["", "a", "ab", "abc", "abcd", `${"\u00fcx".repeat(87_381)}y`]) {
    const { store, save, clock, redis } = setup();
    const { entry } = await save({ body });
    assert.ok(body.length <= 4 || entry.bodyBytes.byteLength === 262_144);
    const field = `b:${sha256(entry.variantKey).slice(0, 16)}`;
    const held = () => redis.hash(redis.pageKeys[0]);
    const storedBody = held().get(field);
    const tokens = [];
    for (let i = 0; i < 4; i++) tokens.push(await store.beginFetch(URL_A));
    const { lineageId, etag, varySignature } = entry;
    const renew = (i, { baseOrder = entry.order, expectedLineageId = lineageId, ...fields } = {}) => store.renew(createEntry(clock, { body, lineageId, order: tokens[i].order, ...fields }), {
      token: tokens[i], expectedLineageId, expectedEtag: etag, expectedVarySignature: varySignature, baseOrder,
    });
    const isBody = ({ bodyBytes }) => Buffer.from(bodyBytes).equals(Buffer.from(body));

    assert.equal((await renew(0, { expectedLineageId: "other" })).reason, "lineage_mismatch"); // the server knows the script now
    redis.log.length = 0;
    assert.equal((await renew(1)).stored, true);
    assert.equal(redis.log.length, 1);
    assert.ok(Buffer.byteLength(redis.log[0].join("")) < 4096, "independent of the page's size");
    assert.equal(held().get(field), storedBody);
    const { entries: [read] } = await store.getUrl(URL_A);
    assert.ok(isBody(read) && read.order === tokens[1].order);

    for (const [i, reason] of [[0, "newer_same_lineage"], [2, "concurrent_same_lineage"]]) {
      const refused = await renew(i);
      assert.deepEqual([refused.stored, refused.reason, refused.entry.order], [false, reason, tokens[1].order]);
      assert.ok(isBody(refused.entry), reason);
    }

    // Another body than the stored one, of the same encoded length or not.
    const baseOrder = tokens[1].order;
    assert.equal((await renew(2, { baseOrder, body: `${body}longer` })).reason, "lineage_mismatch");
    if (body !== "") await renew(2, { baseOrder, body: "z".repeat(entry.bodyBytes.byteLength) });
    assert.equal(held().get(field), storedBody);

    held().set(field, `${storedBody}AAAA`);
    assert.equal((await renew(3, { baseOrder: tokens[2].order })).reason, "lineage_mismatch");
    held().delete(field);
    assert.equal((await renew(3, { baseOrder: tokens[2].order })).reason, "lineage_mismatch");
    assert.equal(held().has(field), false);
  }
});

test("validate() without a usable time confirms nothing, and asks nothing", async () => {
  const { save, redis, clock } = setup();
  const { entry: { variantKey, lineageId, order }, result: { token } } = await save();
  let now = clock;
  const store = createRedisCacheStore({ sendCommand: redis.sendCommand, now: () => now() });
  const validate = more => store.validate(URL_A, { variantKey, token, lineageId, order, ...more });
  assert.deepEqual(await validate(), { valid: true });
  const command = redis.log.at(-1);
  redis.log.length = 0;
  for (const nowMs of [NaN, Infinity, -Infinity, null, "1"]) assert.deepEqual(await validate({ nowMs }), { valid: false }, `${nowMs}`);
  for (const broken of [() => { throw new Error("no clock"); }, () => NaN, () => undefined]) {
    now = broken;
    assert.deepEqual(await validate(), { valid: false });
    assert.deepEqual(await validate({ nowMs: clock() }), { valid: true }, "the caller's time is enough");
    assert.equal(redis.log.length, 1);
    redis.log.length = 0;
  }
  // The script does not rely on that.
  assert.equal(await redis.sendCommand(command), 1);
  for (const time of ["", "nan", "x"]) assert.equal(await redis.sendCommand([...command.slice(0, -1), time]), 0);
});

test("validate() is true only for exactly what is stored now", async () => {
  const { store, save, clock, redis } = setup();
  const { entry: { variantKey, lineageId, order }, result: { token } } = await save();
  const answers = async more => (await store.validate(URL_A, { variantKey, token, lineageId, order, nowMs: clock(), ...more })).valid;
  assert.equal(await answers(), true);
  for (const wrong of [
    { variantKey: "x" }, { lineageId: "x" }, { order: order + 1 }, { nowMs: clock() + 3_660_001 }, { scope: { version: "2" } },
    { token: { ...token, seed: "x" } }, { token: { ...token, c: 1 } }, { token: { ...token, p: 1 } }, { token: { ...token, u: 1 } },
  ]) assert.equal(await answers(wrong), false, JSON.stringify(wrong));
  redis.log.length = 0;
  for (const none of [undefined, null, {}, { seed: 1 }]) assert.equal(await answers({ token: none }), false);
  assert.equal(redis.log.length, 0, "without a token there is nothing to ask");
  await store.invalidatePath("/pricing");
  assert.equal(await answers(), false);
});

test("an answer that is not stored outdates its own variant only, also when nothing is stored", async () => {
  const { store, clock, redis } = setup();
  const tokens = [await store.beginFetch(URL_A), await store.beginFetch(URL_A), await store.beginFetch(URL_A)];
  const [en, fr] = ["en", "fr"].map((language, i) => createEntry(clock, { language, body: language, order: tokens[i].order }));
  assert.deepEqual(await store.supersede(URL_A, supersedeWith(en, { order: tokens[2].order })), { invalidated: 0 });
  assert.equal((await store.put(en, { token: tokens[0] })).reason, "superseded");
  assert.equal((await store.put(fr, { token: tokens[1] })).stored, true);
  const [key] = redis.pageKeys;
  assert.ok(redis.ttl(key) > 0 && redis.ttl(key) <= 3_900_000);
  assert.equal(await store.deleteEntry(URL_A, fr.variantKey), true);
  assert.deepEqual(redis.pageKeys, [], "the key goes with the last page");
  for (const [entry, token] of [[en, tokens[0]], [fr, tokens[1]]]) assert.equal((await store.put(entry, { token })).reason, "outdated");
});

test("another Vary outdates every older page, and older ones under it stay out", async () => {
  const { store, clock } = setup();
  const tokens = [];
  for (let i = 0; i < 6; i++) tokens.push(await store.beginFetch(URL_A));
  const put = (i, fields) => store.put(createEntry(clock, { order: tokens[i].order, ...fields }), { token: tokens[i] });
  assert.equal((await put(1, { language: "en" })).stored, true);
  assert.deepEqual([(await put(0, { language: "fr" })).stored, (await put(0)).reason], [true, "outdated"], "each under its own Vary");
  const changed = await put(3);
  assert.deepEqual([changed.stored, changed.invalidated], [true, 2]);
  assert.equal((await put(2, { language: "en" })).reason, "outdated");
  assert.equal((await put(5, { language: "en" })).stored, true);
  assert.equal((await put(2, { language: "fr" })).reason, "outdated", "from before the page varied by nothing");
  assert.equal((await put(4, { language: "fr" })).stored, true);
});

test("a late answer under another Vary keeps out what is older still, and leaves the newer page", async () => {
  const { store, save, clock } = setup();
  const [oldest, older] = [await store.beginFetch(URL_A), await store.beginFetch(URL_A)];
  await save({ language: "en" });
  assert.deepEqual(await store.supersede(URL_A, supersedeWith(createEntry(clock), { order: older.order })), { invalidated: 0 });
  assert.equal((await store.put(createEntry(clock, { language: "fr", order: oldest.order }), { token: oldest })).reason, "superseded");
  assert.equal((await store.getUrl(URL_A)).entries.length, 1);
});

test("an order from an evicted generation does not keep out the pages of its successor", async () => {
  const { store, save, clock, redis } = setup();
  let late;
  for (let i = 0; i < 100; i++) late = await store.beginFetch(URL_A);
  redis.del(redis.generationKey);
  const current = await store.beginFetch(URL_A);
  assert.deepEqual([late.order, current.order], [100, 1]);
  const entry = createEntry(clock, { order: current.order });
  await store.supersede(URL_A, supersedeWith(entry, { order: late.order }));
  assert.equal((await store.put(entry, { token: current })).reason, "superseded", "which of the two is newer is unknown");
  assert.equal((await save()).result.stored, true, "but the next one is");
});

/** Everything a server holds, to show that nothing was written. */
const dump = redis => redis.keys().sort().map(key => [key, [...redis.hash(key)]]);

/** Ways in which the token of a fetch under way stops being current. */
const RESETS = {
  "the generation was evicted": ({ redis }) => redis.del(redis.generationKey),
  "the page was purged": ({ store }) => store.invalidateUrl(URL_A),
  "its path was purged": ({ store }) => store.invalidatePath("/pricing"),
  "the scope was cleared": ({ store }) => store.clear(),
};

test("what an answer from before a purge has shown changes nothing after it", async () => {
  for (const [label, reset] of Object.entries(RESETS)) {
    for (const isStoredAnew of [false, true]) {
      const context = setup();
      const { store, save, clock, redis } = context;
      for (let i = 0; i < 20; i++) await store.beginFetch(URL_A);
      const late = await store.beginFetch(URL_A);
      const expired = createEntry(clock, { order: late.order, etag: null, freshMs: 1_000 });
      await reset(context);
      clock.advance(1_001);
      if (isStoredAnew) await save({ body: "new" });
      const flight = await store.beginFetch(URL_A);
      const before = dump(redis);

      const { varySignature, variantKey } = expired;
      for (const token of [late, {}, "token", { ...late, u: -1 }]) {
        for (const etag of [null, '"v2"']) {
          for (const vary of [{ varySignature, variantKey }, { varySignature: "accept", variantKey: "accept\x1f" }]) {
            assert.deepEqual(await store.supersede(URL_A, { ...vary, etag, token, order: late.order }), { invalidated: 0 });
          }
        }
        assert.deepEqual(await store.put(expired, { token }), { stored: false, reason: "invalidated", evicted: 0, invalidated: 0 });
        assert.equal(await store.invalidateUrl(URL_A, { token }), 0);
      }
      assert.deepEqual(dump(redis), before, label);
      assert.equal(redis.pageKeys.length, isStoredAnew ? 1 : 0, "no page key without a page");
      assert.deepEqual(bodiesOf(await store.getUrl(URL_A)), isStoredAnew ? ["new"] : []);
      assert.equal((await store.put(createEntry(clock, { order: flight.order }), { token: flight })).stored, true, "a fetch from after it is not held up");
    }
  }
});

test("with a current token, an answer outdates what it did without one", async () => {
  const { store, save, clock, redis } = setup();
  const { entry } = await save();
  const [older, token] = [await store.beginFetch(URL_A), await store.beginFetch(URL_A)];
  assert.deepEqual(await store.supersede(URL_A, supersedeWith(entry, { token, order: token.order })), { invalidated: 1 });
  assert.equal((await store.put(createEntry(clock, { order: older.order }), { token: older })).reason, "superseded");
  const { token: later } = await save();
  assert.equal(await store.invalidateUrl(URL_A, { token: later }), 1);
  assert.deepEqual(redis.pageKeys, []);
  assert.equal((await store.put(createEntry(clock, { order: later.order }), { token: later })).reason, "invalidated");
  await save();
  assert.equal(await store.invalidateUrl(URL_A, { token: null }), 1, "a purge that was asked for needs none");
});

test("a page key that holds another page is not used", async () => {
  const { store, save, redis } = setup();
  const { entry: { variantKey, lineageId, order }, token } = await save();
  const [key] = redis.pageKeys;
  redis.hash(key).set("_url", "https://example.com/other");
  assert.deepEqual(await store.validate(URL_A, { variantKey, token, lineageId, order }), { valid: false });
  assert.deepEqual((await store.getUrl(URL_A)).entries, []);
  assert.deepEqual(redis.pageKeys, []);
});

test("floors of single variants are bounded", async () => {
  const { store, clock, redis } = setup();
  const old = await store.beginFetch(URL_A);
  const entries = Array.from({ length: 100 }, (_, i) => createEntry(clock, { language: `l${i}`, order: old.order }));
  for (const entry of entries) {
    const { order } = await store.beginFetch(URL_A);
    await store.supersede(URL_A, supersedeWith(entry, { order }));
  }
  const fields = [...redis.hash(redis.pageKeys[0]).keys()];
  assert.equal(fields.filter(field => field.startsWith("fo:")).length, 32);
  assert.ok(fields.length <= 13 + 64, `${fields.length} fields`);
  for (const entry of [entries[0], entries[50], entries[99]]) assert.equal((await store.put(entry, { token: old })).reason, "superseded");
});

test("deleteEntry() deletes the exact entry, and the key with the last one", async () => {
  const { store, save, redis } = setup();
  const [en, fr] = [(await save({ language: "en" })).entry, (await save({ language: "fr" })).entry];
  assert.equal(await store.deleteEntry(URL_A, en.variantKey, { lineageId: "other", order: en.order }), false);
  assert.equal(await store.deleteEntry(URL_A, en.variantKey, { lineageId: en.lineageId, order: en.order }), true);
  assert.equal(await store.deleteEntry(URL_A, en.variantKey), false);
  assert.equal((await store.getUrl(URL_A)).entries.length, 1);
  assert.equal(await store.deleteEntry(URL_A, fr.variantKey), true);
  assert.deepEqual(redis.pageKeys, []);
});

test("random operations have the outcome they have in a memory store, or a stricter one", async () => {
  let state = 1;
  const random = n => { state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; return (state >>> 8) % n; };
  let compared = 0;
  let stricter = 0;
  for (let round = 0; round < 60; round++) {
    const { store, clock } = setup({ maxVariantsPerUrl: 32 });
    const memory = createMemoryCacheStore({ now: clock, maxVariantsPerUrl: 32 });
    const both = async run => Promise.all([run(store, 0), run(memory, 1)]);
    const fetches = [];
    for (let step = 0; step < 40; step++) {
      const shape = { language: [null, "en", "fr"][random(3)], etag: ['"a"', '"b"', null][random(3)] };
      const fetch = fetches[random(fetches.length || 1)];
      const kind = random(12);
      let outcomes = null;
      if (kind < 4 || !fetch) {
        fetches.push(await both(s => s.beginFetch(URL_A)));
      } else if (kind < 8) {
        const entry = createEntry(clock, { ...shape, order: fetch[0].order, lineageId: `l${step}` });
        outcomes = (await both((s, i) => s.put(entry, { token: fetch[i] }))).map(({ stored }) => stored);
      } else if (kind < 11) {
        const answer = createEntry(clock, { ...shape, order: fetch[0].order });
        await both(s => s.supersede(URL_A, supersedeWith(answer, { etag: shape.etag, order: answer.order })));
      } else if (random(4) === 0) await both(s => s.invalidateUrl(URL_A));
      if (outcomes && outcomes[0] !== outcomes[1]) {
        assert.deepEqual(outcomes, [false, true], "only ever stricter");
        stricter++;
        break;
      }
      const held = await both(async s => (await s.getUrl(URL_A)).entries.map(({ lineageId }) => lineageId).sort());
      assert.deepEqual(held[0], held[1], `round ${round}, step ${step}`);
      compared++;
    }
  }
  assert.ok(compared > 1_200 && stricter < 16, `${compared} equal, ${stricter} stricter`);
});

// --- Invariants --------------------------------------------------------------------------

test("metadata stays bounded and everything expires, however many pages are purged", async t => {
  // The fake server replies immediately. Drive its TTLs with clock.advance
  // without spending the store's latency budget on host scheduling pauses.
  t.mock.method(globalThis.performance, "now", () => 0);
  const { store, clock, redis } = setup();
  const instance = createInstance(store, clock, createOrigin());
  const urls = Array.from({ length: 500 }, (_, i) => `https://example.com/page-${i}`);
  const assertBounded = () => {
    for (const key of redis.keys()) {
      const limitMs = key.endsWith("}:g") ? DEFAULT_REDIS_STORE_OPTIONS.generationTtlMs : DEFAULT_REDIS_STORE_OPTIONS.maxTtlMs;
      assert.ok(redis.ttl(key) > 0 && redis.ttl(key) <= limitMs, `${key} expires in ${redis.ttl(key)} ms`);
    }
    assert.ok(redis.hash(redis.generationKey).size <= 3 + 3 * 256, `${redis.hash(redis.generationKey).size} fields`);
  };
  for (const url of urls) await instance.get({}, url);
  assert.equal(redis.pageKeys.length, 500);
  assertBounded();
  for (const url of urls) await instance.cache.invalidate(url);
  assert.deepEqual(redis.pageKeys, []);
  for (let i = 0; i < 1_500; i++) await instance.cache.invalidatePath(`/path-${i}`);
  await instance.cache.clear();
  for (const url of urls) await instance.get({ "cache-control": "no-store" }, url);
  assertBounded();
  assert.ok(redis.hash(redis.generationKey).size > 600, "the counters were in use");
  assert.deepEqual(instance.failures, []);
  clock.advance(4_200_001);
  assert.deepEqual(redis.keys(), []);
});

for (const frontCache of [false, true]) {
  const where = frontCache ? ", with a front cache" : "";

  test(`a slow page is not stored after the newer one was evicted${where}`, async () => {
    for (const [action, act] of Object.entries(NEWER)) {
      const { store, clock, redis } = setup();
      const origin = createOrigin();
      const open = async () => createInstance(store, clock, origin, { frontCache });
      const [one, two, three] = [await open(), await open(), await open()];
      const finish = await startSlow(one, origin, page("old"));
      origin.answer = () => page("new");
      await act(two, origin);
      for (const key of redis.pageKeys) redis.del(key);
      assert.equal(await finish(), "miss old", action);
      origin.answer = () => page("current");
      assert.deepEqual([await three.get(), await two.get(), await one.get()], ["miss current", "hit current", "hit current"], action);
      assert.deepEqual([one.failures, two.failures, three.failures], [[], [], []]);
    }
  });

  test(`nor after another variant has brought its key back${where}`, async () => {
    const { store, clock, redis } = setup();
    const origin = createOrigin();
    const open = async () => createInstance(store, clock, origin, { frontCache });
    const [one, two, three, four] = [await open(), await open(), await open(), await open()];
    const finish = await startSlow(one, origin, page("en-old", LANGUAGE), EN);
    origin.answer = () => page("en-new", LANGUAGE);
    assert.equal(await two.get(EN), "miss en-new");
    for (const key of redis.pageKeys) redis.del(key);
    origin.answer = () => page("fr-new", LANGUAGE);
    assert.equal(await four.get(FR), "miss fr-new");
    assert.equal(await finish(), "miss en-old");
    assert.equal(await three.get(FR), "hit fr-new");
    origin.answer = () => page("en-current", LANGUAGE);
    assert.deepEqual([await three.get(EN), await one.get(EN), await one.get(FR)], ["miss en-current", "hit en-current", "hit fr-new"]);
  });

  test(`nor after the newer one expired while another variant stayed${where}`, async () => {
    const { store, clock, redis } = setup();
    const origin = createOrigin();
    const open = async () => createInstance(store, clock, origin, { frontCache });
    const [one, two, three, four] = [await open(), await open(), await open(), await open()];
    const finish = await startSlow(one, origin, page("en-old", LANGUAGE), EN);
    origin.answer = () => page("en-new", { ...LANGUAGE, etag: null, "cache-control": "public, max-age=1" });
    assert.equal(await two.get(EN), "miss en-new");
    origin.answer = () => page("fr-v1", LANGUAGE);
    assert.equal(await two.get(FR), "miss fr-v1");
    clock.advance(1_001);
    assert.equal(await four.get(FR), "hit fr-v1", "this read removes the expired one");
    assert.equal(four.cache.stats().evicted, 1);
    assert.equal(await finish(), "miss en-old");
    assert.equal(await three.get(FR), "hit fr-v1");
    origin.answer = () => page("en-current", LANGUAGE);
    assert.deepEqual([await three.get(EN), await one.get(EN), await one.get(FR)], ["miss en-current", "hit en-current", "hit fr-v1"]);
  });

  test(`variants fetched side by side are both stored, whichever comes first${where}`, async () => {
    const { store, clock, redis } = setup();
    const origin = createOrigin();
    const open = async () => createInstance(store, clock, origin, { frontCache });
    const [one, two, three] = [await open(), await open(), await open()];
    const finish = await startSlow(one, origin, page("en", LANGUAGE), EN);
    origin.answer = () => page("fr", LANGUAGE);
    assert.equal(await two.get(FR), "miss fr");
    assert.equal(await finish(), "miss en");
    for (const instance of [three, two, one]) assert.deepEqual([await instance.get(EN), await instance.get(FR)], ["hit en", "hit fr"]);
    assert.equal(origin.fetches, 2);
  });

  test(`when the generation key is evicted, everything from before is refused, and caching goes on${where}`, async () => {
    const { store, clock, redis } = setup();
    const origin = createOrigin();
    const one = createInstance(store, clock, origin, { frontCache });
    assert.deepEqual([await one.get(), await one.get()], ["miss v1", "hit v1"]);
    // Many fetches, so that the order of the slow one is far above any that its successor gives out.
    for (let i = 0; i < 50; i++) await store.beginFetch(URL_A);
    const oldSeed = redis.hash(redis.generationKey).get("seed");
    const finish = await startSlow(one, origin, page("slow"), NO_CACHE);

    redis.del(redis.generationKey);
    assert.equal(redis.pageKeys.length, 1);
    assert.deepEqual(await store.getUrl(URL_A), { entries: [], token: null, evicted: 0 });
    assert.deepEqual(redis.keys(), [], "the orphaned page was deleted");
    assert.equal(await finish(), "miss slow", "it still answers its own reader");
    assert.deepEqual((await store.getUrl(URL_A)).entries, [], "but was not stored");

    origin.answer = () => page("v2");
    assert.deepEqual([await one.get(), await one.get(), await one.get()], ["miss v2", "hit v2", "hit v2"]);
    const newSeed = redis.hash(redis.generationKey).get("seed");
    assert.match(newSeed, /^[0-9a-f]{16}$/);
    assert.notEqual(newSeed, oldSeed);
    assert.deepEqual(one.failures, []);
  });

  test(`an answer from before the generation was evicted does not remove what is stored since${where}`, async () => {
    const answers = {
      page: () => page("slow"),
      "too large": () => page("x".repeat(600_000)),
      "not fresh": () => page("slow", { "cache-control": "public, max-age=0", etag: null }),
      private: () => page("slow", { "cache-control": "private" }),
      gone: () => new Response("gone", { status: 404 }),
    };
    for (const [label, answer] of Object.entries(answers)) {
      const { store, clock, redis } = setup();
      const origin = createOrigin();
      const open = () => createInstance(store, clock, origin, { frontCache, coalesce: false });
      const [one, two, three] = [open(), open(), open()];
      for (let i = 0; i < 20; i++) await store.beginFetch(URL_A);
      const finishOld = await startSlow(one, origin, answer());
      redis.del(redis.generationKey);
      const finishNew = await startSlow(two, origin, page("v2-again"));
      origin.answer = () => page("v2");
      assert.equal(await three.get(), "miss v2");
      const before = dump(redis);
      await finishOld();
      assert.deepEqual(dump(redis), before, label);
      assert.equal(await three.get(), "hit v2", label);
      assert.equal(await finishNew(), "miss v2-again");
      assert.match(await three.get(), /^hit v2/, label);
      assert.deepEqual([one.failures, two.failures, three.failures], [[], [], []]);
    }
  });

  test(`a fetch that ends after its page was purged leaves no key${where}`, async () => {
    for (const headers of [{}, { "cache-control": "private" }]) {
      for (const isLocal of [true, false]) {
        const { store, clock, redis } = setup();
        const origin = createOrigin();
        const [one, two] = [createInstance(store, clock, origin, { frontCache }), createInstance(store, clock, origin, { frontCache })];
        const finish = await startSlow(one, origin, page("old", headers));
        await (isLocal ? one : two).cache.invalidate(URL_A);
        assert.equal(await finish(), "miss old");
        assert.deepEqual(redis.pageKeys, [], `local: ${isLocal}`);
        assert.deepEqual(one.failures, []);
      }
    }
  });

  test(`no outdated page after an outage in which it was withdrawn${where}`, async t => {
    stayAlive(t);
    for (const outage of ["error", "hang", "garbage"]) {
      const clock = createClock();
      const redis = createFakeRedis(clock);
      let isDown = false;
      const sendCommand = args => {
        if (!isDown) return redis.sendCommand(args);
        if (outage === "error") throw new Error(`connect ECONNREFUSED redis://user:secret@10.0.0.1 ${args.join(" ")}`);
        return outage === "hang" ? new Promise(() => {}) : Promise.resolve({ surprise: args });
      };
      const store = createRedisCacheStore({ sendCommand, now: clock, operationTimeoutMs: 20 });
      const origin = createOrigin();
      const one = createInstance(store, clock, origin, { frontCache });
      assert.deepEqual([await one.get(), await one.get()], ["miss v1", "hit v1"]);

      isDown = true;
      origin.answer = () => page("v2", { "cache-control": "private, no-store" });
      assert.equal(await one.get(NO_CACHE), "miss v2", outage);
      assert.equal(await one.get(), "miss v2", outage);
      assert.ok(one.failures.length > 0);
      await assert.rejects(one.cache.invalidate(URL_A), error => {
        assert.equal(error.name, "RedisCacheStoreError");
        assert.equal(error.code, { error: "unavailable", hang: "timeout", garbage: "invalid_reply" }[outage]);
        assert.equal(error.message, `marque: redis store invalidateUrl failed (${error.code})`);
        assert.equal(error.cause, undefined);
        return true;
      });

      isDown = false;
      assert.equal(redis.pageKeys.length, 1, "the server still holds v1");
      origin.answer = () => page("v3");
      assert.deepEqual([await one.get(), await one.get()], ["miss v3", "hit v3"], outage);
    }
  });
}

test("a removed variant is not brought back by an older fetch while another stays", async () => {
  const remove = {
    deleted: ({ store }, { variantKey }) => store.deleteEntry(URL_A, variantKey),
    evicted: async ({ save }) => { assert.equal((await save({ language: "de" })).result.evicted, 1); },
    expired: ({ store, clock }) => { clock.advance(10_001); return store.getUrl(URL_A); },
  };
  for (const [label, run] of Object.entries(remove)) {
    const context = setup({ maxVariantsPerUrl: 2 });
    const { store, save, clock, redis } = context;
    const fields = () => [...redis.hash(redis.pageKeys[0]).keys()];
    const old = await store.beginFetch(URL_A);
    const { entry } = await save({ language: "en", etag: null, freshMs: 10_000 });
    const id = sha256(entry.variantKey).slice(0, 16);
    await save({ language: "fr" });
    await run(context, entry);
    assert.ok(!fields().includes(`b:${id}`), label);
    assert.equal((await store.put(createEntry(clock, { language: "en", order: old.order }), { token: old })).reason, "superseded", label);
    assert.equal((await save({ language: "en" })).result.stored, true, label);
    assert.ok(!fields().includes(`fo:${id}`), "the newer page needs no floor");
  }
});

test("an answer that confirmed a removed variant still outdates what is older", async () => {
  const { store, save, clock } = setup();
  const { entry } = await save({ language: "en" });
  await save({ language: "fr" });
  const [older, newer] = [await store.beginFetch(URL_A), await store.beginFetch(URL_A)];
  assert.deepEqual(await store.supersede(URL_A, supersedeWith(entry, { etag: entry.etag, order: newer.order })), { invalidated: 0 });
  await store.deleteEntry(URL_A, entry.variantKey);
  assert.equal((await store.put(createEntry(clock, { language: "en", order: older.order }), { token: older })).reason, "superseded");
});

test("a key made anew by an answer that is not stored remembers the last write", async () => {
  const { store, save, clock, redis } = setup();
  const old = await store.beginFetch(URL_A);
  await save({ language: "en" });
  redis.del(redis.pageKeys[0]);
  const { order } = await store.beginFetch(URL_A);
  await store.supersede(URL_A, supersedeWith(createEntry(clock, { language: "fr" }), { order }));
  assert.equal((await store.put(createEntry(clock, { language: "en", order: old.order }), { token: old })).reason, "outdated");
});

test("the last variant to go takes the key along, and older fetches still stay out", async () => {
  const { store, save, clock, redis } = setup();
  const old = await store.beginFetch(URL_A);
  const refusal = async () => (await store.put(createEntry(clock, { order: old.order }), { token: old })).reason;
  await save({ etag: null, freshMs: 10_000 });
  await save({ language: null, etag: null, freshMs: 10_000 });
  redis.expire(redis.pageKeys[0], 60_000); // the server's clock may run behind
  clock.advance(10_001);
  assert.equal((await store.getUrl(URL_A)).evicted, 1);
  assert.deepEqual([redis.pageKeys, await refusal()], [[], "outdated"]);
  const { entry, token } = await save();
  await store.deleteEntry(URL_A, entry.variantKey);
  assert.deepEqual([redis.pageKeys, await refusal()], [[], "outdated"]);
  assert.equal((await store.put(entry, { token })).stored, true, "the last write itself may be repeated");
});

test("a renewal and an answer that is not stored count as writes, also after the page was evicted", async () => {
  const { store, save, clock, redis } = setup();
  const { entry: { lineageId, etag, varySignature, variantKey, order: baseOrder } } = await save();
  for (const write of [
    ({ order }, token) => store.renew(createEntry(clock, { lineageId, order }), {
      token, expectedLineageId: lineageId, expectedEtag: etag, expectedVarySignature: varySignature, baseOrder,
    }),
    ({ order }) => store.supersede(URL_A, { varySignature, variantKey, etag: null, order }),
  ]) {
    const [older, newer] = [await store.beginFetch(URL_A), await store.beginFetch(URL_A)];
    assert.notEqual((await write(newer, newer)).stored, false);
    for (const key of redis.pageKeys) redis.del(key);
    assert.equal((await store.put(createEntry(clock, { order: older.order }), { token: older })).reason, "outdated");
  }
});

test("a hit takes one command and does not look at what was written last", async () => {
  const { store, clock, redis } = setup();
  const origin = createOrigin();
  const [plain, front] = [createInstance(store, clock, origin), createInstance(store, clock, origin, { frontCache: true })];
  assert.deepEqual([await plain.get(), await front.get(), await front.get()], ["miss v1", "hit v1", "hit v1"]); // the server knows both scripts now
  const [, , , , , , pathField, urlField] = redis.log.at(-1);
  assert.ok(redis.hash(redis.generationKey).has(`w:${urlField.slice(2)}`));
  const id = sha256("\x1f").slice(0, 16);
  const isCurrent = [`HMGET g seed c ${pathField} ${urlField}`, "HMGET u _seed _c _p _u _url"];
  for (const [instance, expected] of [
    [plain, [...isCurrent, "HMGET u _vsig _split _vids", `HGET u x:${id}`, `HGET u k:${id}`, `HMGET u m:${id} b:${id}`]],
    [front, [...isCurrent, `HMGET u l:${id} o:${id} x:${id}`]],
  ]) {
    redis.log.length = 0;
    redis.calls.length = 0;
    assert.equal(await instance.get(), "hit v1");
    assert.equal(redis.log.length, 1);
    assert.deepEqual(redis.calls, expected);
  }
});

test("a page that is gone from the store is not served from a front cache, nor put back by it", async () => {
  for (const lose of [redis => redis.del(redis.pageKeys[0]), (redis, clock) => { redis.expire(redis.pageKeys[0], 50); clock.advance(51); }]) {
    const { store, clock, redis } = setup();
    const origin = createOrigin();
    const [one, two] = [createInstance(store, clock, origin, { frontCache: true }), createInstance(store, clock, origin, { frontCache: true })];
    assert.deepEqual([await one.get(), await two.get(), await two.get(), await one.get()], ["miss v1", "hit v1", "hit v1", "hit v1"]);
    assert.deepEqual([one.cache.stats().frontHits, two.cache.stats().frontHits], [1, 1]);
    lose(redis, clock);
    origin.answer = () => page("v2", { "cache-control": "private" });
    for (const instance of [one, two, one]) {
      assert.equal(await instance.get(), "miss v2");
      assert.deepEqual(redis.pageKeys, []);
    }
    assert.deepEqual([one.failures, two.failures], [[], []]);
  }
});

test("a page someone changed in the store is not served", async () => {
  const tamper = {
    "Set-Cookie": meta => { meta.replayHeaders.push(["set-cookie", "a=b"]); },
    "another format": meta => { meta.replayHeaders = [["content-type", "text/markdown; charset=utf-8"]]; },
    "a nonce": meta => { meta.replayHeaders.push(["content-security-policy", "script-src 'nonce-x'"]); },
    "another page": meta => { meta.canonicalUrl = "https://example.com/other"; },
  };
  const { store, clock, redis } = setup();
  const origin = createOrigin();
  const one = createInstance(store, clock, origin);
  const change = (prefix, update) => {
    const hash = redis.hash(redis.pageKeys[0]);
    const field = [...hash.keys()].find(name => name.startsWith(prefix));
    hash.set(field, update(hash.get(field)));
  };
  for (const [label, update] of Object.entries(tamper)) {
    await one.get();
    change("m:", text => { const meta = JSON.parse(text); update(meta); return JSON.stringify(meta); });
    one.failures.length = 0;
    assert.equal(await one.get(), "miss v1", label);
    assert.deepEqual(one.failures, ["getUrl invalid_entry"], label);
    assert.equal(await one.get(), "hit v1", "and was replaced");
  }
  for (const [prefix, value] of [["m:", "{"], ["m:", "[]"], ["b:", "%%%%"], ["b:", "x".repeat(800_000)]]) {
    change(prefix, () => value);
    assert.equal(await one.get(), "miss v1");
    assert.equal(await one.get(), "hit v1");
  }
});

// --- HTML and Markdown ----------------------------------------------------------------------

/** The pages the server holds. An answer that is not stored leaves only its order, which stops older fetches. */
const storedPages = redis => redis.pageKeys.flatMap(key => [...redis.hash(key).keys()].filter(field => /^[mb]:/.test(field)));

test("Markdown never reaches the server, and HTML stored without the option is replayed to vary on Accept", async () => {
  for (const frontCache of [false, true]) {
    const { store, clock, redis } = setup();
    let type = "text/markdown; charset=utf-8";
    const send = (cache, headers = {}) => cache.resolve({
      request: new Request(URL_A, { headers }),
      fetchUpstream: async () => page("v1"),
      transform: async response => ({
        response: new Response(await response.text(), { headers: { "content-type": type, "cache-control": "private, no-store", vary: "User-Agent" } }), rewritten: true,
      }),
    });
    const show = ({ cacheStatus, response }) => [cacheStatus, response.headers.get("content-type"), response.headers.get("vary")];
    const old = createCompactHtmlCache({ store, now: clock, frontCache });
    const current = createCompactHtmlCache({ store, now: clock, frontCache, markdown: true });

    for (const cache of [old, current]) assert.deepEqual(show(await send(cache)), ["miss", type, "User-Agent"]);
    assert.deepEqual(storedPages(redis), []);
    for (const key of redis.pageKeys) assert.doesNotMatch(JSON.stringify([...redis.hash(key)]), /markdown|full/);

    type = "text/html";
    assert.deepEqual([show(await send(old)), show(await send(old))], [["miss", type, "User-Agent"], ["hit", type, "User-Agent"]]);
    assert.equal(redis.pageKeys.length, 1);
    for (const accept of [undefined, "text/html", "text/html, text/markdown;q=0.5", "text/html, text/markdown"]) {
      assert.deepEqual(show(await send(current, accept ? { accept } : {})), ["hit", "text/html", "User-Agent, Accept"], accept);
    }

    type = "text/markdown; charset=utf-8";
    redis.log.length = 0;
    for (const accept of ["text/markdown", "text/markdown;q=1, text/html;q=0.5"]) {
      assert.deepEqual(show(await send(current, { accept })), ["bypass", type, "User-Agent"], accept);
    }
    assert.equal(redis.log.length, 0, "the server is not asked");
    for (const cache of [old, current]) {
      assert.deepEqual(show(await send(cache, NO_CACHE)), ["miss", type, "User-Agent"]);
      assert.equal(show(await send(cache)).slice(0, 2).join(" "), "hit text/html", "the stored page stays");
    }
  }
});

test("every Content-Type core accepts as UTF-8 HTML is stored, shared and replayed, and no other", async () => {
  for (const frontCache of [false, true]) {
    for (const type of ["text/html; charset=utf-8;", "text/html;charset=UTF-8; profile=x", "text/html; charset=unicode-1-1-utf-8"]) {
      const { store, clock, redis } = setup();
      const origin = createOrigin();
      origin.answer = () => page("v1", { "content-type": type });
      const [one, two] = [createInstance(store, clock, origin, { frontCache }), createInstance(store, clock, origin, { frontCache, markdown: true })];
      assert.deepEqual([await one.get(), await one.get(), await two.get(), await two.get()], ["miss v1", "hit v1", "hit v1", "hit v1"], type);
      assert.deepEqual([one.failures, two.failures, one.cache.stats().storeErrors, two.cache.stats().storeErrors], [[], [], 0, 0], type);
      assert.deepEqual([origin.fetches, redis.pageKeys.length], [1, 1], type);
    }
    for (const type of ["text/markdown; charset=utf-8", "text/html; charset=iso-8859-1"]) {
      const { store, clock, redis } = setup();
      const cache = createCompactHtmlCache({ store, now: clock, frontCache });
      for (let i = 0; i < 2; i++) {
        const { cacheStatus } = await cache.resolve({
          request: new Request(URL_A),
          fetchUpstream: async () => page("v1"),
          transform: async () => ({ response: new Response("v1", { headers: { "content-type": type } }), rewritten: true }),
        });
        assert.equal(cacheStatus, "miss", type);
      }
      assert.deepEqual([storedPages(redis), cache.stats().storeErrors], [[], 0], type);
    }
  }
});

test("Markdown of a newer version drops the stored HTML of the older one for every instance", async () => {
  for (const frontCache of [false, true]) {
    const { store, clock } = setup();
    let version = "v1";
    let type = "text/html";
    const make = () => {
      const cache = createCompactHtmlCache({ store, now: clock, frontCache });
      return async (headers = {}) => {
        const { cacheStatus, response } = await cache.resolve({
          request: new Request(URL_A, { headers }),
          fetchUpstream: async () => page(version),
          transform: async response => ({ response: new Response(await response.text(), { headers: { "content-type": type } }), rewritten: true }),
        });
        return `${cacheStatus} ${await response.text()}`;
      };
    };
    const [one, two] = [make(), make()];
    assert.deepEqual([await one(), await two()], ["miss full v1", "hit full v1"]);
    [version, type] = ["v2", "text/markdown; charset=utf-8"];
    assert.equal(await one(NO_CACHE), "miss full v2");
    type = "text/html";
    assert.deepEqual([await two(), await one()], ["miss full v2", "hit full v2"], "never v1 again");
  }
});

/** The fields of the only page on the server whose names begin with this, as text. */
const fieldsOf = (redis, prefix) => [...redis.hash(redis.pageKeys[0])].filter(([name]) => name.startsWith(prefix)).map(([, value]) => value);

test("a cache of Markdown shares its pages with type and actions, and a 304 never sends the body again", async () => {
  for (const frontCache of [false, true]) {
    const { store, clock, redis } = setup();
    const origin = createOrigin();
    const options = { frontCache, representation: "markdown", namespace: "markdown", transform: toMarkdown };
    const [one, two] = [createInstance(store, clock, origin, options), createInstance(store, clock, origin, options)];
    assert.deepEqual([await one.get(), await two.get({ accept: "text/markdown" })], ["miss v1", "hit v1"]);
    const expectPage = ({ last }) => {
      assert.deepEqual([last.deliveredActions, last.preloaded, last.coalesced], [[CHECK], false, false]);
      assert.deepEqual(["content-type", "x-content-type-options", "link"].map(name => last.response.headers.get(name)), [MARKDOWN_TYPE, "nosniff", `<${URL_A}>; rel="canonical"`]);
    };
    expectPage(one);
    expectPage(two);
    const [meta] = fieldsOf(redis, "m:").map(text => JSON.parse(text));
    assert.deepEqual([meta.formatVersion, meta.representation, meta.deliveredActions], [2, "markdown", [CHECK]]);

    const [body] = fieldsOf(redis, "b:");
    clock.advance(300_000); // the default maxTtlMs
    origin.answer = () => new Response(null, { status: 304, headers: { "cache-control": "public, max-age=600", etag: '"v1"', "x-frame-options": "DENY" } });
    redis.log.length = 0;
    assert.equal(await two.get(), "revalidated v1");
    expectPage(two);
    assert.ok(!JSON.stringify(redis.log).includes(body), "the body stays where it is");
    assert.deepEqual([await one.get(), one.last.response.headers.get("x-frame-options")], ["hit v1", "DENY"]);
    expectPage(one);
    assert.deepEqual([one.failures, two.failures, origin.fetches], [[], [], 2]);
  }
});

/** What an entry of version 1 consists of, in the order it is written. */
const V1_FIELDS = [
  "formatVersion", "key", "canonicalUrl", "pathname", "varySignature", "variantKey", "splitting", "absent", "variant", "etag", "initialAgeMs", "responseTimeMs",
  "freshUntilMs", "staleUntilMs", "requiresRevalidation", "cdnHeaders", "replayHeaders", "compactVary", "order", "lineageId", "htmlBytesBefore", "htmlBytesAfter", "sizeBytes",
];
/** The store as a release that knows version 1 alone sees it: any other entry is invalid to it. */
const asOlderRelease = store => ({
  ...store,
  getUrl: async (...args) => {
    const found = await store.getUrl(...args);
    return { ...found, entries: found.entries.map(entry => (entry.formatVersion === 1 ? entry : null)) };
  },
});

test("while a deploy is under way, older and newer instances use each other's plain pages, and never misread any other", async () => {
  for (const frontCache of [false, true]) {
    const { store, clock, redis } = setup();
    const origin = createOrigin();
    const actions = [{ endpoint: "/quote", format: "html" }];
    const withActions = async upstream => ({ ...await transform(upstream), deliveredActions: actions });
    const older = createInstance(asOlderRelease(store), clock, origin);
    const plain = createInstance(store, clock, origin, { frontCache });
    const newer = createInstance(store, clock, origin, { frontCache, transform: withActions });
    const named = createInstance(store, clock, origin, { frontCache, representation: "html", transform: withActions });
    const versionOf = () => JSON.parse(fieldsOf(redis, "m:")[0]).formatVersion;

    assert.deepEqual([await plain.get(), await older.get(), versionOf()], ["miss v1", "hit v1", 1]);
    assert.deepEqual(Object.keys(JSON.parse(fieldsOf(redis, "m:")[0])), V1_FIELDS);
    clock.advance(300_000);
    origin.answer = () => new Response(null, { status: 304, headers: { "cache-control": "public, max-age=600", etag: '"v1"' } });
    assert.deepEqual([await newer.get(), versionOf(), await older.get()], ["revalidated v1", 1, "hit v1"], "a renewal keeps the version");
    assert.deepEqual(newer.last.deliveredActions, [], "what an older page delivers, nobody has recorded");
    assert.deepEqual([older.failures, plain.failures, newer.failures], [[], [], []]);

    origin.answer = () => page("v2");
    assert.deepEqual([await newer.get(NO_CACHE), versionOf(), await plain.get(), await named.get()], ["miss v2", 2, "hit v2", "hit v2"]);
    for (const { last } of [plain, named]) assert.deepEqual(last.deliveredActions, actions);
    origin.answer = () => page("v3");
    assert.deepEqual([await older.get(), older.failures, versionOf()], ["miss v3", ["getUrl invalid_entry"], 1], "it cannot read that one, and replaces it");
    assert.deepEqual([await newer.get(), await plain.get()], ["hit v3", "hit v3"]);
    origin.answer = () => page("v4");
    assert.deepEqual([await named.get(), named.failures, versionOf()], ["miss v4", ["getUrl invalid_entry"], 2], "this one needs pages that name their format");
    assert.deepEqual([await newer.get(), await plain.get()], ["hit v4", "hit v4"]);
  }
});

test("a page of HTML is written as before unless the cache names its format or the page has actions", async () => {
  for (const [options, version] of [
    [{}, 1], [{ representation: "html" }, 2],
    [{ transform: async upstream => ({ ...await transform(upstream), deliveredActions: [{ endpoint: "/quote", format: "html" }] }) }, 2],
  ]) {
    const { store, clock, redis } = setup();
    const instance = createInstance(store, clock, createOrigin(), options);
    assert.deepEqual([await instance.get(), await instance.get()], ["miss v1", "hit v1"]);
    const [text] = fieldsOf(redis, "m:");
    assert.equal(JSON.parse(text).formatVersion, version);
    assert.equal(/representation|deliveredActions/.test(text), version === 2);
  }
});

test("a page whose format or actions someone changed in the store is not served", async () => {
  const { store, clock, redis } = setup();
  const one = createInstance(store, clock, createOrigin(), { representation: "markdown", transform: toMarkdown });
  for (const [label, update] of Object.entries({
    "the other format": meta => { meta.representation = "html"; },
    "the other type": meta => { meta.replayHeaders[0][1] = "text/html"; },
    "no format": meta => { delete meta.representation; },
    "no actions": meta => { delete meta.deliveredActions; },
    "actions that are null": meta => { meta.deliveredActions = null; },
    "actions in the other format": meta => { meta.deliveredActions[0].format = "html"; },
    "another site": meta => { meta.deliveredActions[0].endpoint = "//b.example/api"; },
    "something about the reader": meta => { meta.deliveredActions[0].email = "a@b.example"; },
    "nine actions": meta => { meta.deliveredActions = Array.from({ length: 9 }, (_, i) => ({ ...CHECK, endpoint: `/${i}` })); },
    "version 1": meta => { meta.formatVersion = 1; },
  })) {
    await one.get();
    const hash = redis.hash(redis.pageKeys[0]);
    const field = [...hash.keys()].find(name => name.startsWith("m:"));
    const meta = JSON.parse(hash.get(field));
    update(meta);
    hash.set(field, JSON.stringify(meta));
    one.failures.length = 0;
    assert.equal(await one.get(), "miss v1", label);
    assert.deepEqual([one.failures, one.last.deliveredActions], [["getUrl invalid_entry"], [CHECK]], label);
    assert.equal(await one.get(), "hit v1", "and was replaced");
  }
});

test("pages cannot be exported from, or imported into, a shared store", async () => {
  const { store, clock, redis } = setup();
  for (const options of [{}, { frontCache: true }, { representation: "markdown" }]) {
    const { cache } = createInstance(store, clock, createOrigin(), options);
    for (const ask of [() => cache.exportPreload(URL_A), () => cache.importPreload({})]) {
      await assert.rejects(ask, { name: "TypeError", message: "marque: cache preload is only supported on in-memory caches" });
    }
  }
  assert.equal(redis.log.length, 0, "the server is not asked");
});

// --- Failures ------------------------------------------------------------------------------

test("replies that make no sense are errors, not misses or confirmations", async () => {
  const clock = createClock();
  const token = { seed: "a", c: 0, p: 0, u: 0 };
  for (const reply of [null, "OK", {}, [], [1], ["a", "0"], ["a", "x", "0", "0", "0"], ["a", "0", "0", "0", "-1"], ["", "0", "0", "0", "0", "{}", ""], [2, "ok"], [1, "ok"], 2]) {
    const store = createRedisCacheStore({ sendCommand: async () => reply, now: clock });
    const invalid = { name: "RedisCacheStoreError", code: "invalid_reply" };
    await assert.rejects(store.getUrl(URL_A), invalid);
    await assert.rejects(store.beginFetch(URL_A), invalid);
    await assert.rejects(store.put(createEntry(clock)), invalid);
    await assert.rejects(store.renew(createEntry(clock), {}), invalid);
    await assert.rejects(store.validate(URL_A, { variantKey: "x", token, lineageId: "l", order: 1 }), invalid);
  }
});

test("errors carry a known reply code at most, and only NOSCRIPT is retried", async () => {
  for (const [message, code] of [
    ["OOM command not allowed when used memory > 'maxmemory'.", "OOM"], ["NOPERM no permissions", "NOPERM"], ["SECRET token", "unavailable"],
    ["getaddrinfo ENOTFOUND secret.example.com", "unavailable"], [undefined, "unavailable"],
    // Redis 6.2 reports the error of a command inside that of the script.
    ["ERR Error running script (call to f_abc): @user_script:1: -OOM command not allowed when used memory > 'maxmemory'.", "OOM"],
    ["ERR Error running script (call to f_abc): @user_script:14: @user_script: 14: -READONLY You can't write against a read only replica.", "READONLY"],
    ["ERR Error running script (call to f_abc): @user_script:1: NOPERM secret", "NOPERM"],
    ["ERR Error running script (call to f_abc): @user_script:1: attempt to index SECRET", "unavailable"],
  ]) {
    for (const fail of [error => { throw error; }, error => Promise.reject(error), async error => error]) {
      let calls = 0;
      const store = createRedisCacheStore({ sendCommand: () => { calls++; return fail(Object.assign(new Error(), { message })); } });
      await assert.rejects(store.getUrl(URL_A), { code, message: `marque: redis store getUrl failed (${code})` });
      assert.equal(calls, 1);
    }
  }
  const noScript = createRedisCacheStore({ sendCommand: async () => { throw new Error("NOSCRIPT"); } });
  await assert.rejects(noScript.clear(), { code: "NOSCRIPT" });
  await assert.rejects(noScript.getUrl("not a url?secret"), error => error instanceof TypeError && !JSON.stringify([error.message, { ...error }]).includes("secret"));
});

test("an operation ends at its timeout, and what comes later changes nothing", async () => {
  const commands = [];
  const store = createRedisCacheStore({
    operationTimeoutMs: 20,
    sendCommand: async ([command]) => { commands.push(command); await delay(40); throw new Error("NOSCRIPT"); },
  });
  await assert.rejects(store.getUrl(URL_A), { code: "timeout" });
  await delay(60);
  assert.deepEqual(commands, ["EVALSHA"], "no second attempt for nobody, and no unhandled rejection");
});
