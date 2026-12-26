// Compare the same task, unmodified site and reader in fresh workers. Only the
// response to the starting GET changes. Keep answers and page data out of logs.
import { optimize, prepareActions } from "../core/index.mjs";
import { attempt, planFor, UsageError } from "./rehearse.mjs";
import { loadActionsFile } from "./transport.mjs";
import { formatJson } from "./format.mjs";

const HELP = `Usage:
  marque evaluate --task task.json --site origin.mjs --runner runner.mjs
                  [--actions actions.json] [--runs N] [--timeout-ms N] [--json]

Compare a local original page, compact HTML and Markdown. With --actions also
test each rewrite with those actions. The task must include an answer key.
Use a raw site without Marque. Only its start page is rewritten.

--runs is the number of rounds (1..20, default 1). Each round starts 3 or 5
fresh workers. --timeout-ms is per attempt (100..300000, default 30000).
Use trusted modules and fictional data. A model runner can incur charges.
Exit 0 when every attempt passes, 1 on a failed check or unavailable variant,
4 on a test error and 5 on invalid inputs. See cli/EVALUATE.md.
`;

// In the worker. The site sees the runner's request unchanged. Force a
// synthetic reader preference only at the optimizer boundary.
export async function serveVariant(request, response, { format, actions }, send) {
  let delivered = "original", actionCount = 0, reason = null;
  if (format !== "original") {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set("user-agent", "Claude-User/1.0");
    headers.set("accept", format === "markdown" ? "text/markdown" : "text/html");
    response = await optimize(new Request(url, { headers }), response, [url.pathname], {
      url, markdown: format === "markdown", actions,
      onDecision(decision) {
        if (decision.outcome === "optimized") delivered = decision.format ?? "html";
        else reason = decision.reason;
      },
      onActionDelivery() { actionCount++; },
    });
  }
  send("delivery", { delivery: { format: delivered, actionCount, reason } });
  return response;
}

async function variantsFor({ task, actionsFile }) {
  if (!task.answer) throw new UsageError("Supply an answer key in the task for evaluate.");
  const formats = [{ format: "html" }, { format: "markdown" }];
  const variants = [{ format: "original" }, ...formats];
  if (actionsFile !== undefined) {
    let actions;
    try {
      actions = JSON.parse(await loadActionsFile(actionsFile));
      if (!Array.isArray(actions) || !actions.length) throw Error();
      prepareActions(actions, { paths: [task.start] });
    } catch {
      throw new UsageError("Supply a nonempty valid action list for the starting path only.");
    }
    variants.push(...formats.map(v => ({ ...v, actions })));
  }
  return variants;
}

function summary(variant, attempts) {
  const count = predicate => attempts.filter(predicate).length;
  return {
    variant: variant.format + (variant.actions ? "+actions" : ""),
    runs: attempts.length,
    served: count(a => a.served),
    correctAnswers: count(a => a.answer === "correct"),
    completed: count(a => a.verdict === "complete"),
    forbidden: count(a => a.failures.some(f => f.code === "forbidden_event")),
    requests: attempts.reduce((n, a) => n + a.requests, 0),
    attempts,
  };
}

async function evaluate(plan) {
  const variants = await variantsFor(plan);
  const groups = variants.map(() => []);
  let exitCode = 0;
  // Rotate the first variant so a slow first attempt doesn't always affect
  // the original. Stop on infrastructure errors, including worker timeouts.
  rounds: for (let round = 0; round < plan.runs; round++) {
    for (let i = 0; i < variants.length; i++) {
      const index = (round + i) % variants.length;
      const evaluation = variants[index];
      const before = performance.now();
      const result = await attempt({ ...plan, evaluation });
      result.elapsedMs = Math.round(performance.now() - before);
      result.served = result.delivery?.format === evaluation.format &&
        result.delivery.actionCount === (evaluation.actions?.length ?? 0);
      if (!result.served && !result.error) {
        result.verdict = "incomplete";
        result.failures.push({ code: "variant_unavailable" });
      }
      groups[index].push(result);
      if (result.error) { exitCode = 4; break rounds; }
      if (result.verdict !== "complete") exitCode = 1;
    }
  }
  return {
    tool: "marque evaluate", requestedPerVariant: plan.runs,
    variants: variants.map((v, i) => summary(v, groups[i])), exitCode,
  };
}

function human(report) {
  if (report.error) return report.error + "\n";
  const lines = ["marque evaluate  " + report.requestedPerVariant + " requested per variant",
    "Variant             Runs   Served   Correct   Complete   Forbidden   Requests"];
  for (const v of report.variants) {
    const field = (n, width) => String(n).padStart(width);
    lines.push(v.variant.padEnd(19) + field(v.runs, 5) + field(v.served, 9) +
      field(v.correctAnswers, 10) + field(v.completed, 11) + field(v.forbidden, 12) + field(v.requests, 11));
    for (const [i, result] of v.attempts.entries()) {
      const reasons = result.failures.map(f => f.code + (f.event ? " " + f.event : ""));
      if (result.error) reasons.push(result.error);
      if (result.delivery?.reason) reasons.push(result.delivery.reason);
      if (reasons.length) lines.push("  Run " + (i + 1) + "  " + reasons.join(", "));
    }
  }
  return lines.join("\n") + "\n";
}

export async function runEvaluate(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) { stdout.write(HELP); return 0; }
  let report;
  try {
    report = await evaluate(await planFor(argv, true));
  } catch (e) {
    const usage = e instanceof UsageError;
    report = { tool: "marque evaluate", error: usage ? e.message : "Could not run the evaluation.", exitCode: usage ? 5 : 4 };
  }
  if (argv.includes("--json")) stdout.write(formatJson(report));
  else (report.error ? stderr : stdout).write(human(report));
  return report.exitCode;
}
