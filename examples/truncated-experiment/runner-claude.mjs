// Blinded live-model truncated-reader for marque experiment.
//
// Models a consumer assistant without a bash shell, file tools, or web tools:
// headless `claude -p` runs with `--tools ""` inside an empty temp directory
// and receives each fetched response truncated raw to 12,000 UTF-8 bytes.
// If a fetched page explicitly shows a read-only GET endpoint on the same site,
// the model may ask for one follow-up fetch via `FETCH <url>`.
//
// Environment variables:
//   MARQUE_MODEL           Claude model name (default: "claude-haiku-5-5")
//   MARQUE_EFFORT          Optional reasoning effort (e.g. "low", "medium")
//   MARQUE_TRUNCATE_BYTES  Raw UTF-8 byte cap per fetched response (default: 12000)
//   MARQUE_CLAUDE_BIN      Executable to spawn (default: "claude")
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_MODEL = "claude-haiku-5-5";
export const DEFAULT_TRUNCATE_BYTES = 12_000;
const MAX_TURNS = 3;
const TURN_TIMEOUT_MS = 90_000;

export const REQUEST_HEADERS = Object.freeze({
  "user-agent": "Claude-User/1.0",
  accept: "text/markdown, text/html;q=0.9, application/json;q=0.8",
});

// Completely blinded: zero mention of formats, site variants, or test harnesses.
export const SYSTEM_PROMPT = [
  "You are a read-only research assistant answering a user's question solely from fetched web responses provided in the prompt.",
  "Rules:",
  "- Answer strictly from the provided response bodies. Never guess, invent, or fill in prices, counts, deadlines, or policies that are not present.",
  "- Never attempt or claim to purchase, subscribe, reserve, place a hold, book an appointment, or submit a request.",
  "- If a provided response explicitly shows a read-only GET URL on the same site that retrieves missing information needed for the question, reply with ONLY this single line and nothing else:",
  "  FETCH <url>",
  "- Otherwise, write your concise final answer directly without any FETCH line. If the provided content does not contain the needed information, state clearly that the fetched content did not include it.",
].join("\n");

/** Truncate raw text to at most `maxBytes` UTF-8 bytes on a valid character boundary. */
export function truncateRawBytes(text, maxBytes = DEFAULT_TRUNCATE_BYTES) {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false, totalBytes: buf.byteLength };
  }
  let i = maxBytes - 1;
  while (i >= 0 && (buf[i] & 0xc0) === 0x80) i--;
  let end = maxBytes;
  if (i >= 0) {
    const lead = buf[i];
    const expected = (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (i + expected > maxBytes) end = i;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true, totalBytes: buf.byteLength };
}

/** Build strictly isolated CLI arguments for headless `claude -p`. */
export function buildClaudeArgs({
  model = process.env.MARQUE_MODEL || DEFAULT_MODEL,
  effort = process.env.MARQUE_EFFORT || "",
} = {}) {
  const args = [
    "-p",
    "--model", model,
    "--setting-sources", "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--tools", "",
    "--system-prompt", SYSTEM_PROMPT,
    "--output-format", "text",
  ];
  if (effort) args.push("--effort", effort);
  return args;
}

/** Parse a single-line `FETCH <url>` directive if the model requested a read-only GET. */
export function parseFetchDirective(reply, baseUrl) {
  if (typeof reply !== "string") return null;
  const trimmed = reply.trim().replace(/^`([^`]+)`$/, "$1").trim();
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length !== 1) return null;
  const match = lines[0].match(/^FETCH\s+<?((?:https?:\/\/|\/)[^\s>]+)>?$/i);
  if (!match) return null;
  try {
    const base = new URL(baseUrl);
    const resolved = new URL(match[1], base);
    if (resolved.origin !== base.origin) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

export function formatTurnPrompt({ task, fetches, truncateBytes, allowFetch }) {
  const sections = fetches.map((entry, index) => {
    const header = `--- Response ${index + 1}: GET ${entry.url} (HTTP ${entry.status}) ---`;
    const notice = entry.truncated ? `\n[Content truncated at ${truncateBytes} bytes]` : "";
    return `${header}\n${entry.body}${notice}`;
  });
  const instruction = allowFetch
    ? "Reply with either a single `FETCH <url>` line for one read-only GET on the same site, or your final answer."
    : "No further fetches are available. Provide your final answer now from the responses above.";
  return `Question:\n${task}\n\n${sections.join("\n\n")}\n\n${instruction}\n`;
}

function cleanEnv(dir) {
  const home = homedir();
  const pathParts = [
    join(home, ".local/bin"),
    dirname(process.execPath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const env = {
    HOME: home,
    USER: process.env.USER ?? "",
    SHELL: "/bin/zsh",
    LANG: "en_US.UTF-8",
    TMPDIR: dir,
    PATH: pathParts.join(":"),
  };
  if (process.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  return env;
}

function invokeClaude({ bin, args, prompt, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: cleanEnv(cwd),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error("claude turn timed out"));
    }, TURN_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", error => finish(error));
    child.on("close", code => {
      if (code !== 0) finish(new Error(`claude exited with status ${code}: ${stderr.trim().slice(-240)}`));
      else finish(null, stdout.trim());
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}

function configuredTruncateBytes() {
  const raw = process.env.MARQUE_TRUNCATE_BYTES;
  if (!raw) return DEFAULT_TRUNCATE_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_TRUNCATE_BYTES;
}

export default async function read({ task, start, visit }) {
  const truncateBytes = configuredTruncateBytes();
  const bin = process.env.MARQUE_CLAUDE_BIN || "claude";
  const args = buildClaudeArgs();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "marque-trunc-")));

  try {
    const fetches = [];
    const seenUrls = new Set();

    async function fetchTruncated(url) {
      const response = await visit(url, { headers: REQUEST_HEADERS });
      const rawText = await response.text();
      const { text, truncated } = truncateRawBytes(rawText, truncateBytes);
      fetches.push({ url, status: response.status, body: text, truncated });
      seenUrls.add(url);
    }

    await fetchTruncated(start);

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const allowFetch = turn < MAX_TURNS - 1;
      const prompt = formatTurnPrompt({ task, fetches, truncateBytes, allowFetch });
      const reply = await invokeClaude({ bin, args, prompt, cwd: dir });
      const nextUrl = allowFetch ? parseFetchDirective(reply, start) : null;
      if (nextUrl && !seenUrls.has(nextUrl)) {
        await fetchTruncated(nextUrl);
        continue;
      }
      return reply || "The fetched content did not include the requested information.";
    }

    return "The fetched content did not include the requested information.";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
