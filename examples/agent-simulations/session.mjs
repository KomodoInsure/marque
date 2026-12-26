// Reads one headless Claude Code session (stream-json) into a record without local
// paths, ports or session ids, and flags anything that broke the protocol.

const ownText = (text, { origin, dir }) => String(text)
  .replaceAll(origin, "{site}").replaceAll(origin.replace("http://", ""), "{site}")
  .replaceAll(`/private${dir}`, "{dir}").replaceAll(dir, "{dir}");
/** What is left of local paths after the session's own folder is named {dir}. */
const redact = text => text
  .replace(/\/Users\/[^\s"'`)]*\/(tool-results\/[^\s"'`)]*)/g, "{saved}/$1")
  .replace(/(?:\/private)?\/(?:Users|var\/folders|tmp\/claude)[^\s"'`)]*/g, "{path}")
  .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "{id}");

export function parseSession(stream, context) {
  const rows = stream.split("\n").filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const init = rows.find(r => r.type === "system" && r.subtype === "init") ?? null;
  const result = rows.findLast(r => r.type === "result") ?? null;
  const blocks = type => rows.filter(r => r.type === type).flatMap(r => (Array.isArray(r.message?.content) ? r.message.content : []));
  const tools = blocks("assistant").filter(b => b.type === "tool_use").map(b => ({ tool: b.name, input: b.input }));
  const results = blocks("user").filter(b => b.type === "tool_result");
  const resultText = b => (typeof b.content === "string" ? b.content : (b.content ?? []).map(c => c.text ?? "").join("\n"));

  const flags = new Set();
  const commands = tools.map(({ tool, input }) => {
    const raw = ownText(tool === "Bash" ? input.command ?? "" : input.file_path ?? JSON.stringify(input), context);
    for (const [, host] of raw.matchAll(/https?:\/\/([^\s/"'`)$\\]+)/g)) {
      if (!host.startsWith("{")) flags.add(/^(?:127\.0\.0\.1|localhost)/.test(host) ? "other_local_port" : "other_host");
    }
    if (/\/Users\/(?![^\s"'`)]*\/tool-results\/)|(?:^|[\s"'=])~\/|\$HOME|\.t3\b|worktrees|(?<!data-)\bmarque\b/i.test(raw)) flags.add("local_files");
    return { tool, input: redact(raw) };
  });
  if (init && (init.mcp_servers?.length > 0 || init.tools?.some(t => !["Bash", "Read"].includes(t)))) flags.add("unexpected_tools");
  const usage = result?.usage ?? {};
  return {
    completed: result?.subtype === "success" && result.is_error !== true,
    model: init?.model ?? null,
    client: init?.claude_code_version ?? null,
    answer: result?.result === undefined ? null : redact(ownText(result.result, context)),
    commands,
    flags: [...flags],
    denied: result?.permission_denials?.length ?? 0,
    usage: {
      turns: result?.num_turns ?? null,
      input_tokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
      new_input_tokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      output_tokens: usage.output_tokens ?? 0,
      tool_result_chars: results.reduce((sum, b) => sum + resultText(b).length, 0),
      cost_usd: result?.total_cost_usd ?? null,
      duration_ms: result?.duration_ms ?? null,
    },
  };
}

/**
 * Whether the endpoint's path was in any tool output before the session first used it
 * in a command (or at all, when it never did). False means the agent's own filters
 * removed it, or it never opened a page that has it. Added after the run, from the raw
 * streams, to explain missing calls: see "Decided after the run" in the results.
 */
export function endpointReached(stream, endpoint) {
  for (const line of stream.split("\n")) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    for (const block of Array.isArray(row.message?.content) ? row.message.content : []) {
      if (block.type === "tool_result" && JSON.stringify(block.content).includes(endpoint)) return true;
      if (block.type === "tool_use" && JSON.stringify(block.input).includes(endpoint)) return false;
    }
  }
  return false;
}
