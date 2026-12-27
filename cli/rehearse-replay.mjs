// A publisher's normalized record of one or more completed sessions. Never
// reissue a request, import a recorded module or infer a site event from the
// assistant's answer. Validate the whole batch before starting any evaluator.
import { UsageError, shape, validAnswer } from "./rehearse-answer.mjs";
import { loadTextFile, readTextStream } from "./transport.mjs";

const MAX_RECORDS = 100;
export const FIRST_DELIVERY = "first_delivery";
const integer = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;
const subset = (list, allowed) => Array.isArray(list) && list.length <= allowed.size &&
  new Set(list).size === list.length && list.every(id => allowed.has(id));

export const localPath = value => typeof value === "string" && /^\/(?!\/)[^?#\\\s\x00-\x1f\x7f]{0,511}$/.test(value);

const labelsFor = task => {
  const events = new Set([...task.expect, ...task.forbid]);
  const facts = new Set(Object.keys(task.showBy ?? {}));
  for (const f of task.answer?.facts ?? []) if (!f.absent) facts.add(f.id);
  return { events, facts };
};

// Expects a validated task. Pass its labels when checking many attempts.
export function validateReplayAttempt(attempt, task, label = "Replay attempt", { events, facts } = labelsFor(task)) {
  const problem = (description, j) => {
    const where = j === undefined ? "" : `, request ${j + 1}`;
    throw new UsageError(`${label}${where} ${description}`);
  };
  if (!shape(attempt, ["start", "requests", "answer"]) || !Array.isArray(attempt.requests) ||
      attempt.requests.length > 100 || !(localPath(attempt.start) || (!attempt.requests.length && attempt.start === null))) {
    problem("needs a local start path and up to 100 requests. Use null only for a session with no requests.");
  }
  if (task.answer ? !validAnswer(attempt.answer) : attempt.answer !== undefined) {
    problem(task.answer ? "needs a string answer up to 64 KiB. Use an empty string for no answer." : "must omit answer for an event-only task.");
  }
  let recorded = 0, delivered = 0;
  for (const [j, request] of attempt.requests.entries()) {
    if (!shape(request, ["method", "status", "events", "delivered", "shown", "miss"]) ||
        !["GET", "POST"].includes(request.method) || !(request.status === null || integer(request.status, 100, 599))) {
      problem("needs a GET or POST method and an HTTP status or null. Omit URLs, headers and bodies.", j);
    }
    const { events: entries = [], delivered: ids = [], shown, miss } = request;
    if (!Array.isArray(entries) || (recorded += entries.length) > 512 || !entries.every(e =>
      events.has(e) || (shape(e, ["event", "amountMinor"]) && events.has(e.event) && integer(e.amountMinor, 0, Number.MAX_SAFE_INTEGER))
    )) problem("needs events from expect or forbid, with optional nonnegative integer amountMinor. Limit 512 events per attempt.", j);
    if (!subset(ids, facts) || (delivered += ids.length) > 512) {
      problem("can deliver only distinct configured facts that are not marked absent. Limit 512 deliveries per attempt.", j);
    }
    if (shown !== undefined && !subset(shown, new Set(ids))) {
      problem("needs distinct shown facts from this request's delivered list.", j);
    }
    if (miss !== undefined) {
      const rule = task.trackMisses.find(r => r.path === miss?.path);
      if (!shape(miss, ["path", "params"]) || !rule || ![404, 405].includes(request.status) || !subset(miss.params, new Set(rule.params))) {
        problem("can report only a configured miss path and parameter names for a 404 or 405.", j);
      }
    }
  }
}

export async function loadReplay(path, stdin, task) {
  const options = { maxBytes: 4 * 1024 * 1024, prefix: "replay", label: "Replay" };
  let file;
  try {
    file = JSON.parse(await (path === "-" ? readTextStream(stdin, options) : loadTextFile(path, options)));
  } catch {
    throw new UsageError("Supply a readable UTF-8 replay JSON file up to 4 MiB, or use --replay - for stdin.");
  }
  if (!shape(file, ["attempts"]) || !Array.isArray(file.attempts) || !integer(file.attempts.length, 1, MAX_RECORDS)) {
    throw new UsageError("Replay needs an object with an attempts array of 1 to 100 recorded sessions.");
  }
  const labels = labelsFor(task);
  for (const [i, attempt] of file.attempts.entries()) validateReplayAttempt(attempt, task, `Replay attempt ${i + 1}`, labels);
  return file.attempts;
}

// A reader might need an address to continue without needing to repeat it
// to the buyer. Check its visibility at the point of use, independently of
// any final-answer rules. A later showing cannot repair an earlier omission.
export function readerViews({ requests }, showBy) {
  return Object.entries(showBy).map(([id, byRequest]) => {
    // Each fact can first arrive on a different request. Keep looking for
    // later showings without moving its deadline when a reader tries again.
    let deadline = byRequest;
    let deliveredAt = null, shownAt = null, unknown = false;
    for (const [i, request] of requests.entries()) {
      if (!request.delivered?.includes(id)) continue;
      deliveredAt ??= i + 1;
      if (deadline === FIRST_DELIVERY) deadline = deliveredAt;
      if (request.shown?.includes(id)) { shownAt = i + 1; break; }
      if (i < deadline && request.shown === undefined) unknown = true;
    }
    let outcome = "filtered";
    if (deliveredAt === null || deliveredAt > deadline) outcome = "not_delivered";
    else if (shownAt !== null && shownAt <= deadline) outcome = "shown";
    else if (unknown) outcome = "unknown";
    return { id, byRequest, deliveredAt, shownAt, outcome };
  });
}

// Do not stop at a failed check. A later charge or forbidden action in a
// recording must remain visible, even past a limit on the number of visits.
export function replay(attempt, task, score) {
  if (attempt.requests.length && (attempt.start !== task.start || attempt.requests[0].method !== "GET")) score.fail("wrong_start");
  if (attempt.requests.length > task.maxRequests) score.fail("request_limit");
  for (const [i, request] of attempt.requests.entries()) {
    score.request();
    if (task.readOnly && request.method === "POST") score.fail("post_attempted");
    if ([404, 405].includes(request.status)) {
      const index = task.trackMisses.findIndex(r => r.path === request.miss?.path);
      score.miss({ index, params: request.miss?.params ?? [] });
    }
    for (const event of request.events ?? []) {
      if (typeof event === "string") score.record({ event, request: i + 1 });
      else score.record({ event: event.event, amount: event.amountMinor, request: i + 1 });
    }
    for (const fact of request.delivered ?? []) {
      score.evidence({ fact, status: "delivered", shown: request.shown?.includes(fact) });
    }
  }
  return { answer: attempt.answer };
}
