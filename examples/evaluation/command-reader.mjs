// Opt-in example for fictional fixtures. One fresh command per decision. Only
// the public task and pages seen so far go to the reader. It may request a
// local GET or return an answer. No answer key, event labels or variant ID.
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

function invoke(command, input, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // On Linux give the adapter and its model CLI a separate process group.
    // Killing the adapter alone would leave a nested provider call running.
    const group = process.platform !== "win32";
    const child = spawn(command, [], { detached: group, stdio: ["pipe", "pipe", "ignore"] });
    const chunks = [];
    let size = 0, stopped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      if (child.pid) {
        try {
          if (group) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch { /* process already exited */ }
      }
      reject(Error("Reader command failed"));
    }
    const timer = setTimeout(stop, 45_000);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("data", bytes => {
      size += bytes.length;
      if (size > 65536) return stop();
      chunks.push(bytes);
    });
    child.on("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (code !== 0) return reject(Error("Reader command failed"));
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(input);
  });
}

export default async function read({ task, start, visit, reportUsage, signal }) {
  const command = process.env.MARQUE_READER;
  if (!command || !isAbsolute(command)) throw Error("Set MARQUE_READER to a trusted executable path");
  const pages = [];
  let target = start;
  while (true) {
    const response = await visit(target);
    pages.push({ url: target, status: response.status, type: response.headers.get("content-type"),
      body: (await response.text()).slice(0, 16_000) });
    const input = JSON.stringify({ task, pages });
    if (Buffer.byteLength(input) > 128 * 1024) throw Error("Reader input limit");
    const output = await invoke(command, input, signal);
    let decision;
    try { decision = JSON.parse(output); } catch { return null; }
    const { get, answer, usage } = decision ?? {};
    if (usage !== undefined) reportUsage?.(usage);
    if (get === undefined) return answer;
    if (typeof get !== "string" || answer !== undefined || get.length > 2048) return null;
    try { target = new URL(get, target).href; } catch { return null; }
  }
}
