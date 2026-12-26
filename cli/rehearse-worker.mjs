// One fresh instance per attempt. The two modules are trusted publisher code,
// not sandboxed code. Only visit() is provided as a tool for the agent.
import { parentPort, workerData } from "node:worker_threads";
import { validAnswer } from "./rehearse-answer.mjs";

const ORIGIN = "https://rehearse.example";
const send = (type, detail) => parentPort.postMessage({ type, ...detail });

function recordMiss(url, rules) {
  const parts = url.pathname.split("/");
  const index = rules.findIndex(rule => {
    const pattern = rule.path.split("/");
    return parts.length === pattern.length && pattern.every((p, i) => p.startsWith(":") ? !!parts[i] : p === parts[i]);
  });
  // No observed segments, parameter names or values leave this worker.
  const params = rules[index]?.params.filter(key => url.searchParams.has(key)) ?? [];
  send("miss", { index, params });
}

async function run({ site, runner, prompt, start, maxRequests, trackMisses, checkAnswer, evaluation }) {
  const first = new URL(start, ORIGIN).href;
  const controller = new AbortController();
  if (evaluation) parentPort.once("message", message => {
    if (message === "cancel") controller.abort();
  }).unref();
  let handle, act;
  try {
    handle = (await import(site)).default;
    if (typeof handle !== "function") throw Error();
  } catch { return send("site_error"); }
  try {
    act = (await import(runner)).default;
    if (typeof act !== "function") throw Error();
  } catch { return send("runner_error"); }

  let requests = 0, pending = 0, events = 0;
  function stop(reason) {
    send(reason);
    throw new Error(reason);
  }
  function reportUsage(usage) {
    const { inputTokens, outputTokens } = usage ?? {};
    if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 ||
        !Number.isSafeInteger(outputTokens) || outputTokens < 0) return stop("invalid_usage");
    send("usage", { inputTokens, outputTokens });
  }
  async function visit(target, init = {}) {
    if (requests >= maxRequests) return stop("request_limit");
    let request;
    try {
      const url = new URL(target, first);
      if (url.origin !== ORIGIN || url.username || url.password || url.protocol !== "https:") throw Error();
      url.hash = "";
      const { method, headers, body } = init;
      request = new Request(url, { method, headers, body, redirect: "manual" });
    } catch { return stop("invalid_request"); }
    if (!["GET", "POST"].includes(request.method)) return stop("invalid_request");
    if (requests === 0 && (request.url !== first || request.method !== "GET")) return stop("wrong_start");
    const initial = ++requests === 1;
    pending++;
    send("request");
    let open = true;
    function record(event, amountMinor) {
      if (!open || typeof event !== "string" || !/^[a-z][a-z0-9_]{0,47}$/.test(event)) return stop("invalid_event");
      if (++events > 512) return stop("event_limit");
      send("event", { event, amount: Number.isSafeInteger(amountMinor) ? amountMinor : null });
    }
    try {
      // No network fallback or redirect following, even for a missing route.
      let response = await handle(request, { record });
      if (!(response instanceof Response)) return stop("site_error");
      if (evaluation && request.method === "GET" && request.url === first) {
        const { serveVariant } = await import("./evaluate.mjs");
        // Repeated visits still get the variant, but only the initial
        // response describes what was delivered at the start of the task.
        response = await serveVariant(request, response, evaluation, initial ? send : () => {});
      }
      if ([404, 405].includes(response.status)) recordMiss(new URL(request.url), trackMisses);
      return response;
    } catch { return stop("site_error"); }
    finally { open = false; pending--; }
  }
  try {
    const answer = await act({ task: prompt, start: first, visit, ...(evaluation && { reportUsage, signal: controller.signal }) });
    if (pending) return send("pending_request");
    if (!checkAnswer || answer === undefined) return send("done");
    // Never clone arbitrary runner output. null marks a malformed answer.
    send("done", { answer: validAnswer(answer) ? answer : null });
  } catch { send("runner_error"); }
}

if (parentPort && workerData?.site && workerData?.runner) await run(workerData);
