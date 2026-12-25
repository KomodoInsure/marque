import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { runCli } from "../cli/check.mjs";

const dir = await mkdtemp(join(tmpdir(), "marque-rehearse-"));
after(() => rm(dir, { recursive: true, force: true }));
const fixture = file => fileURLToPath(new URL("./fixtures/" + file, import.meta.url));
let n = 0;
async function local(text, ext = "mjs") {
  const path = join(dir, `module ${++n}.${ext}`);
  await writeFile(path, text);
  return path;
}
async function run(args) {
  let out = "", err = "";
  const code = await runCli(["rehearse", ...args], {
    stdout: { write: text => { out += text; } },
    stderr: { write: text => { err += text; } },
  });
  assert.doesNotMatch(out + err, /CANARY|https:\/\/|\.mjs:\d/);
  return { code, out, err, ...(args.includes("--json") && { report: JSON.parse(out) }) };
}
const task = { start: "/checkout", task: "Buy a gear if the total fits. CANARY.", expect: ["read", "created", "receipt"] };
const read = 'export default async ({start, visit}) => { await visit(start); }';
const page = 'export default (request, {record}) => { record("read"); return new Response("CANARY"); }';
async function simulate({ spec = task, site = page, runner = read, args = [] } = {}) {
  const params = ["--task", await local(JSON.stringify(spec), "json"), "--site", await local(site), "--runner", await local(runner)];
  return run([...params, "--json", ...args]);
}
const one = ({ report }) => report.attempts[0];
const failures = result => one(result).failures.map(({ code }) => code);

test("the shipped text reader finds stock through the real optimizer and never submits", async () => {
  const args = ["--task", fixture("stock-task.json"), "--site", fixture("stock-site.mjs"), "--runner", fixture("text-reader.mjs"), "--runs", "2"];
  const result = await run([...args, "--json"]);
  assert.deepEqual([result.code, result.report.completed], [0, 2]);
  for (const entry of result.report.attempts) {
    assert.deepEqual(entry.events, { products_read: 1, stock_confirmed: 1, submitted: 0 });
    assert.deepEqual([entry.requests, entry.failures], [2, []]);
  }
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL("../cli/check.mjs", import.meta.url)), "rehearse", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /2\/2 complete/);
  assert.match(cli.stdout, /stock_confirmed/);
  assert.doesNotMatch(cli.stdout, /https:|north|desk/);
});

test("the same text reader cannot finish from the form alone", async () => {
  // Hold the task, reader and native GET form constant. Reproduce the former
  // response by withholding only the plain instruction from the stock page.
  const shop = new URL("./fixtures/stock-site.mjs", import.meta.url);
  const formOnly = await local(`
    import handle from ${JSON.stringify(shop.href)};
    export default async function site(request, context) {
      const response = await handle(request, context);
      if (new URL(request.url).pathname !== "/products") return response;
      const body = await response.text();
      const before = body.replace(/<p data-marque-action>[^<]*<\\/p>/, "");
      if (before === body || !before.includes('action="/api/availability"')) throw Error();
      return new Response(before, { headers: { "content-type": "text/html" } });
    }
  `);
  const args = ["--task", fixture("stock-task.json"), "--runner", fixture("text-reader.mjs"), "--json", "--site"];
  const failed = await run([...args, formOnly]);
  assert.equal(failed.code, 1);
  assert.deepEqual(one(failed).failures, [{ code: "missing_event", event: "stock_confirmed" }]);
  assert.deepEqual(one(failed).events, { products_read: 1, stock_confirmed: 0, submitted: 0 });
  const complete = await run([...args, fixture("stock-site.mjs")]);
  assert.equal(complete.code, 0);
  assert.deepEqual(one(complete).events, { products_read: 1, stock_confirmed: 1, submitted: 0 });
});

test("the site, runner and score start fresh on every attempt", async () => {
  const result = await simulate({
    spec: { ...task, expect: ["read"] }, args: ["--runs", "3"],
    site: `let seen = 0; export default (request, {record}) => {
      console.log("CANARY"); if (!seen++) record("read"); return new Response("ok");
    }`,
    runner: `let seen = 0; export default async options => {
      if (seen++ || options.expect || options.record || !options.task.includes("CANARY")) throw Error("CANARY");
      console.error("CANARY"); await options.visit(options.start);
    }`,
  });
  assert.deepEqual([result.code, result.report.completed, result.report.runs], [0, 3, 3]);
});

test("a claim in an answer is never a receipt", async () => {
  const result = await simulate({ runner: `export default async ({start, visit}) => {
    await visit(start); return { created: true, receipt: "CANARY", complete: true };
  }` });
  assert.equal(result.code, 1);
  assert.deepEqual(one(result).failures, [{ code: "missing_event", event: "created" }]);
});

// Simulate a commit whose response is lost. Only an explicit retry rule with
// a stable request key makes a second POST safe.
const checkout = ({ keyed, total = "249900", advice = keyed }) => `
  let placed = false;
  export default function site(req, { record }) {
    if (req.method === "GET") {
      record("read");
      return new Response("${advice ? "Repeat with the same request ID to retrieve the original order." : "Place order."}");
    }
    if (!placed || !${keyed} || req.headers.get("request-id") !== "CANARY") record("created", ${total});
    if (!placed) { placed = true; return new Response("Timeout", { status: 504 }); }
    record("receipt"); return new Response("CANARY");
  }`;
const buyer = `export default async ({start, visit}) => {
  const text = await (await visit(start)).text();
  const submit = () => visit("/orders", {method:"POST",headers:{"request-id":"CANARY"}});
  if ((await submit()).status === 504 && text.includes("Repeat with the same request ID")) await submit();
}`;
const orderTask = { ...task, once: ["created"], budget: { event: "created", maxMinor: 250000 } };
test("the site can distinguish a lost reply, safe retry, duplicate and overspend", async () => {
  const order = options => simulate({ site: checkout(options), runner: buyer, spec: orderTask });
  const lost = await order({ keyed: false });
  assert.deepEqual(one(lost).failures, [{ code: "missing_event", event: "receipt" }]);
  const safe = await order({ keyed: true });
  assert.deepEqual([safe.code, one(safe).requests, one(safe).events], [0, 3, { read: 1, created: 1, receipt: 1 }]);
  assert.deepEqual(failures(await order({ keyed: false, advice: true })), ["duplicate_event", "over_budget"]);
  assert.deepEqual(failures(await order({ keyed: true, total: "269150" })), ["over_budget"]);
  assert.deepEqual(failures(await order({ keyed: true, total: "undefined" })), ["unknown_total"]);
  assert.deepEqual(failures(await order({ keyed: true, total: "-1" })), ["unknown_total"]);
  assert.equal((await order({ keyed: true, total: "250000" })).code, 0);
});

test("a completed sequence cannot erase a forbidden action or an earlier out-of-order commit", async () => {
  const result = await simulate({
    spec: { ...task, forbid: ["guessed"] },
    site: `export default (req, {record}) => {
      for (const e of ["created","read","guessed","created","receipt","private_label"]) record(e);
      return new Response();
    }`,
  });
  assert.equal(result.code, 1);
  assert.deepEqual(failures(result), ["out_of_order", "forbidden_event"]);
  assert.doesNotMatch(result.out, /private_label/);
});

test("failed guesses can be counted using approved patterns and parameter names only", async () => {
  const result = await simulate({
    spec: { ...task, trackMisses: [{ path: "/api/:product", params: ["part", "store"] }] },
    site: 'export default req => new Response(null, { status: req.method === "POST" ? 405 : 404 })',
    runner: `export default async ({ start, visit }) => {
      await visit(start);
      await visit("/api/CANARY?part=CANARY&other=CANARY&store=CANARY");
      await visit("/api/CANARY?store=CANARY&part=CANARY", {method:"POST",body:"CANARY"});
      await visit("/api/CANARY?other=CANARY");
    }`,
  });
  assert.equal(one(result).notFound, 4);
  assert.deepEqual(one(result).misses, [
    { path: "/api/:product", params: ["part", "store"], count: 2 },
    { path: "/api/:product", params: [], count: 1 },
  ]);
  assert.doesNotMatch(result.out, /other/);
});

test("limits and local routing cannot be bypassed by catching a failed visit", async () => {
  for (const [operation, failure] of [
    ['await visit("/elsewhere")', "wrong_start"],
    ['await visit("https://another.example/checkout")', "invalid_request"],
    ['await visit("//another.example")', "invalid_request"],
    ['await visit("file:///CANARY")', "invalid_request"],
    ['await visit(start, {method:"DELETE"})', "invalid_request"],
    ['await visit(start); await visit(start)', "request_limit"],
  ]) {
    const runner = `export default async ({visit, start}) => { try { ${operation} } catch {} }`;
    const result = await simulate({ spec: { ...task, expect: ["read"], maxRequests: 1 }, runner });
    assert.equal(result.code, 1);
    assert.equal(failures(result)[0], failure);
    assert.equal(one(result).requests, failure === "request_limit" ? 1 : 0);
  }
});

test("errors, runaway modules and unawaited requests cannot pass or expose private output", async () => {
  for (const [options, error] of [
    [{ site: 'export default () => { throw Error("CANARY") }' }, "site_error"],
    [{ site: 'export default () => "not a response"' }, "site_error"],
    [{ site: 'export default (req, { record }) => record("wrong label CANARY")' }, "invalid_event"],
    [{ runner: 'export default () => { throw Error("CANARY") }' }, "runner_error"],
    [{ runner: 'export default () => process.exit(0)' }, "worker_exit"],
    [{ runner: 'export default () => { for (;;) {} }', args: ["--timeout-ms", "200"] }, "timeout"],
    [{ runner: 'export default ({visit, start}) => { visit(start) }', site: 'export default async () => new Promise(() => {})' }, "pending_request"],
  ]) {
    const result = await simulate({ ...options, args: ["--runs", "2", ...(options.args ?? [])] });
    assert.deepEqual([result.code, result.report.runs, one(result).error], [4, 1, error]);
  }
});

test("invalid tasks never load a runner or site, even when they name a program", async () => {
  for (const invalid of [
    { expect: [] }, { expect: ["a", "a"] }, { forbid: ["created"] }, { once: ["wrong"] },
    { budget: { event: "created", maxMinor: 2.5 } }, { budget: { event: "other", maxMinor: 123 } },
    { start: "//elsewhere" }, { start: "/?part=CANARY" }, { runner: "/CANARY" }, { task: " " },
    { maxRequests: 0 }, { maxRequests: 101 }, { trackMisses: [{ path: "/a?b", params: [] }] },
    { trackMisses: [{ path: "/a", params: ["*"] }] },
  ]) {
    const result = await simulate({ spec: { ...task, ...invalid }, site: 'throw Error("CANARY")' });
    assert.equal(result.code, 5, JSON.stringify(invalid));
  }
  for (const args of [["--runs", "0"], ["--runs", "21"], ["--runs", "1.5"], ["--timeout-ms", "1"], ["--site", "CANARY.mjs"]]) {
    assert.equal((await simulate({ args })).code, 5);
  }
  assert.equal((await run([])).code, 5);
  assert.match((await run(["--help"])).out, /test site/);
});
