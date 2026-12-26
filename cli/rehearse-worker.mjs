// One fresh instance per attempt, and another to evaluate its answer. All
// modules are trusted publisher code, not sandboxed code. Only visit() is
// provided as a tool for the agent. The run instance never holds the rubric.
import { parentPort, workerData } from "node:worker_threads";
import { NAME, evaluateOffline, validAnswer, validVerdict } from "./rehearse-answer.mjs";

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

async function run({ site, runner, prompt, start, maxRequests, trackMisses, collectAnswer, readOnly }) {
  const first = new URL(start, ORIGIN).href;
  let handle, act;
  try {
    handle = (await import(site)).default;
    if (typeof handle !== "function") throw Error();
  } catch { return send("site_error"); }
  try {
    act = (await import(runner)).default;
    if (typeof act !== "function") throw Error();
  } catch { return send("runner_error"); }

  let requests = 0, pending = 0, events = 0, evidence = 0;
  function stop(reason) {
    send(reason);
    throw new Error(reason);
  }
  async function visit(target, init = {}) {
    // On a research task still identify a POST at the limit, even though the
    // site won't receive it. Other tasks keep their usual limit precedence.
    if (!readOnly && requests >= maxRequests) return stop("request_limit");
    let request;
    try {
      const url = new URL(target, first);
      if (url.origin !== ORIGIN || url.username || url.password || url.protocol !== "https:") throw Error();
      url.hash = "";
      const { method, headers, body } = init;
      request = new Request(url, { method, headers, body, redirect: "manual" });
    } catch { return stop("invalid_request"); }
    if (!["GET", "POST"].includes(request.method)) return stop("invalid_request");
    if (readOnly && request.method === "POST") return stop("post_attempted");
    if (requests >= maxRequests) return stop("request_limit");
    if (requests === 0 && (request.url !== first || request.method !== "GET")) return stop("wrong_start");
    const ordinal = ++requests;
    pending++;
    send("request");
    let open = true;
    function record(event, amountMinor) {
      if (!open || typeof event !== "string" || !NAME.test(event)) return stop("invalid_event");
      if (++events > 512) return stop("event_limit");
      send("event", { event, request: ordinal, amount: Number.isSafeInteger(amountMinor) ? amountMinor : null });
    }
    const report = status => fact => {
      if (!open || typeof fact !== "string" || !NAME.test(fact)) return stop("invalid_evidence");
      if (++evidence > 512) return stop("evidence_limit");
      send("evidence", { fact, status });
    };
    try {
      // No network fallback or redirect following, even for a missing route.
      const response = await handle(request, { record, deliver: report("delivered"), markAbsent: report("absent") });
      if (!(response instanceof Response)) return stop("site_error");
      if ([404, 405].includes(response.status)) recordMiss(new URL(request.url), trackMisses);
      return response;
    } catch { return stop("site_error"); }
    finally { open = false; pending--; }
  }
  try {
    const answer = await act({ task: prompt, start: first, visit });
    if (pending) send("pending_request");
    else if (!collectAnswer) send("done");
    else if (validAnswer(answer)) send("done", { answer });
    else send("invalid_answer");
  } catch { send("runner_error"); }
}

// Without a custom evaluator, the built-in phrase rules run here too, so that
// the parent can stop either one at the deadline.
async function evaluate({ evaluator, input }) {
  try {
    const judge = evaluator ? (await import(evaluator)).default : ({ answer, ...rubric }) => evaluateOffline(answer, rubric);
    if (typeof judge !== "function") throw Error();
    const verdict = await judge(structuredClone(input));
    if (!validVerdict(verdict, input)) throw Error();
    send("verdict", { verdict }); // throws if a value cannot be cloned
  } catch { send("evaluator_error"); }
}

// No top-level await. If trusted code never settles, Node would print a warning
// with this file's path to the parent's stderr. The worker just exits instead.
if (parentPort && workerData?.mode === "run") void run(workerData);
if (parentPort && workerData?.mode === "evaluate") void evaluate(workerData);
