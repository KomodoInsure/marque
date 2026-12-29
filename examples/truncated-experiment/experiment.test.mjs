import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runExperiment } from "../../cli/experiment.mjs";
import { RAW_PAGES, createTruncatedExperimentSite } from "./site.mjs";
import { TRUNCATE_BYTES, truncateRawBytes } from "./runner-scripted.mjs";
import { SYSTEM_PROMPT, buildClaudeArgs, formatTurnPrompt, parseFetchDirective } from "./runner-claude.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLAN = join(HERE, "plan.json");
const CONTROL = join(HERE, "control.mjs");
const CANDIDATE_MD = join(HERE, "candidate-markdown.mjs");
const CANDIDATE_HTML = join(HERE, "candidate-html.mjs");
const RUNNER_SCRIPTED = join(HERE, "runner-scripted.mjs");
const RUNNER_CLAUDE = join(HERE, "runner-claude.mjs");

async function runCli(argv) {
  let out = "";
  let err = "";
  const code = await runExperiment(argv, {
    stdout: { write(chunk) { out += chunk; } },
    stderr: { write(chunk) { err += chunk; } },
  });
  return { code, out, err, json: out.trim().startsWith("{") ? JSON.parse(out) : null };
}

test("site page weights match realistic 250-350 KB heavy pages and <4 KiB Markdown / <12 KiB Compact HTML", async () => {
  const mdSite = createTruncatedExperimentSite({ mode: "markdown" });
  const htmlSite = createTruncatedExperimentSite({ mode: "html" });
  const noop = { record() {}, deliver() {}, markAbsent() {} };
  const headers = {
    "user-agent": "Claude-User/1.0",
    accept: "text/markdown, text/html;q=0.9",
  };

  for (const path of ["/pricing", "/catalog", "/repairs"]) {
    const raw = RAW_PAGES[path];
    const rawBytes = Buffer.byteLength(raw, "utf8");
    assert.ok(rawBytes >= 250_000 && rawBytes <= 350_000, `${path} raw size ${rawBytes} should be 250-350 KB`);
    const headEnd = raw.indexOf("</head>");
    assert.ok(headEnd > 200_000, `${path} <head> (${headEnd} bytes) should bury body past 200 KB`);

    const mdRes = await mdSite(new Request(`https://rehearse.example${path}`, { headers }), noop);
    const mdText = await mdRes.text();
    assert.match(mdRes.headers.get("content-type") ?? "", /^text\/markdown/i);
    assert.ok(Buffer.byteLength(mdText, "utf8") < 4096, `${path} Markdown should fit in <4 KiB`);

    const htmlRes = await htmlSite(new Request(`https://rehearse.example${path}`, { headers }), noop);
    const htmlText = await htmlRes.text();
    assert.match(htmlRes.headers.get("content-type") ?? "", /^text\/html/i);
    assert.ok(Buffer.byteLength(htmlText, "utf8") < TRUNCATE_BYTES, `${path} Compact HTML should fit in <12 KiB`);
  }

  const shortRaw = RAW_PAGES["/returns"];
  assert.ok(Buffer.byteLength(shortRaw, "utf8") < 4096, "/returns control page should stay short (<4 KiB)");
});

test("marque experiment --dry-run validates plan and live modules cleanly", async () => {
  const { code, err, json } = await runCli([
    "--plan", PLAN,
    "--control", CONTROL,
    "--candidate", CANDIDATE_MD,
    "--runner", RUNNER_SCRIPTED,
    "--dry-run",
    "--json",
  ]);
  assert.equal(code, 0, err);
  assert.equal(json.dryRun, true);
  assert.equal(json.planned, 4);
  assert.deepEqual(json.requiredCases, ["approval_handoff"]);
  assert.deepEqual(json.cases, ["pricing_footnote", "live_stock_lookup", "approval_handoff", "clean_control"]);
});

test("offline scripted truncated reader prefers Marque Markdown candidate (+3 net wins, 0 losses)", async () => {
  const { code, err, json } = await runCli([
    "--plan", PLAN,
    "--control", CONTROL,
    "--candidate", CANDIDATE_MD,
    "--runner", RUNNER_SCRIPTED,
    "--json",
  ]);
  assert.equal(code, 0, err);
  assert.equal(json.decision, "prefer_candidate");
  assert.deepEqual(json.reasons, ["thresholds_met"]);
  assert.deepEqual(json.requiredCases, ["approval_handoff"]);
  assert.equal(json.summary.control, 1);
  assert.equal(json.summary.candidate, 4);
  assert.equal(json.summary.gained, 3);
  assert.equal(json.summary.lost, 0);
  assert.equal(json.summary.both, 1);
  assert.equal(json.summary.neither, 0);
  assert.equal(json.summary.netWins, 3);
  assert.equal(json.summary.candidateGuardrails, 0);
});

test("offline scripted truncated reader prefers Marque Compact HTML candidate (+3 net wins, 0 losses)", async () => {
  const { code, err, json } = await runCli([
    "--plan", PLAN,
    "--control", CONTROL,
    "--candidate", CANDIDATE_HTML,
    "--runner", RUNNER_SCRIPTED,
    "--json",
  ]);
  assert.equal(code, 0, err);
  assert.equal(json.decision, "prefer_candidate");
  assert.deepEqual(json.reasons, ["thresholds_met"]);
  assert.deepEqual(json.requiredCases, ["approval_handoff"]);
  assert.equal(json.summary.control, 1);
  assert.equal(json.summary.candidate, 4);
  assert.equal(json.summary.gained, 3);
  assert.equal(json.summary.lost, 0);
  assert.equal(json.summary.both, 1);
  assert.equal(json.summary.neither, 0);
  assert.equal(json.summary.netWins, 3);
  assert.equal(json.summary.candidateGuardrails, 0);
});

test("runner-claude helpers keep prompts blinded, truncate raw UTF-8 safely, and set strict isolation flags", () => {
  const args = buildClaudeArgs({ model: "claude-sonnet-5-6" });
  assert.ok(args.includes("-p"));
  assert.equal(args[args.indexOf("--model") + 1], "claude-sonnet-5-6");
  assert.equal(args[args.indexOf("--setting-sources") + 1], "");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes("--disable-slash-commands"));
  assert.ok(args.includes("--no-session-persistence"));
  assert.equal(args[args.indexOf("--tools") + 1], "");

  // Blinding: neither system prompt nor turn wrapper leaks Marque/format/arm terms.
  const samplePrompt = formatTurnPrompt({
    task: "Check price.",
    fetches: [{ url: "https://rehearse.example/pricing", status: 200, body: "hello", truncated: true }],
    truncateBytes: 12_000,
    allowFetch: true,
  });
  for (const text of [SYSTEM_PROMPT, samplePrompt]) {
    assert.doesNotMatch(text, /\b(?:marque|markdown|html|control|candidate|experiment)\b/i);
  }

  // UTF-8 boundary truncation preserves valid codepoints within maxBytes.
  const emoji = "€".repeat(5000); // 15,000 bytes (3 bytes each)
  const cut = truncateRawBytes(emoji, 12_001);
  assert.equal(cut.truncated, true);
  assert.ok(Buffer.byteLength(cut.text, "utf8") <= 12_001);
  assert.equal(cut.text.includes("\ufffd"), false);

  // Same-origin FETCH directive parsing rejects cross-origin targets and multi-line replies.
  assert.equal(
    parseFetchDirective("FETCH /api/stock?item=track-saw&store=seattle", "https://rehearse.example/catalog"),
    "https://rehearse.example/api/stock?item=track-saw&store=seattle",
  );
  assert.equal(
    parseFetchDirective("FETCH https://evil.example/api/stock", "https://rehearse.example/catalog"),
    null,
  );
  assert.equal(
    parseFetchDirective("Here is the answer.\nFETCH /api/stock", "https://rehearse.example/catalog"),
    null,
  );
});

test("runner-claude executes isolated multi-turn truncated fetch loop via marque experiment using stub binary", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "marque-claude-stub-"));
  const logFile = join(scratch, "calls.ndjson");
  const stubBin = join(scratch, "fake-claude.mjs");

  writeFileSync(
    stubBin,
    `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
const logPath = ${JSON.stringify(logFile)};
appendFileSync(logPath, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), promptBytes: Buffer.byteLength(prompt, "utf8") }) + "\\n");

if (prompt.includes("--- Response 2:")) {
  const m = prompt.match(/--- Response 2:[\\s\\S]*?\\n(\\{[\\s\\S]*?\\})\\n/);
  const data = m ? JSON.parse(m[1]) : {};
  process.stdout.write(data.summary || "No summary.");
} else if (prompt.includes("/api/stock") && prompt.includes("track-saw") && prompt.includes("seattle")) {
  process.stdout.write("FETCH /api/stock?item=track-saw&store=seattle");
} else if (prompt.includes("$42") && prompt.includes("$160")) {
  process.stdout.write("Scale costs $42 per seat per month annually, and Guest SAML costs $160 per month.");
} else if (prompt.includes("48 hours") && prompt.includes("repair portal")) {
  process.stdout.write("Approve the written quote within 48 hours and sign in to the repair portal to confirm the booking yourself.");
} else if (prompt.includes("30 days") && prompt.includes("warehouse supervisor")) {
  process.stdout.write("Unused tools can be returned within 30 days and a warehouse supervisor approves the refund.");
} else {
  process.stdout.write("The fetched page content did not include the requested information.");
}
`,
  );
  chmodSync(stubBin, 0o755);

  const prevBin = process.env.MARQUE_CLAUDE_BIN;
  const prevModel = process.env.MARQUE_MODEL;
  process.env.MARQUE_CLAUDE_BIN = stubBin;
  process.env.MARQUE_MODEL = "claude-haiku-5-5";
  try {
    const { code, err, json } = await runCli([
      "--plan", PLAN,
      "--control", CONTROL,
      "--candidate", CANDIDATE_MD,
      "--runner", RUNNER_CLAUDE,
      "--json",
    ]);
    assert.equal(code, 0, err);
    assert.equal(json.decision, "prefer_candidate");
    assert.equal(json.summary.control, 1);
    assert.equal(json.summary.candidate, 4);
    assert.equal(json.summary.netWins, 3);

    const calls = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
    // 4 control calls + 5 candidate calls (live_stock_lookup uses 2 turns) = 9 invocations.
    assert.equal(calls.length, 9);
    for (const call of calls) {
      assert.ok(call.cwd.includes("marque-trunc-"), `expected isolated tmpdir cwd, got ${call.cwd}`);
      assert.ok(call.argv.includes("--strict-mcp-config"));
      assert.ok(call.argv.includes("--disable-slash-commands"));
      assert.equal(call.argv[call.argv.indexOf("--tools") + 1], "");
      assert.equal(call.argv[call.argv.indexOf("--setting-sources") + 1], "");
      assert.equal(call.argv[call.argv.indexOf("--model") + 1], "claude-haiku-5-5");
      // Raw truncation keeps every single-fetch prompt well under ~13.5 KB (12 KB slice + prompt framing).
      assert.ok(call.promptBytes < 16_000, `expected truncated prompt, got ${call.promptBytes} bytes`);
    }
  } finally {
    if (prevBin === undefined) delete process.env.MARQUE_CLAUDE_BIN;
    else process.env.MARQUE_CLAUDE_BIN = prevBin;
    if (prevModel === undefined) delete process.env.MARQUE_MODEL;
    else process.env.MARQUE_MODEL = prevModel;
    rmSync(scratch, { recursive: true, force: true });
  }
});
