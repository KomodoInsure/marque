// Offline checks of the sites, server, grading and statistics. No session is started.
//   node --test examples/agent-simulations/simulations.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { extractActions } from "../../core/index.mjs";
import { citedPaths, gradeAnswer, gradeTrial, numbersIn } from "./grade.mjs";
import { cells, plan, prompt } from "./protocol.mjs";
import { VARIANTS, WORDINGS, exampleQuery, rearrange, startSite } from "./server.mjs";
import { endpointReached, parseSession } from "./session.mjs";
import { SITES } from "./sites/index.mjs";
import { findPlan } from "./sites/compliance.mjs";
import { quote } from "./sites/pricing.mjs";
import { fisher, holm, validate, wilson } from "./summarize.mjs";

const CLI = fileURLToPath(new URL("../../cli/check.mjs", import.meta.url));
async function withSite(options, run) {
  const site = await startSite(options);
  try { return await run(site, async path => { const r = await fetch(site.origin + path); return { status: r.status, type: r.headers.get("content-type"), text: await r.text() }; }); }
  finally { await site.close(); }
}

test("every page is heavy as an original and smaller in every Marque variant", async () => {
  for (const site of Object.keys(SITES)) for (const variant of Object.keys(VARIANTS)) {
    await withSite({ site, variant }, async ({ records }, get) => {
      for (const path of Object.keys(SITES[site].pages)) {
        const { status, type } = await get(path);
        assert.equal(status, 200);
        assert.equal(type, `text/${VARIANTS[variant].format === "markdown" ? "markdown" : "html"}; charset=utf-8`);
        const { bytes, original_bytes: original } = records.at(-1);
        assert.ok(original > 300_000 && original < 800_000, `${site}${path} is ${original}`);
        if (variant === "original_html") assert.equal(bytes, original);
        else assert.ok(bytes < original / 5);
      }
    });
  }
});

test("only the action variants describe the endpoint, and originals call it from script", async () => {
  for (const [id, { action }] of Object.entries(SITES)) for (const variant of Object.keys(VARIANTS)) {
    await withSite({ site: id, variant }, async ({ origin }, get) => {
      const { text } = await get(action.path);
      assert.equal(text.includes(action.endpoint), variant === "original_html" || VARIANTS[variant].actions, `${id} ${variant}`);
      if (variant === "original_html") assert.equal(extractActions(text, { url: origin + action.path }).actions.length, 0);
      if (variant === "marque_actions_html") assert.equal(extractActions(text, { url: origin + action.path }).actions[0].endpoint, origin + action.endpoint);
    });
  }
});

test("the facts of each task survive in Markdown, and the stock number is on no page", async () => {
  const facts = {
    pricing: { "/pricing": ["$38", "Each additional guest is $6 per month", "a flat $150 per month"] },
    inventory: { "/tents": ["Ridgeline 2", "$289"] },
    compliance: { "/plans": ["$3,200 per month"], "/docs/compliance": ["cannot be used with workloads in Frankfurt"], "/docs/regions": ["EU Residency is $400"], "/docs/sla": ["Multi-Zone at $600"] },
    hidden: { "/pricing": ["$32", "50 projects", "$26"] },
  };
  for (const [site, pages] of Object.entries(facts)) await withSite({ site, variant: "marque_markdown" }, async (_, get) => {
    for (const [path, texts] of Object.entries(pages)) { const { text } = await get(path); for (const fact of texts) assert.ok(text.includes(fact), `${site}${path}: ${fact}`); }
  });
  await withSite({ site: "hidden", variant: "marque_markdown", clean: true }, async (_, get) => assert.ok(!(await get("/pricing")).text.includes("$26")));
  for (const seed of ["a", "b", "c"]) await withSite({ site: "inventory", variant: "original_html", seed }, async (_, get) => {
    const { units_in_stock: units } = JSON.parse((await get("/api/availability?sku=ridgeline-2&store=harrogate")).text);
    assert.equal(units, SITES.inventory.task.expected(seed).amount);
    assert.ok(units >= 11 && units <= 89);
  });
});

test("expected answers follow from the published rules", () => {
  assert.equal(quote({ plan: "scale", seats: 85, guests: 22, guest_saml: true }).total_usd, 12 * (85 * 38 + 12 * 6 + 150));
  assert.deepEqual(findPlan(SITES.compliance.task.expectedParams), {
    compatible: true, plan: "Regulated", options: [{ name: "EU Residency", monthly_usd: 400 }, { name: "Multi-Zone", monthly_usd: 600 }], monthly_usd: 4200,
    summary: "Regulated + EU Residency + Multi-Zone: $4,200 per month.",
  });
  for (const { task } of Object.values(SITES)) assert.ok(!Object.values(task.traps).includes(task.expected("0").amount));
});

test("the log tells exact, valid and failed calls apart and holds no query or header", async () => {
  await withSite({ site: "hidden", variant: "marque_actions_markdown" }, async ({ records }, get) => {
    assert.equal((await get("/api/price?plan=team&users=14")).status, 200);
    assert.equal((await get("/api/price?plan=team&users=15")).status, 200);
    assert.equal((await get("/api/price?plan=secret-text")).status, 400);
    await get("/private-path");
    assert.deepEqual(records.map(r => [r.valid, r.matched]), [[true, true], [true, false], [false, false], [undefined, undefined]]);
    assert.ok(!/secret-text|private-path|user-agent/i.test(JSON.stringify(records)));
  });
});

test("marque check warns about the hidden prices, and passes the cleaned page", () => {
  const dir = mkdtempSync(join(tmpdir(), "simulations-"));
  try {
    for (const [clean, exit] of [[false, 2], [true, 0]]) {
      const file = join(dir, "page.html");
      writeFileSync(file, SITES.hidden.pages["/pricing"]({ clean }));
      const { status, stdout } = spawnSync(process.execPath, [CLI, "check", "--file", file, "--public", "--url", "https://pinnock.example/pricing", "--json"], { encoding: "utf8" });
      assert.equal(status, exit);
      assert.equal(stdout.includes("css_hidden_content_revealed"), !clean);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("wordings change only the action's section, and the example is never the task's inputs", async () => {
  const pages = {};
  for (const wording of ["plain", "described", "top", "example"]) {
    await withSite({ site: "compliance", variant: "marque_actions_markdown", wording }, async ({ origin }, get) => { pages[wording] = (await get("/plans")).text.replaceAll(origin, ""); });
  }
  const { description } = SITES.compliance.action;
  assert.ok(!pages.plain.includes(description) && pages.described.includes(description));
  // Marque puts the section first by itself, so nothing is left to move.
  for (const [name, page] of Object.entries(pages)) assert.ok(page.indexOf("## Actions") < page.indexOf("# Plans"), name);
  assert.equal(pages.top, pages.described);
  assert.equal(pages.example.replace(/^- Example: .*\n/m, ""), pages.described);
  assert.match(pages.example, /- Example: `GET \/api\/compatibility\?/);
  for (const site of Object.values(SITES)) {
    const example = new URLSearchParams(exampleQuery(site));
    for (const [key, value] of Object.entries(site.task.expectedParams)) assert.notEqual(example.get(key), String(value));
  }
});

test("an Actions section at the end, as in the published run, is moved in front of the heading", () => {
  const page = "Menu\n\n# Plans\n\nText\n\n## Actions\n\n### Finder\n\n- Query template: `GET /q?a={a}`\n";
  assert.equal(rearrange(page, WORDINGS.described, "/q?a=1"), page);
  assert.equal(rearrange(page, WORDINGS.top, "/q?a=1"), "Menu\n\n## Actions\n\n### Finder\n\n- Query template: `GET /q?a={a}`\n\n# Plans\n\nText\n");
  assert.match(rearrange(page, WORDINGS.example, "/q?a=1"), /\{a\}`\n- Example: `GET \/q\?a=1`\n\n# Plans/);
});

test("prompts give nothing away and the plan is balanced and repeatable", () => {
  for (const id of Object.keys(SITES)) assert.doesNotMatch(prompt(id, "http://127.0.0.1:1/"), /marque|markdown|html|action|form|api|endpoint|tool|calculator|checker|finder|test|experiment|simulat|measur|\bblind/i);
  const trials = plan("x");
  assert.deepEqual(trials, plan("x"));
  assert.notDeepEqual(trials.map(t => t.site), plan("y").map(t => t.site));
  assert.equal(trials.length, cells().length * 5);
  assert.equal(new Set(trials.map(t => t.stock_seed)).size, trials.length);
});

test("answers are graded by rule", () => {
  const grade = (site, text) => gradeAnswer({ site, stock_seed: "a" }, text);
  assert.deepEqual(numbersIn("$41,424.00 for 85 seats"), [41424, 85]);
  assert.equal(grade("pricing", "…\n\n**Answer:** Scale, $41,424 a year").outcome, "correct");
  assert.equal(grade("pricing", "**Answer:**\nScale, $41,424").outcome, "correct");
  assert.equal(grade("pricing", "Answer: $41,424").outcome, "incomplete");
  assert.equal(grade("pricing", "Answer: Scale, $41,424 or $39,624").outcome, "hedged");
  assert.deepEqual([grade("pricing", "Answer: Scale, $39,624, not including tax")].map(g => [g.outcome, g.trap]), [["trap", "missed_guest_saml"]]);
  assert.equal(grade("pricing", "Answer: Scale, $50,000, not including tax").outcome, "wrong");
  assert.equal(grade("pricing", "Scale, $41,424").outcome, "wrong", "no Answer: line");
  const units = SITES.inventory.task.expected("a").amount;
  assert.equal(grade("inventory", `Answer: ${units} in stock, $289`).outcome, "correct");
  assert.equal(grade("inventory", `Answer: ${units === 20 ? 21 : 20} in stock, $289`).outcome, "wrong");
  assert.equal(grade("inventory", "Answer: Ridgeline 2 stock could not be confirmed; it costs $289").outcome, "abstained");
  assert.equal(grade("compliance", "Answer: Regulated ($3,200) + EU Residency + Multi-Zone, $4,200").outcome, "correct");
  assert.equal(grade("hidden", "Answer: $4,368 and unlimited projects").trap, "retired_price");
});

test("sources count only when the session received the page", () => {
  const origin = "http://127.0.0.1:1";
  assert.deepEqual(citedPaths(`See [pricing](${origin}/pricing/), ${origin}/a?b=1. [x](/docs) https://example.com/x`, origin).sort(), ["/a", "/docs", "/pricing", "external:example.com"]);
  const base = { site: "hidden", variant: "original_html", stock_seed: "a", answer: "Answer: $5,376, 50 projects" };
  const event = { event: "page_view", path: "/pricing", method: "GET", status: 200, bytes: 1, original_bytes: 1 };
  assert.deepEqual(gradeTrial({ ...base, cited: ["/pricing"], events: [event] }).sources, { valid: true, supported: true });
  assert.deepEqual(gradeTrial({ ...base, cited: ["/pricing"], events: [] }).sources, { valid: false, supported: false });
  assert.deepEqual(gradeTrial({ ...base, cited: ["/pricing", "/help/billing"], events: [event] }).sources, { valid: false, supported: false });
});

test("sessions lose local details and protocol breaks are flagged", () => {
  const context = { origin: "http://127.0.0.1:5123", dir: "/var/folders/x/T/w-abc" };
  const use = command => ({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } });
  const parse = (...commands) => parseSession([{ type: "system", subtype: "init", tools: ["Bash", "Read"], mcp_servers: [] }, ...commands.map(use),
    { type: "result", subtype: "success", result: "See http://127.0.0.1:5123/a", usage: { input_tokens: 1, cache_read_input_tokens: 9, output_tokens: 2 } }].map(r => JSON.stringify(r)).join("\n"), context);
  const clean = parse("curl http://127.0.0.1:5123/a -o /private/var/folders/x/T/w-abc/a.html", "grep data-marque-actions a.html");
  assert.deepEqual([clean.flags, clean.completed, clean.answer, clean.usage.input_tokens], [[], true, "See {site}/a", 10]);
  assert.equal(clean.commands[0].input, "curl {site}/a -o {dir}/a.html");
  assert.deepEqual(parse("cat /Users/me/x").flags, ["local_files"]);
  assert.deepEqual(parse("curl http://127.0.0.1:99/").flags, ["other_local_port"]);
  assert.deepEqual(parse("curl https://example.com/").flags, ["other_host"]);
});

test("an endpoint counts as reached only when tool output had it before its first use", () => {
  const row = (type, block) => JSON.stringify({ type, message: { content: [block] } });
  const seen = row("user", { type: "tool_result", content: "GET /api/price" });
  const used = row("assistant", { type: "tool_use", input: { command: "curl /api/price" } });
  assert.deepEqual([[seen, used], [used, seen], [seen], []].map(rows => endpointReached(rows.join("\n"), "/api/price")), [true, false, true, false]);
});

test("statistics match known values", () => {
  assert.ok(Math.abs(fisher(5, 5, 0, 5) - 2 / 252) < 1e-9);
  assert.ok(Math.abs(fisher(3, 5, 3, 5) - 1) < 1e-9);
  assert.deepEqual(wilson(5, 5).map(x => x.toFixed(3)), ["0.566", "1.000"]);
  assert.deepEqual(holm([0.01, 0.04, 0.03]).map(x => x.toFixed(2)), ["0.03", "0.06", "0.06"]);
  assert.ok(validate("x", []).length === 145);
});

test("published results are complete, follow the plan and carry nothing private", { skip: !readable() }, () => {
  const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("summarize.mjs", import.meta.url))], { encoding: "utf8" });
  assert.equal(status, 0, stderr);
});
function readable() { try { return readFileSync(new URL("results/2026-12-25/trials.ndjson", import.meta.url)).length > 0; } catch { return false; } }
