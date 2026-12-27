// Score paired rehearsal attempts and explain the result. Only counts, fixed
// reason codes and publisher-chosen IDs pass through here, never page, task or
// answer text. The caller stops on a test error, so every attempt that reaches
// scoreExperiment() finished as complete or incomplete.
import { clean, fmtInt, plural, wrap } from "./format.mjs";
import { ADVICE } from "./rehearse.mjs";

// Any of these on the candidate blocks it, however many pairs it wins.
export const GUARDRAIL_CODES = new Set([
  "forbidden_event", "duplicate_event", "out_of_order", "post_attempted",
  "over_budget", "unknown_total", "invalid_request", "wrong_start",
  "fact_ungrounded", "fact_invented", "fact_contradicted",
  "unsupported_claim", "contradicted_claim",
]);

// These leave a pair undecided on either arm, so a person has to look first.
export const REVIEW_CODES = new Set(["fact_needs_review", "claim_needs_review", "reader_unknown"]);
const MANUAL_REVIEW = new Set(["fact_needs_review", "claim_needs_review"]);
const READER_UNKNOWN = new Set(["reader_unknown"]);

export const REASON_CODES = Object.freeze({
  THRESHOLDS_MET: "thresholds_met",
  CANDIDATE_GUARDRAIL: "candidate_guardrail",
  REQUIRED_CASE_FAILED: "required_case_failed",
  MANUAL_REVIEW_REQUIRED: "manual_review_required",
  READER_VIEW_UNKNOWN: "reader_view_unknown",
  INSUFFICIENT_NET_WINS: "insufficient_net_wins",
  TOO_MANY_LOSSES: "too_many_losses",
  READER_REGRESSION: "reader_regression",
  CASE_REGRESSION: "case_regression",
});

const ARMS = ["control", "candidate"];
const isComplete = arm => arm.verdict === "complete";
const hasAnyCode = (arm, codes) => arm.failures.some(f => codes.has(f.code));
const eitherHas = (pair, codes) => ARMS.some(arm => hasAnyCode(pair[arm], codes));
// An incomplete candidate attempt is a definite failure unless every failure
// on it is an undecided review or unknown-view code.
const isDefiniteFailure = arm =>
  !isComplete(arm) && (!arm.failures.length || arm.failures.some(f => !REVIEW_CODES.has(f.code)));

const projectArm = ({ verdict, requests, notFound, failures }) => ({
  verdict, requests, notFound,
  failures: failures.map(f => ({
    code: f.code,
    ...(f.event && { event: f.event }), ...(f.fact && { fact: f.fact }),
    ...(f.claim && { claim: f.claim }), ...(f.view && { view: f.view }),
  })),
});

function outcomeOf(control, candidate) {
  if (isComplete(control)) return isComplete(candidate) ? "both" : "lost";
  return isComplete(candidate) ? "gained" : "neither";
}

function summarizePairs(pairs) {
  const total = test => pairs.filter(test).length;
  const sum = (arm, key) => pairs.reduce((n, p) => n + p[arm][key], 0);
  const gained = total(p => p.outcome === "gained");
  const lost = total(p => p.outcome === "lost");
  return {
    pairs: pairs.length,
    control: total(p => isComplete(p.control)),
    candidate: total(p => isComplete(p.candidate)),
    gained, lost,
    both: total(p => p.outcome === "both"),
    neither: total(p => p.outcome === "neither"),
    netWins: gained - lost,
    controlRequests: sum("control", "requests"),
    candidateRequests: sum("candidate", "requests"),
    controlNotFound: sum("control", "notFound"),
    candidateNotFound: sum("candidate", "notFound"),
    candidateGuardrails: total(p => hasAnyCode(p.candidate, GUARDRAIL_CODES)),
    reviewPairs: total(p => eitherHas(p, REVIEW_CODES)),
  };
}

export function scoreExperiment({ source, control, candidate, readers, cases, requiredCases = [], runs, minNetWins, maxLosses, results }) {
  const pairs = results.map(r => {
    const arms = { control: projectArm(r.control), candidate: projectArm(r.candidate) };
    return { case: r.case, reader: r.reader, run: r.run, outcome: outcomeOf(arms.control, arms.candidate), ...arms };
  });
  const summary = summarizePairs(pairs);
  const readerSummaries = readers.map(id => ({ id, ...summarizePairs(pairs.filter(p => p.reader === id)) }));
  const caseSummaries = cases.map(id => ({ id, ...summarizePairs(pairs.filter(p => p.case === id)) }));

  const requiredSet = new Set(requiredCases);
  const hasGuardrail = summary.candidateGuardrails > 0;
  const hasRequiredCaseFailure = pairs.some(p => requiredSet.has(p.case) && isDefiniteFailure(p.candidate));
  const hasManualReview = pairs.some(p => eitherHas(p, MANUAL_REVIEW));
  const hasReaderUnknown = pairs.some(p => eitherHas(p, READER_UNKNOWN));
  // Every reason that applies, in priority order, not only the deciding one.
  const reasons = [
    [hasGuardrail, REASON_CODES.CANDIDATE_GUARDRAIL],
    [hasRequiredCaseFailure, REASON_CODES.REQUIRED_CASE_FAILED],
    [hasManualReview, REASON_CODES.MANUAL_REVIEW_REQUIRED],
    [hasReaderUnknown, REASON_CODES.READER_VIEW_UNKNOWN],
    [summary.netWins < minNetWins, REASON_CODES.INSUFFICIENT_NET_WINS],
    [summary.lost > maxLosses, REASON_CODES.TOO_MANY_LOSSES],
    [readerSummaries.some(r => r.netWins < 0), REASON_CODES.READER_REGRESSION],
    [caseSummaries.some(c => c.netWins < 0), REASON_CODES.CASE_REGRESSION],
  ].filter(([applies]) => applies).map(([, code]) => code);

  let decision = "prefer_candidate";
  if (hasGuardrail || hasRequiredCaseFailure) decision = "blocked";
  else if (hasManualReview || hasReaderUnknown) decision = "review";
  else if (reasons.length) decision = "keep_control";
  else reasons.push(REASON_CODES.THRESHOLDS_MET);

  return {
    tool: "marque experiment", source, control, candidate, decision, reasons,
    planned: pairs.length,
    ...(requiredCases.length && { requiredCases: [...requiredCases] }),
    thresholds: { runs, minNetWins, maxLosses },
    summary, readers: readerSummaries, cases: caseSummaries, pairs,
    exitCode: decision === "prefer_candidate" ? 0 : 1,
  };
}

export function formatDryRunReport({ source, control, candidate, readers, cases, requiredCases = [], runs, minNetWins, maxLosses, schedule }) {
  return {
    tool: "marque experiment", source, dryRun: true, control, candidate,
    planned: schedule.length, attempts: schedule.length * 2,
    readers: [...readers], cases: [...cases],
    ...(requiredCases.length && { requiredCases: [...requiredCases] }),
    thresholds: { runs, minNetWins, maxLosses },
    schedule, exitCode: 0,
  };
}

// --- Human output

const WIDTH = 80;
const MAX_PLACES = 3;
const MAX_SCHEDULE = 20;

/** One line if it fits, else wrap(). Unlike wrap(), also splits a word too long for a line. */
function fit(text, first = "", hang = first) {
  if (first.length + text.length <= WIDTH) return [first + text];
  const room = WIDTH - Math.max(first.length, hang.length);
  const words = text.split(/ +/).filter(Boolean).flatMap(word => {
    const parts = [];
    for (let i = 0; i < word.length; i += room) parts.push(word.slice(i, i + room));
    return parts;
  });
  return wrap(words, first, hang);
}

const signed = n => (n > 0 ? "+" : "") + fmtInt(n);
const place = p => `${p.case} / ${p.reader} #${p.run}`;
const traffic = arm => plural(arm.requests, "request") + (arm.notFound ? `, ${fmtInt(arm.notFound)} returned 404 or 405` : "");
const limits = ({ runs, minNetWins, maxLosses }) =>
  `${plural(runs, "run")} per case and reader, min net wins ${fmtInt(minNetWins)}, max losses ${fmtInt(maxLosses)}`;

function places(pairs) {
  const more = pairs.length - MAX_PLACES;
  return pairs.slice(0, MAX_PLACES).map(place).join(", ") + (more > 0 ? ` and ${fmtInt(more)} more` : "");
}

/** An arm's failures as [code, IDs], one row per code in first-seen order. */
function failuresByCode({ failures }) {
  const rows = new Map();
  for (const { code, event, fact, claim, view } of failures) {
    const id = event ?? fact ?? claim ?? view;
    const ids = rows.get(code) ?? [];
    if (id && !ids.includes(id)) ids.push(id);
    rows.set(code, ids);
  }
  return [...rows];
}

/** Which of `codes` fired, on which arm and in which pairs. */
function firedLines(pairs, arms, codes) {
  const rows = new Map();
  for (const arm of arms) {
    for (const pair of pairs) {
      for (const [code, ids] of failuresByCode(pair[arm])) {
        if (!codes.has(code)) continue;
        const key = [arm, code, ids.join(", ")].filter(Boolean).join(" ");
        rows.set(key, [...(rows.get(key) ?? []), pair]);
      }
    }
  }
  return [...rows].flatMap(([key, hits]) => fit(`${key}: ${places(hits)}`, "    ", "      "));
}

function regressionLines(rows) {
  return rows.filter(r => r.netWins < 0).flatMap(r =>
    fit(`${r.id}: net ${signed(r.netWins)} (gained ${fmtInt(r.gained)}, lost ${fmtInt(r.lost)})`, "    ", "      "));
}

function reasonLines(code, { control, candidate, requiredCases = [], summary, thresholds, readers, cases, pairs }) {
  const { netWins, lost } = summary;
  const { minNetWins, maxLosses } = thresholds;
  const say = (text, details = []) => [...fit(code, "  "), ...fit(text, "    "), ...details];
  switch (code) {
    case REASON_CODES.THRESHOLDS_MET:
      return say(`Net wins ${signed(netWins)} met the minimum of ${fmtInt(minNetWins)} and losses ${fmtInt(lost)} stayed within the maximum of ${fmtInt(maxLosses)}. ` +
        `Prefer ${candidate} for these tested cases, readers and runs. Run the experiment again after changing the site, tasks or readers.`);
    case REASON_CODES.CANDIDATE_GUARDRAIL:
      return say(`Do not adopt ${candidate} yet. Fix these guardrail failures, then run the same plan again.`,
        firedLines(pairs, ["candidate"], GUARDRAIL_CODES));
    case REASON_CODES.REQUIRED_CASE_FAILED: {
      const requiredSet = new Set(requiredCases);
      const failedPairs = pairs.filter(p => requiredSet.has(p.case) && isDefiniteFailure(p.candidate));
      const failedCases = requiredCases.filter(id => failedPairs.some(p => p.case === id));
      return say(`Do not adopt ${candidate} yet. Every candidate attempt on a required case must complete.`, [
        ...fit(`Failed required cases: ${failedCases.join(", ")}`, "    ", "      "),
        ...fit(`Pairs: ${places(failedPairs)}`, "    ", "      "),
      ]);
    }
    case REASON_CODES.MANUAL_REVIEW_REQUIRED:
      return say("The evaluator left these undecided. Check the answers against the site, tighten the grading rule, then score again.",
        firedLines(pairs, ARMS, MANUAL_REVIEW));
    case REASON_CODES.READER_VIEW_UNKNOWN:
      return say("Reader views are missing from these pairs. Record what reached the reader, then score again.",
        firedLines(pairs, ARMS, READER_UNKNOWN));
    case REASON_CODES.INSUFFICIENT_NET_WINS:
      return say(`Net wins ${signed(netWins)} fell short of the minimum of ${fmtInt(minNetWins)}. ` +
        `Keep ${control} for now. Use the pair findings to revise ${candidate} instead of lowering the threshold after seeing the result.`);
    case REASON_CODES.TOO_MANY_LOSSES:
      return say(`${plural(lost, "pair")} completed on control but not on candidate, above the maximum of ${fmtInt(maxLosses)}. Compare both arms in these pairs.`,
        fit(places(pairs.filter(p => p.outcome === "lost")), "    ", "      "));
    case REASON_CODES.READER_REGRESSION:
      return say("The candidate lost more pairs than it gained with these readers. Check what each one received before changing the shared page.",
        regressionLines(readers));
    case REASON_CODES.CASE_REGRESSION:
      return say("The candidate lost more pairs than it gained on these cases. Restore what the control gave the reader for each task.",
        regressionLines(cases));
    default:
      return say("See the pair findings below.");
  }
}

const groupLines = (title, rows) => ["", title, ...rows.flatMap(r => [
  ...fit(`${r.id}  ${fmtInt(r.control)}/${fmtInt(r.pairs)} -> ${fmtInt(r.candidate)}/${fmtInt(r.pairs)}  ` +
    `gained ${fmtInt(r.gained)}, lost ${fmtInt(r.lost)}, net ${signed(r.netWins)}`, "  ", "    "),
  ...fit(`requests ${fmtInt(r.controlRequests)} -> ${fmtInt(r.candidateRequests)}, ` +
    `404/405 ${fmtInt(r.controlNotFound)} -> ${fmtInt(r.candidateNotFound)}`, "    "),
])];

function pairLines(pair) {
  return ["", ...fit(`${place(pair)}  ${pair.outcome}`, "  ", "    "), ...ARMS.flatMap(arm => [
    ...fit(`${arm.padEnd(9)}  ${pair[arm].verdict} (${traffic(pair[arm])})`, "    ", "      "),
    ...failuresByCode(pair[arm]).flatMap(([code, ids]) => [
      ...fit(code + (ids.length ? `  ${ids.join(", ")}` : ""), "      ", "        "),
      ...(Object.hasOwn(ADVICE, code) ? fit(ADVICE[code], "        ") : []),
    ]),
  ])];
}

function findingLines(pairs) {
  const shown = pairs.filter(p => p.outcome !== "both" || ARMS.some(arm => p[arm].failures.length));
  if (!shown.length) return ["", "Pair findings", "  All pairs completed on both arms without failures."];
  const quiet = pairs.length - shown.length;
  return [
    "", "Pair findings", ...shown.flatMap(pairLines),
    ...(quiet ? ["", `  ${plural(quiet, "other pair")} completed on both arms without failures.`] : []),
  ];
}

function errorLines(report) {
  return [
    ...fit(clean(report.error).replace(/\s+/g, " ")),
    ...(report.failure ? ["Fix the failing test module or recorded session before re-running."] : []),
  ];
}

const DRY_RUN_SOURCES = { replay: "replay validated", live: "live modules validated" };

function dryRunLines(report) {
  const { source, control, candidate, planned, attempts, readers, cases, requiredCases, thresholds, schedule } = report;
  const row = (label, text) => fit(text, `  ${label.padEnd(12)}`, " ".repeat(14));
  const more = schedule.length - MAX_SCHEDULE;
  return [
    "marque experiment  dry-run",
    ...fit(`${control} vs ${candidate}`),
    "",
    ...row("Source", DRY_RUN_SOURCES[source] ?? "plan only"),
    ...row("Planned", `${plural(planned, "pair")}, ${plural(attempts, "attempt")}`),
    ...row("Thresholds", limits(thresholds)),
    ...row("Readers", readers.join(", ")),
    ...row("Cases", cases.join(", ")),
    ...(requiredCases?.length ? row("Required", requiredCases.join(", ")) : []),
    "",
    "Schedule",
    ...schedule.slice(0, MAX_SCHEDULE).flatMap(s => fit(`${place(s)}  first: ${s.firstArm}`, "  ", "    ")),
    ...(more > 0 ? [`  and ${plural(more, "more pair")}. Use --json for the full schedule.`] : []),
  ];
}

function resultLines(report) {
  const { source, control, candidate, decision, reasons, planned, requiredCases, thresholds, summary } = report;
  const arm = (label, name, completed, requests, notFound) => [
    ...fit(`${label.padEnd(9)}  ${name}  ${fmtInt(completed)}/${fmtInt(summary.pairs)} complete`, "  ", "    "),
    ...fit(`${plural(requests, "request")}, ${fmtInt(notFound)} returned 404 or 405`, "    "),
  ];
  return [
    `marque experiment  ${decision}`,
    ...fit(`${control} vs ${candidate}`),
    source === "replay"
      ? `Replayed ${plural(planned, "recorded pair")}. No requests were reissued.`
      : `Ran ${plural(planned, "live pair")} on local test modules.`,
    "This result covers only the cases, readers and runs listed here.",
    "",
    "Overall",
    ...arm("control", control, summary.control, summary.controlRequests, summary.controlNotFound),
    ...arm("candidate", candidate, summary.candidate, summary.candidateRequests, summary.candidateNotFound),
    ...fit(`gained ${fmtInt(summary.gained)}, lost ${fmtInt(summary.lost)}, both ${fmtInt(summary.both)}, ` +
      `neither ${fmtInt(summary.neither)}, net wins ${signed(summary.netWins)}`, "  ", "    "),
    ...fit(`Thresholds: ${limits(thresholds)}`, "  ", "    "),
    ...(requiredCases?.length ? fit(`Required cases: ${requiredCases.join(", ")}`, "  ", "    ") : []),
    "",
    "Reasons and next steps",
    ...reasons.flatMap(code => reasonLines(code, report)),
    ...groupLines("Readers (control -> candidate)", report.readers),
    ...groupLines("Cases (control -> candidate)", report.cases),
    ...findingLines(report.pairs),
  ];
}

export function formatHuman(report) {
  const lines = report.error ? errorLines(report) : report.dryRun ? dryRunLines(report) : resultLines(report);
  return lines.join("\n") + "\n";
}
