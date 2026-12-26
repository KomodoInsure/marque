#!/usr/bin/env node
// Runs the planned trials. Each one gets its own site, port and log, and its own headless
// Claude Code session in an empty folder. It uses the Claude account that is signed in.
//
//   node examples/agent-simulations/run.mjs --seed 2026-12-25 --out /tmp/simulations [--only t001,t002] [--concurrency 8]
//
// A trial with a finished record in --out is skipped, so a stopped run can go on.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { citedPaths } from "./grade.mjs";
import { plan, prompt } from "./protocol.mjs";
import { startSite } from "./server.mjs";
import { endpointReached, parseSession } from "./session.mjs";
import { SITES } from "./sites/index.mjs";

const TIMEOUT_MS = 15 * 60_000;
const REPO = fileURLToPath(new URL("../..", import.meta.url));

/** The client's flags: a shell in a sandbox that reaches loopback only and cannot read home folders, and a file reader. */
export function clientArgs({ model, effort, dir, out }) {
  const saved = join(homedir(), ".claude/projects", dir.replace(/[^A-Za-z0-9]/g, "-")); // where the client puts long output
  const settings = {
    permissions: { deny: [`Read(/${REPO}**)`, `Read(/${homedir()}/.t3/**)`, `Read(/${out}/**)`] },
    sandbox: {
      enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
      filesystem: { denyRead: [homedir(), out], allowRead: [saved] },
      network: { allowedDomains: ["127.0.0.1", "localhost"], allowLocalBinding: true },
    },
  };
  return [
    "--model", model, "--effort", effort, "--safe-mode", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
    "--tools", "Bash,Read", "--allowedTools", "Bash", "Read", "--permission-mode", "dontAsk",
    "--output-format", "stream-json", "--verbose", "--settings", JSON.stringify(settings),
  ];
}

function runClient(claude, text, trial, dir, out) {
  // Nothing of this process's environment but what a login shell has.
  const env = { HOME: homedir(), USER: process.env.USER, SHELL: "/bin/zsh", LANG: "en_US.UTF-8", TMPDIR: dir, PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" };
  return new Promise(done => {
    const child = spawn(claude, ["-p", text, ...clientArgs({ ...trial, dir, out })], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.on("error", error => { stderr += error.message; });
    child.on("close", code => { clearTimeout(timer); done({ code, stdout, stderr }); });
  });
}

async function runTrial(trial, { out, claude }) {
  const site = await startSite({ site: trial.site, variant: trial.variant, wording: trial.wording, clean: trial.clean, seed: trial.stock_seed });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "w-")));
  const startedAt = new Date().toISOString();
  try {
    const { code, stdout, stderr } = await runClient(claude, prompt(trial.site, `${site.origin}/`), trial, dir, out);
    writeFileSync(join(out, "raw", `${trial.id}.jsonl`), stdout);
    const session = parseSession(stdout, { origin: site.origin, dir: dir.replace(/^\/private/, "") });
    const cited = citedPaths(session.answer?.replaceAll("{site}", site.origin), site.origin);
    const record = { ...trial, started_at: startedAt, exit_code: code, ...session, cited, endpoint_reached: endpointReached(stdout, SITES[trial.site].action.endpoint), events: site.records.map(({ ts, ...event }) => event) };
    if (!session.completed) record.error = stderr.slice(-300).replaceAll(homedir(), "~");
    writeFileSync(join(out, `${trial.id}.json`), `${JSON.stringify(record, null, 1)}\n`);
    return record;
  } finally {
    await site.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    seed: { type: "string" }, out: { type: "string" }, only: { type: "string" }, concurrency: { type: "string", default: "8" }, claude: { type: "string", default: "claude" },
  } });
  if (!values.seed || !values.out) throw new Error("--seed and --out are required");
  const out = resolve(values.out);
  mkdirSync(join(out, "raw"), { recursive: true });
  const only = values.only?.split(",");
  const isDone = id => existsSync(join(out, `${id}.json`)) && JSON.parse(readFileSync(join(out, `${id}.json`), "utf8")).completed;
  const queue = plan(values.seed).filter(t => (!only || only.includes(t.id)) && !isDone(t.id));
  console.log(`${queue.length} trials to run`);
  await Promise.all(Array.from({ length: Number(values.concurrency) }, async () => {
    for (let trial = queue.shift(); trial; trial = queue.shift()) {
      const r = await runTrial(trial, { out, claude: values.claude });
      console.log(`${r.id} ${r.completed ? "completed" : "FAILED"} ${Math.round((r.usage.duration_ms ?? 0) / 1000)}s flags=${r.flags.join("+") || "none"} left=${queue.length}`);
    }
  }));
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exit(2); });
}
