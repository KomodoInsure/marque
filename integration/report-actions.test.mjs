// Tests for how `marque report` (cli/report.mjs) summarizes marque.action.v1
// events: apart from reader events and agent observations, whose numbers they
// never change and whose text they only qualify, and as plain counts, bounded and without a trace of
// rejected input. Offline; temp files live under os.tmpdir() and are removed in
// after().
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ACTION_EVENT_OUTCOMES, ACTION_EVENT_SCHEMA, ACTION_EVENT_STAGES, READER_FAMILIES,
  createActionEvent, createAgentObservationEvent, createEvent, serializeAnalyticsEvent,
} from "../analytics/schema.mjs";
import { runCli } from "../cli/check.mjs";
import { DEFAULT_LIMITS, aggregateStream, createReportAggregator, formatReportHuman, formatReportJson, runReport } from "../cli/report.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHECK = join(ROOT, "cli", "check.mjs");
const REPORT = join(ROOT, "cli", "report.mjs");

const TS = "2026-12-01T09:00:00Z";
const HEADING = "Action events (marque.action.v1, separate from reader totals)";
const OBSERVATION_HEADING = "Agent observations (marque.agent_observation.v1, separate from historical reader totals)";
const SCOPE = "\nScope: recognized assistant GETs on configured pages only, not site-wide analytics.\n";
const MIXED_SCOPE = "\nScope (reader totals above): recognized assistant GETs on configured pages only, not site-wide analytics.\n";
const [CHATGPT, CLAUDE, PERPLEXITY] = READER_FAMILIES;

const READER_KEYS = ["totals", "byPage", "byFamily", "byPageFamily", "byFormat", "byRegion", "byScopeFormatRegion", "readerAgentSignals"];
const ACTION_TABLES = ["byAction", "byPage", "byActionPage", "byFormat", "byReader", "byStage"];
const ACTION_INPUT_KEYS = ["actionEvents", "actionsTruncated", "overflowActionEvents", "actionPagesTruncated", "actionOverflowPageEvents"];

// Every key of a report without action events, in order.
const LEGACY_KEYS = [
  "tool", "schemaVersion", "eventSchema", "environment", "scope", "compactShareFormula", "latencyPercentileMethod", "input", "timeSpan",
  ...READER_KEYS, "agentObservations",
];
const LEGACY_INPUT_KEYS = [
  "bytesRead", "lines", "blankLines", "oversizedLines", "truncated", "truncatedReason", "invalidLines", "validEvents", "countedEvents",
  "readerEvents", "agentObservationEvents", "agentEnrichedReaderEvents", "baseV1Events", "extendedV1Events", "agentObservationMetricsEvents",
  "metricsCoverage", "agentObservationMetricsCoverage", "excludedByEnvironment", "environments", "pagesTruncated", "overflowPageEvents",
  "regionsTruncated", "overflowRegionEvents", "agentObservationPagesTruncated", "agentObservationOverflowPageEvents",
  "agentObservationRegionsTruncated", "agentObservationOverflowRegionEvents",
];

const reader = (over = {}) =>
  createEvent({
    ts: TS,
    adapter: "cloudflare",
    page: "/products",
    reader: CLAUDE,
    result: "compact",
    reason: "optimized",
    htmlBytesBefore: 1000,
    htmlBytesAfter: 400,
    ...over,
  });

const GPTBOT = { family: "GPTBot", kind: "training", verification: "claimed", prefersMarkdown: false };
const observed = (over = {}) =>
  createAgentObservationEvent({
    ts: TS,
    adapter: "vercel",
    page: "/pricing",
    agent: GPTBOT,
    result: "original",
    reason: "crawler_not_eligible",
    format: "html",
    htmlBytesBefore: 700,
    htmlBytesAfter: 700,
    ...over,
  });

/** An action event as a plain object. Only its own stage has a format or an outcome. */
const action = (stage, over = {}) => ({
  schema: ACTION_EVENT_SCHEMA,
  ts: TS,
  environment: "production",
  adapter: "vercel",
  page: "/products",
  action: "check_stock",
  stage,
  reader: null,
  format: stage === "exposure" ? "html" : null,
  outcome: stage === "outcome" ? "success" : null,
  ...over,
});

/** One valid line. Throws on an event the contract rejects, so no test passes on a bad fixture. */
function line(event) {
  const text = serializeAnalyticsEvent(event);
  assert.notEqual(text, null, `fixture is a valid event: ${JSON.stringify(event)}`);
  return text;
}

const aggregateLines = (lines, options) => aggregateStream([lines.map(l => `${l}\n`).join("")], options);
const aggregate = (events, options) => aggregateLines(events.map(line), options);

/** In-process CLI run. */
async function report(argv, { stdin, entry = runReport } = {}) {
  let out = "";
  let err = "";
  const io = { stdin, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } };
  const code = await entry(argv, io);
  return { code, out, err };
}

function node(args, input = "") {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", input, timeout: 20_000 });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The cells of one human table. */
function cells(human, title) {
  const lines = human.split("\n");
  const start = lines.indexOf(title);
  assert.notEqual(start, -1, title);
  return lines.slice(start + 1, lines.indexOf("", start)).map(l => l.trim().split(/ {2,}/));
}

const pick = (source, keys) => Object.fromEntries(keys.map(key => [key, source[key]]));

/** Formats are counted for exposure events and nothing else, in the totals and in every row. */
function assertExposureFormats({ totals, ...actions }) {
  const sum = counts => Object.values(counts).reduce((a, b) => a + b, 0);
  for (const bucket of [totals, ...ACTION_TABLES.flatMap(table => actions[table])]) {
    assert.deepEqual(Object.keys(bucket.formats), ["html", "markdown"]);
    assert.equal(sum(bucket.formats), bucket.stages.exposure);
  }
  assert.equal(actions.byFormat.reduce((n, x) => n + x.events, 0), totals.stages.exposure);
  for (const row of actions.byFormat) assert.deepEqual([row.events, totals.formats[row.format]], [row.stages.exposure, row.events]);
}

/** The report has no trace of action events. */
function assertLegacyShape(r) {
  assert.deepEqual(Object.keys(r), LEGACY_KEYS);
  assert.deepEqual(Object.keys(r.input), LEGACY_INPUT_KEYS);
  assert.doesNotMatch(formatReportJson(r), /action/i);
  assert.doesNotMatch(formatReportHuman(r), /action/i);
}

// All four shapes of marque.response.v1, and both of marque.agent_observation.v1.
const READERS = [
  reader(),
  reader({ reader: CHATGPT, result: "original", reason: "no_change", processingUs: 900, region: "iad1", format: "html" }),
  reader({ page: "/pricing", agent: { family: CLAUDE, kind: "reader", verification: "claimed", prefersMarkdown: true }, format: "markdown" }),
  reader({ agent: { family: CLAUDE, kind: "reader", verification: "verified", prefersMarkdown: false }, format: "html", processingUs: 1100, region: "sfo1" }),
  reader({ result: "error", reason: "upstream_5xx" }),
];
const OBSERVATIONS = [observed(), observed({ page: "/products", processingUs: 300, region: "iad1" })];

// All stages, outcomes and formats, every reader and none.
const ACTIONS = [
  action("exposure", { reader: CLAUDE, ts: "2026-12-01T08:00:00Z" }),
  action("exposure", { reader: CHATGPT, format: "markdown" }),
  action("exposure", { action: "check_availability", page: "/pricing", reader: PERPLEXITY, format: "markdown" }),
  action("invocation", { reader: CLAUDE }),
  action("invocation", { page: "/pricing" }),
  action("outcome", { reader: CLAUDE }),
  action("outcome", { outcome: "unavailable" }),
  action("outcome", { action: "check_availability", page: "/pricing", reader: CHATGPT, outcome: "invalid" }),
  action("outcome", { action: "check_availability", page: "/pricing", reader: CHATGPT, outcome: "error" }),
  action("conversion", { ts: "2026-12-01T10:00:00Z" }),
];

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "marque-report-actions-test-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("logs without counted action events", () => {
  const title = "marque report (environment: production)";
  const timestamps = "  timestamps       2026-12-01T09:00:00Z";
  const nothing = [
    "  compact          0",
    "  original         0",
    "  errors           0 (separate, not in share)",
    "  share            n/a = compact / (compact + original)",
    "  decoded bytes    n/a, 0 measured, 0 unmeasured",
    "",
  ];
  const oneReader = [
    "  compact          1",
    "  original         0",
    "  errors           0 (separate, not in share)",
    "  share            100.00% = compact / (compact + original)",
    "  decoded bytes    1,000 -> 400 (60% saved), 1 measured, 0 unmeasured",
    "",
    "By family",
    "  family       compact  original  errors    share",
    "  Claude-User        1         0       0  100.00%",
    "",
    "By page and family",
    "  page       family       compact  original  errors    share  decoded bytes  top reasons",
    "  /products  Claude-User        1         0       0  100.00%   1,000 -> 400  -",
    "",
  ];
  const notes = [
    "Scope: recognized assistant GETs on configured pages only, not site-wide analytics.",
    "The assistant family comes from the User-Agent, an unverified hint.",
    "Decoded bytes: UTF-8 size of the original HTML -> what was served (HTML or Markdown), not wire bytes.",
    "",
  ];
  const oneObservation = [
    OBSERVATION_HEADING,
    "  observed         1",
    "  compact          0",
    "  original         1",
    "  errors           0 (separate, not in share)",
    "  share            0.00% = compact / (compact + original)",
    "  prefers md       requested 0, not requested 1",
    "  verification     verified 0, claimed 1, unknown 0",
    "  formats          html 1, markdown 0, unreported 0",
    "  decoded bytes    700 -> 700 (0% saved), 1 measured, 0 unmeasured",
    "",
    "Observed by agent",
    "  family  kind      verification  prefers md  compact  original  errors",
    "  GPTBot  training  claimed                0        0         1       0",
    "",
    "Observed by page",
    "  page      compact  original  errors  decoded bytes  top reasons",
    "  /pricing        0         1       0     700 -> 700  crawler_not_eligible 1",
    "",
    "Observed reasons",
    "  original    crawler_not_eligible 1",
    "",
    "Agent observations are other agents and Markdown requests, never part of the historical reader totals.",
    "Verification: verified is an identity confirmed by host, IP range or signature; claimed is only a",
    "User-Agent or similar hint that anyone can send; unknown is a client that was not identified.",
    "Prefers md: requests whose Accept header prefers Markdown, whatever was served.",
    "",
  ];
  const cases = {
    empty: [[], [title, "  input            0 lines: 0 counted, 0 invalid (0 oversized)", ...nothing, ...notes]],
    "reader events alone": [
      [reader()],
      [title, "  input            1 lines: 1 counted, 0 invalid (0 oversized)", timestamps, ...oneReader, ...notes],
    ],
    "observations alone": [
      [observed()],
      [
        title,
        "  input            1 lines: 1 counted, 0 invalid (0 oversized)",
        "  counted          0 reader events, 1 agent observations (summarized separately below)",
        timestamps, ...nothing, ...notes, ...oneObservation,
      ],
    ],
    "reader events and observations": [
      [reader(), observed()],
      [
        title,
        "  input            2 lines: 2 counted, 0 invalid (0 oversized)",
        "  counted          1 reader events, 1 agent observations (summarized separately below)",
        timestamps, ...oneReader, ...notes, ...oneObservation,
      ],
    ],
  };

  for (const [name, [events, text]] of Object.entries(cases)) {
    test(`${name}: the same keys and text as before`, async () => {
      const r = await aggregate(events);
      assertLegacyShape(r);
      assert.equal(formatReportHuman(r), text.join("\n"));
    });
  }

  test("excluded action events are counted as excluded and leave nothing else", async () => {
    const probes = [
      action("exposure", { environment: "test", ts: "2020-01-01T00:00:00Z" }),
      action("conversion", { environment: "test", ts: "2030-01-01T00:00:00Z" }),
    ];
    const [plain, r] = [await aggregate([reader(), observed()]), await aggregate([probes[0], reader(), observed(), probes[1]])];
    assertLegacyShape(r);
    assert.deepEqual(r.input.environments, { production: 2, test: 2 });
    assert.deepEqual([r.input.validEvents, r.input.countedEvents, r.input.excludedByEnvironment, r.input.invalidLines], [4, 2, 2, 0]);
    assert.deepEqual(r.timeSpan, { first: TS, last: TS });
    for (const key of LEGACY_KEYS.filter(key => key !== "input")) assert.deepEqual(r[key], plain[key], key);
    const inputLine = /^ {2}input .*\n/m;
    assert.match(formatReportHuman(r), /^ {2}input +4 lines: 2 counted, 2 excluded \(environment: test\), 0 invalid/m);
    assert.equal(formatReportHuman(r).replace(inputLine, ""), formatReportHuman(plain).replace(inputLine, ""));

    const only = await aggregate(probes);
    assertLegacyShape(only);
    assert.deepEqual([only.input.countedEvents, only.timeSpan], [0, null]);
    const excludedInput = "  input            2 lines: 0 counted, 2 excluded (environment: test), 0 invalid (0 oversized)";
    assert.equal(formatReportHuman(only), [title, excludedInput, ...nothing, ...notes].join("\n"));
  });
});

describe("action summary", () => {
  test("totals and tables are exact", async () => {
    const { input, actions, timeSpan } = await aggregate(ACTIONS);
    assert.deepEqual(pick(input, ACTION_INPUT_KEYS), {
      actionEvents: 10,
      actionsTruncated: false,
      overflowActionEvents: 0,
      actionPagesTruncated: false,
      actionOverflowPageEvents: 0,
    });
    assert.deepEqual(timeSpan, { first: "2026-12-01T08:00:00Z", last: "2026-12-01T10:00:00Z" });
    assert.deepEqual(Object.keys(actions), ["schema", "totals", ...ACTION_TABLES]);
    assert.equal(actions.schema, "marque.action.v1");
    assert.deepEqual(actions.totals, {
      events: 10,
      stages: { exposure: 3, invocation: 2, outcome: 4, conversion: 1 },
      outcomes: { success: 1, unavailable: 1, invalid: 1, error: 1 },
      formats: { html: 1, markdown: 2 },
      readers: { [CHATGPT]: 3, [CLAUDE]: 3, [PERPLEXITY]: 1, unreported: 3 },
    });
    assert.deepEqual(actions.byAction, [
      {
        action: "check_stock",
        overflow: false,
        events: 7,
        stages: { exposure: 2, invocation: 2, outcome: 2, conversion: 1 },
        outcomes: { success: 1, unavailable: 1, invalid: 0, error: 0 },
        formats: { html: 1, markdown: 1 },
        readers: { [CHATGPT]: 1, [CLAUDE]: 3, [PERPLEXITY]: 0, unreported: 3 },
      },
      {
        action: "check_availability",
        overflow: false,
        events: 3,
        stages: { exposure: 1, invocation: 0, outcome: 2, conversion: 0 },
        outcomes: { success: 0, unavailable: 0, invalid: 1, error: 1 },
        formats: { html: 0, markdown: 1 },
        readers: { [CHATGPT]: 2, [CLAUDE]: 0, [PERPLEXITY]: 1, unreported: 0 },
      },
    ]);
    const stages = x => ACTION_EVENT_STAGES.map(stage => x.stages[stage]);
    assert.deepEqual(actions.byPage.map(x => [x.page, x.overflow, x.events, ...stages(x)]), [
      ["/products", false, 6, 2, 1, 2, 1],
      ["/pricing", false, 4, 1, 1, 2, 0],
    ]);
    assert.deepEqual(actions.byActionPage.map(x => [x.action, x.page, x.overflow, x.events, ...stages(x)]), [
      ["check_stock", "/products", false, 6, 2, 1, 2, 1],
      ["check_availability", "/pricing", false, 3, 1, 0, 2, 0],
      ["check_stock", "/pricing", false, 1, 0, 1, 0, 0],
    ]);
    assert.deepEqual(actions.byFormat.map(x => [x.format, x.events, ...stages(x)]), [
      ["markdown", 2, 2, 0, 0, 0],
      ["html", 1, 1, 0, 0, 0],
    ]);
    assert.deepEqual(actions.byReader.map(x => [x.reader, x.events, ...stages(x)]), [
      ["(unreported)", 3, 0, 1, 1, 1], // Ties go by name.
      [CHATGPT, 3, 1, 0, 2, 0],
      [CLAUDE, 3, 1, 1, 1, 0],
      [PERPLEXITY, 1, 1, 0, 0, 0],
    ]);
    assert.deepEqual(actions.byStage.map(x => [x.stage, x.events]), [["outcome", 4], ["exposure", 3], ["invocation", 2], ["conversion", 1]]);
    assertExposureFormats(actions);
    for (const table of ACTION_TABLES.filter(name => name !== "byFormat")) {
      assert.equal(actions[table].reduce((sum, x) => sum + x.events, 0), actions.totals.events, table);
    }
  });

  test("rows with as many events are sorted by action, then page", async () => {
    const events = ["b", "a"].flatMap(name => ["/pricing", "alias", "/about"].map(page => action("invocation", { action: name, page })));
    const { actions } = await aggregate(events);
    assert.deepEqual(actions.byAction.map(x => x.action), ["a", "b"]);
    assert.deepEqual(actions.byPage.map(x => x.page), ["/about", "/pricing", "alias"]);
    assert.deepEqual(actions.byActionPage.map(x => `${x.action} ${x.page}`), ["a /about", "a /pricing", "a alias", "b /about", "b /pricing", "b alias"]);
  });

  test("a mixed log keeps every reader and observation number", async () => {
    const rest = [...READERS, ...OBSERVATIONS];
    const [plain, r] = [await aggregate(rest), await aggregate([...ACTIONS, ...rest])];
    const legacy = LEGACY_KEYS.filter(key => key !== "input" && key !== "timeSpan");
    assert.deepEqual(pick(r, legacy), pick(plain, legacy));
    assert.deepEqual(r.actions, (await aggregate(ACTIONS)).actions);
    // The input counts of the other kinds are the same too.
    const shared = LEGACY_INPUT_KEYS.filter(key => !["bytesRead", "lines", "validEvents", "countedEvents", "environments"].includes(key));
    assert.deepEqual(pick(r.input, shared), pick(plain.input, shared));
    assert.deepEqual(Object.keys(r.input), [...LEGACY_INPUT_KEYS, ...ACTION_INPUT_KEYS]);
    assert.deepEqual(Object.keys(r), [...LEGACY_KEYS, "actions"]);
    const { readerEvents, agentObservationEvents, actionEvents, countedEvents } = r.input;
    assert.deepEqual([readerEvents, agentObservationEvents, actionEvents, countedEvents], [5, 2, 10, 17]);
  });

  test("a mixed log gives the same output in any order", async () => {
    const lines = [...READERS, ...OBSERVATIONS, ...ACTIONS, action("exposure", { environment: "test" })].map(line);
    lines.push("not json", JSON.stringify(action("exposure", { format: null })));
    const expected = await aggregateLines(lines);
    assert.deepEqual([expected.input.lines, expected.input.invalidLines, expected.input.excludedByEnvironment], [20, 2, 1]);
    // Reversed, and strides coprime to the length.
    for (const shuffled of [[...lines].reverse(), ...[3, 7, 13].map(stride => lines.map((_line, i) => lines[(i * stride) % lines.length]))]) {
      assert.deepEqual([...shuffled].sort(), [...lines].sort());
      const r = await aggregateLines(shuffled);
      assert.equal(formatReportJson(r), formatReportJson(expected));
      assert.equal(formatReportHuman(r), formatReportHuman(expected));
    }
  });

  test("there are counts only: no ratio, percentage or attribution", async () => {
    const r = await aggregate([...READERS, ...ACTIONS]);
    const metrics = ["events", "stages", "outcomes", "formats", "readers"];
    assert.deepEqual(Object.keys(r.actions.totals), metrics);
    for (const table of ACTION_TABLES) {
      for (const row of r.actions[table]) assert.deepEqual(Object.keys(row).slice(-metrics.length), metrics, table);
    }
    const json = JSON.stringify(r.actions, (_key, value) => {
      if (typeof value === "number") assert.ok(Number.isSafeInteger(value) && value >= 0, `${value} is a count`);
      return value;
    });
    assert.doesNotMatch(json, /%|ratio|rate|share|percent|attribut|funnel/i);
    const text = formatReportHuman(r).split(`\n${HEADING}\n`)[1];
    assert.doesNotMatch(text, /%|\d\.\d|\bshare\b|\brate\b|funnel/i);
    assert.match(text, /^No conversion ratios, attribution or user\/session joining is derived from these counts\.$/m);
  });

  test("finalize() can be repeated and shares no state with the reports it returned", () => {
    const aggregator = createReportAggregator();
    assert.equal(aggregator.add(createActionEvent(action("exposure"))), true);
    const first = aggregator.finalize();
    const copy = structuredClone(first);
    assert.deepEqual(aggregator.finalize(), first);
    aggregator.add(action("conversion"));
    assert.deepEqual(first, copy);
    assert.equal(aggregator.finalize().actions.totals.events, 2);
  });
});

describe("text output", () => {
  const body = text => text.slice(text.indexOf("  compact  "));

  test("a log of action events alone", async () => {
    assert.equal(formatReportHuman(await aggregate(ACTIONS)), [
      "marque report (environment: production)",
      "  input            10 lines: 10 counted, 0 invalid (0 oversized)",
      "  counted          0 reader events, 10 action events",
      "  timestamps       2026-12-01T08:00:00Z .. 2026-12-01T10:00:00Z",
      "",
      HEADING,
      "  events            10",
      "  stages            exposure 3, invocation 2, outcome 4, conversion 1",
      "  outcomes          success 1, unavailable 1, invalid 1, error 1",
      "  exposure formats  html 1, markdown 2",
      "  readers           ChatGPT-User 3, Claude-User 3, Perplexity-User 1, unknown/unreported 3",
      "",
      "By action",
      "  action              events  exposure  invocation  outcome  conversion  outcomes",
      "  check_stock              7         2           2        2           1  success 1, unavailable 1",
      "  check_availability       3         1           0        2           0  invalid 1, error 1",
      "",
      "By page",
      "  page       events  exposure  invocation  outcome  conversion  outcomes",
      "  /products       6         2           1        2           1  success 1, unavailable 1",
      "  /pricing        4         1           1        2           0  invalid 1, error 1",
      "",
      "By action and page",
      "  action              page       events  exposure  invocation  outcome  conversion  outcomes",
      "  check_stock         /products       6         2           1        2           1  success 1, unavailable 1",
      "  check_availability  /pricing        3         1           0        2           0  invalid 1, error 1",
      "  check_stock         /pricing        1         0           1        0           0  -",
      "",
      "Exposure formats",
      "  format    exposures  readers",
      "  markdown          2  ChatGPT-User 1, Perplexity-User 1",
      "  html              1  Claude-User 1",
      "",
      "By reader",
      "  reader                events  exposure  invocation  outcome  conversion",
      "  (unknown/unreported)       3         0           1        1           1",
      "  ChatGPT-User               3         1           0        2           0",
      "  Claude-User                3         1           1        1           0",
      "  Perplexity-User            1         1           0        0           0",
      "",
      "Action events are independent opt-in counts per stage, never part of reader totals.",
      "No conversion ratios, attribution or user/session joining is derived from these counts.",
      "Format is recorded on exposure events only; outcome is recorded on outcome events only.",
      "Reader is optional: unknown/unreported counts events with no identified reader.",
      "",
    ].join("\n"));
  });

  // What the text says about reader events, none of which an action-only log has.
  const READER_TEXT = /^ {2}(compact|original|errors|share|decoded bytes) |Scope|recognized assistant GETs|User-Agent|Decoded bytes|By family|By page and family|summarized separately/m;

  test("one event per stage: formats count the exposure alone, and there is no reader section", async () => {
    const r = await aggregate([action("exposure", { reader: CLAUDE, format: "markdown" }), action("invocation"), action("outcome"), action("conversion")]);
    const { actions } = r;
    assert.deepEqual(actions.totals.formats, { html: 0, markdown: 1 });
    assert.deepEqual(actions.totals.readers, { [CHATGPT]: 0, [CLAUDE]: 1, [PERPLEXITY]: 0, unreported: 3 });
    assert.deepEqual(actions.byFormat.map(x => [x.format, x.events, x.readers[CLAUDE], x.readers.unreported]), [["markdown", 1, 1, 0]]);
    assert.deepEqual(actions.byReader.map(x => [x.reader, x.events]), [["(unreported)", 3], [CLAUDE, 1]]);
    assertExposureFormats(actions);

    const human = formatReportHuman(r);
    assert.doesNotMatch(human, READER_TEXT);
    assert.doesNotMatch(human, /Actions by|\(unreported\)|%/);
    assert.match(human, /^ {2}counted {10}0 reader events, 4 action events$/m);
    assert.match(human, /^ {2}exposure formats {2}html 0, markdown 1$/m);
    assert.match(human, /^ {2}readers {11}ChatGPT-User 0, Claude-User 1, Perplexity-User 0, unknown\/unreported 3$/m);
    assert.deepEqual(cells(human, "Exposure formats"), [["format", "exposures", "readers"], ["markdown", "1", "Claude-User 1"]]);
    const stages = ["events", "exposure", "invocation", "outcome", "conversion"];
    assert.deepEqual(cells(human, "By action"), [["action", ...stages, "outcomes"], ["check_stock", "4", "1", "1", "1", "1", "success 1"]]);
    assert.deepEqual(cells(human, "By page"), [["page", ...stages, "outcomes"], ["/products", "4", "1", "1", "1", "1", "success 1"]]);
    assert.deepEqual(cells(human, "By action and page"), [
      ["action", "page", ...stages, "outcomes"],
      ["check_stock", "/products", "4", "1", "1", "1", "1", "success 1"],
    ]);
    assert.deepEqual(cells(human, "By reader"), [
      ["reader", ...stages],
      ["(unknown/unreported)", "3", "0", "1", "1", "1"],
      [CLAUDE, "1", "1", "0", "0", "0"],
    ]);
  });

  test("without exposures there are no format rows and no format table", async () => {
    const r = await aggregate([action("invocation"), action("outcome"), action("conversion")]);
    assert.deepEqual(r.actions.byFormat, []);
    assert.deepEqual(r.actions.totals.formats, { html: 0, markdown: 0 });
    assertExposureFormats(r.actions);
    const human = formatReportHuman(r);
    assert.match(human, /^ {2}exposure formats {2}html 0, markdown 0$/m);
    assert.doesNotMatch(human, /^Exposure formats$/m);
    assert.doesNotMatch(human, READER_TEXT);
  });

  test("an exposure without a reader is unknown/unreported in its format row", async () => {
    const human = formatReportHuman(await aggregate([action("exposure"), action("exposure", { reader: CHATGPT })]));
    assert.deepEqual(cells(human, "Exposure formats")[1], ["html", "2", "ChatGPT-User 1, unknown/unreported 1"]);
  });

  test("a log of action events alone still reports excluded, invalid and unread lines", async () => {
    const lines = [line(action("exposure")), "not json", line(reader({ environment: "test" })), line(action("conversion"))];
    const human = formatReportHuman(await aggregateLines(lines, { limits: { maxLines: 3 } }));
    assert.deepEqual(human.split("\n").slice(0, 7), [
      "marque report (environment: production)",
      "  input            3 lines: 1 counted, 1 excluded (environment: test), 1 invalid (0 oversized)",
      "  counted          0 reader events, 1 action events",
      `  timestamps       ${TS}`,
      "  truncated        yes (max_lines): later input was not read",
      "",
      HEADING,
    ]);
    assert.doesNotMatch(human, READER_TEXT);
  });

  test("a mixed log changes nothing in the other sections but their scope note, and action events come last", async () => {
    const alone = formatReportHuman(await aggregate(ACTIONS)).split(`\n${HEADING}\n`)[1];
    for (const [rest, counted] of [
      [READERS, "5 reader events, 10 action events"],
      [OBSERVATIONS, "0 reader events, 2 agent observations, 10 action events"],
      [[...READERS, ...OBSERVATIONS], "5 reader events, 2 agent observations, 10 action events"],
    ]) {
      const human = formatReportHuman(await aggregate([...rest, ...ACTIONS]));
      assert.ok(human.includes(`\n  counted          ${counted} (summarized separately below)\n`), counted);
      const [text, section, ...more] = human.split(`\n${HEADING}\n`);
      assert.deepEqual(more, []);
      const plain = formatReportHuman(await aggregate(rest));
      assert.equal(plain.split(SCOPE).length, 2);
      assert.equal(body(text), body(plain).replace(SCOPE, MIXED_SCOPE));
      assert.equal(text.includes(OBSERVATION_HEADING), rest !== READERS);
      assert.equal(section, alone);
    }
  });

  test("a report from before action events still prints", async () => {
    const r = await aggregate([reader(), ...ACTIONS]);
    const { actions: _actions, ...withoutActions } = r;
    const human = formatReportHuman(withoutActions);
    assert.doesNotMatch(human, /action/i);
    assert.ok(human.includes(SCOPE));
  });
});

test("--environment selects action events; excluded ones take no slot and no time", async () => {
  const probe = over => action("exposure", { environment: "test", ts: "2020-01-01T00:00:00Z", action: "probe_action", page: "/probe", ...over });
  const events = [probe(), probe({ ts: "2030-01-01T00:00:00Z" }), action("invocation")];
  const limits = { maxActions: 1, maxPages: 1 };

  const r = await aggregate(events, { limits });
  assert.deepEqual([r.environment, r.input.actionEvents, r.input.excludedByEnvironment], ["production", 1, 2]);
  assert.deepEqual([r.input.actionsTruncated, r.input.actionPagesTruncated], [false, false]);
  assert.deepEqual(r.actions.byActionPage.map(x => [x.action, x.page, x.overflow]), [["check_stock", "/products", false]]);
  assert.deepEqual(r.timeSpan, { first: TS, last: TS });
  assert.doesNotMatch(formatReportHuman(r) + formatReportJson(r), /probe/);

  const only = await aggregate(events, { environment: "test", limits });
  assert.deepEqual([only.input.actionEvents, only.input.excludedByEnvironment, only.input.actionsTruncated], [2, 1, false]);
  assert.deepEqual(only.actions.byAction.map(x => [x.action, x.events]), [["probe_action", 2]]);
  assert.deepEqual(only.timeSpan, { first: "2020-01-01T00:00:00Z", last: "2030-01-01T00:00:00Z" });

  const all = await aggregate(events, { environment: "all" });
  assert.deepEqual([all.input.actionEvents, all.input.excludedByEnvironment], [3, 0]);
  assert.deepEqual(all.input.environments, { production: 1, test: 2 });
  assert.deepEqual(all.actions.byAction.map(x => [x.action, x.events]), [["probe_action", 2], ["check_stock", 1]]);
});

describe("bounded cardinality", () => {
  test("200 actions and pages by default", async () => {
    assert.deepEqual([DEFAULT_LIMITS.maxActions, DEFAULT_LIMITS.maxPages], [200, 200]);
    assert.ok(Object.isFrozen(DEFAULT_LIMITS));
    const many = n => aggregate(Array.from({ length: n }, (_, i) => action("exposure", { action: `action_${i}`, page: `/p${i}` })));
    const [full, over] = [await many(200), await many(201)];
    assert.deepEqual([full.input.actionsTruncated, full.input.actionPagesTruncated, full.actions.byAction.length], [false, false, 200]);
    assert.deepEqual([over.input.overflowActionEvents, over.input.actionOverflowPageEvents], [1, 1]);
    assert.deepEqual([over.actions.byAction.length, over.actions.byPage.length], [201, 201]);
  });

  test("actions and pages past the limits fold into (other), listed last, without their names", async () => {
    const events = [
      action("exposure", { action: "a1", page: "/a1" }),
      action("exposure", { action: "b1", page: "/b1" }),
      action("invocation", { action: "a1", page: "/a1" }),
      action("outcome", { action: "a1", page: "/dropped-page" }),
    ];
    for (let i = 0; i < 50; i++) events.push(action("exposure", { action: `dropped_${i}`, page: "/a1" }));
    const r = await aggregate(events, { limits: { maxActions: 2, maxPages: 2 } });
    const { input, actions } = r;
    assert.deepEqual(pick(input, ACTION_INPUT_KEYS), {
      actionEvents: 54,
      actionsTruncated: true,
      overflowActionEvents: 50,
      actionPagesTruncated: true,
      actionOverflowPageEvents: 1,
    });
    assert.deepEqual(actions.byAction.map(x => [x.action, x.overflow, x.events]), [["a1", false, 3], ["b1", false, 1], ["(other)", true, 50]]);
    assert.deepEqual(actions.byPage.map(x => [x.page, x.overflow, x.events]), [["/a1", false, 52], ["/b1", false, 1], ["(other)", true, 1]]);
    assert.deepEqual(actions.byActionPage.map(x => [x.action, x.page, x.overflow, x.events]), [
      ["a1", "/a1", false, 2],
      ["b1", "/b1", false, 1],
      ["(other)", "/a1", true, 50],
      ["a1", "(other)", true, 1],
    ]);
    assert.equal(actions.totals.events, 54);
    const human = formatReportHuman(r);
    assert.match(human, /^ {2}actions +truncated: 50 events for further actions are grouped as \(other\)$/m);
    assert.match(human, /^ {2}pages +truncated: 1 events on further pages are grouped as \(other\)$/m);
    assert.equal(cells(human, "By action").at(-1)[0], "(other)");
    assert.doesNotMatch(human + formatReportJson(r), /dropped/);
  });

  test("each kind of event has page slots of its own", async () => {
    const pages = ["/a", "/b", "/c"];
    const limits = { maxActions: 1, maxPages: 1 };
    const flooded = await aggregate([...pages.map(page => action("exposure", { page })), reader({ page: "/r" }), observed({ page: "/o" })], { limits });
    assert.equal(flooded.input.actionOverflowPageEvents, 2);
    assert.deepEqual([flooded.input.pagesTruncated, flooded.input.agentObservationPagesTruncated], [false, false]);
    assert.deepEqual([flooded.byPage.map(x => x.page), flooded.agentObservations.byPage.map(x => x.page)], [["/r"], ["/o"]]);
    assert.doesNotMatch(formatReportHuman(flooded).split(HEADING)[0], /truncated/);

    const reversed = await aggregate([...pages.flatMap(page => [reader({ page }), observed({ page })]), action("exposure", { page: "/x" })], { limits });
    assert.deepEqual([reversed.input.overflowPageEvents, reversed.input.agentObservationOverflowPageEvents], [2, 2]);
    assert.deepEqual([reversed.input.actionsTruncated, reversed.input.actionPagesTruncated], [false, false]);
    assert.deepEqual(reversed.actions.byPage.map(x => x.page), ["/x"]);
  });
});

describe("untrusted input", () => {
  const SECRET = "hunter2-secret";
  const LEAK = /hunter2|__proto__|constructor|prototype/i;
  const { action: _action, ...withoutAction } = action("exposure");
  const FORGED = {
    "uppercase action": action("exposure", { action: SECRET.toUpperCase() }),
    "action with a leading digit": action("exposure", { action: `1${SECRET}` }),
    "action path": action("exposure", { action: `/api/${SECRET}` }),
    "action with a query": action("exposure", { action: `check_stock?sku=${SECRET}` }),
    "action URL": action("exposure", { action: `https://example.com/${SECRET}` }),
    "long action": action("exposure", { action: SECRET.padEnd(65, "a") }),
    "empty action": action("exposure", { action: "" }),
    "null action": action("exposure", { action: null }),
    "non-string action": action("exposure", { action: [SECRET] }),
    "action that looks like overflow": action("exposure", { action: "(other)" }),
    "prototype action": action("exposure", { action: "__proto__" }),
    "ANSI escape in action": action("exposure", { action: `a\u001b[31m${SECRET}` }),
    "missing action": withoutAction,
    ...Object.fromEntries(["url", "endpoint", "query", "email", "userId", "sessionId", "ip", "userAgent"]
      .map(key => [`extra ${key}`, { ...action("exposure"), [key]: SECRET }])),
    "metrics key": { ...action("exposure"), metrics: null },
    "reader event key": { ...action("exposure"), result: "compact" },
    "exposure without a format": action("exposure", { format: null }),
    "exposure with an unknown format": action("exposure", { format: SECRET }),
    "exposure with an outcome": action("exposure", { outcome: "success" }),
    "invocation with a format": action("invocation", { format: "html" }),
    "invocation with an outcome": action("invocation", { outcome: "success" }),
    "outcome with a format": action("outcome", { format: "markdown" }),
    "outcome without an outcome": action("outcome", { outcome: null }),
    "unknown outcome": action("outcome", { outcome: SECRET }),
    "prototype outcome": action("outcome", { outcome: "constructor" }),
    "conversion with an outcome": action("conversion", { outcome: "success" }),
    "conversion with a format": action("conversion", { format: "html" }),
    "unknown stage": action("exposure", { stage: SECRET }),
    "prototype stage": action("invocation", { stage: "__proto__" }),
    "unknown reader": action("exposure", { reader: SECRET }),
    "observed agent as reader": action("exposure", { reader: "GPTBot" }),
    "prototype reader": action("exposure", { reader: "constructor" }),
    "page URL": action("exposure", { page: `https://example.com/${SECRET}` }),
    "page with a query": action("exposure", { page: `/products?token=${SECRET}` }),
    "null page": action("exposure", { page: null }),
    "timestamp text": action("exposure", { ts: SECRET }),
    "impossible timestamp": action("exposure", { ts: "2026-02-30T00:00:00Z" }),
    "unknown environment": action("exposure", { environment: SECRET }),
    "unknown adapter": action("exposure", { adapter: SECRET }),
    "wrong schema": action("exposure", { schema: `marque.action.v2-${SECRET}` }),
    "reader schema": action("exposure", { schema: "marque.response.v1" }),
    "observation schema": action("exposure", { schema: "marque.agent_observation.v1" }),
  };

  test("the longest valid action and a page alias are accepted", () => {
    const aggregator = createReportAggregator();
    assert.equal(aggregator.add(action("exposure", { action: "a".repeat(64), page: "products-page" })), true);
    assert.equal(aggregator.finalize().actions.byAction[0].action.length, 64);
  });

  test("forged events are rejected without a trace", async () => {
    const aggregator = createReportAggregator({ environment: "all" });
    assert.equal(aggregator.add(action("exposure")), true);
    const counted = aggregator.finalize();
    for (const [name, event] of Object.entries(FORGED)) {
      assert.equal(aggregator.add(event), false, name);
      assert.equal(aggregator.addLine(JSON.stringify(event)), false, name);
      assert.deepEqual(aggregator.finalize(), counted, name);
    }

    const lines = [...Object.values(FORGED).map(event => JSON.stringify(event)), `{"schema":"${ACTION_EVENT_SCHEMA}","action":"${SECRET}`];
    const stdin = () => [...lines, line(action("exposure"))].map(l => `${l}\n`);
    const [json, human] = [await report(["--json"], { stdin: stdin() }), await report([], { stdin: stdin() })];
    assert.deepEqual([json.code, json.err, human.code, human.err], [0, "", 0, ""]);
    const { input } = JSON.parse(json.out);
    assert.deepEqual([input.invalidLines, input.validEvents, input.actionEvents], [lines.length, 1, 1]);
    for (const text of [json.out, human.out]) {
      assert.doesNotMatch(text, LEAK);
      assert.doesNotMatch(text, /[^\n\x20-\x7e]/);
    }

    // With nothing valid there is no action section either.
    assertLegacyShape(await aggregateLines(lines));
  });

  test("a getter that changes its answer cannot change the counts", () => {
    /** `source` with `key` read as it is for the first `reads` times, then as `bad`. */
    const shifting = (source, key, bad, reads) => {
      const good = source[key];
      return Object.defineProperty({ ...source }, key, { enumerable: true, get: () => (reads-- > 0 ? good : bad) });
    };
    const exposure = action("exposure", { reader: CLAUDE });
    const cases = {
      schema: [exposure, "marque.response.v1"],
      ts: [exposure, SECRET],
      environment: [exposure, SECRET],
      page: [exposure, `/products?token=${SECRET}`],
      action: [exposure, `/api/${SECRET}`],
      stage: [exposure, "__proto__"],
      reader: [exposure, "constructor"],
      format: [exposure, SECRET],
      outcome: [action("outcome"), SECRET],
    };
    const empty = createReportAggregator().finalize();
    for (const [key, [source, bad]] of Object.entries(cases)) {
      const reference = createReportAggregator();
      assert.equal(reference.add(source), true, key);
      const counted = reference.finalize();
      const results = new Set();
      // Whenever the value turns bad, the event is either refused or counted with the good one.
      for (let reads = 0; reads <= 40; reads++) {
        const aggregator = createReportAggregator();
        const added = aggregator.add(shifting(source, key, bad, reads));
        const r = aggregator.finalize();
        assert.deepEqual(r, added ? counted : empty, `${key}, ${reads} good reads`);
        assert.doesNotMatch(formatReportJson(r), LEAK);
        results.add(added);
      }
      assert.deepEqual(results, new Set([false, true]), `${key} is refused when it turns bad early`);
    }

    const throwing = Object.defineProperty(action("exposure"), "action", { enumerable: true, get: () => { throw new Error(SECRET); } });
    const aggregator = createReportAggregator();
    assert.equal(aggregator.add(throwing), false);
    assert.deepEqual(aggregator.finalize(), empty);
  });
});

describe("CLI", () => {
  test("the help names the action schema next to the others", () => {
    for (const args of [[CHECK, "report", "--help"], [REPORT, "--help"]]) {
      const { code, out, err } = node(args);
      assert.deepEqual([code, err], [0, ""]);
      for (const schema of ["marque.response.v1", "marque.agent_observation.v1", ACTION_EVENT_SCHEMA]) assert.ok(out.includes(schema), schema);
      assert.match(out, /^exposure format, reader, stage and outcome\./m);
      assert.match(out, /no conversion ratios/);
    }
  });

  test("file and stdin input give the same report through every entry point", async () => {
    const events = [reader(), observed(), ...ACTIONS, action("conversion", { environment: "test" })];
    const text = events.map(event => `${line(event)}\n`).join("");
    const file = join(dir, "events.jsonl");
    writeFileSync(file, text);
    for (const flags of [["--json"], []]) {
      const expected = await report(["report", ...flags], { stdin: [text], entry: runCli });
      assert.deepEqual([expected.code, expected.err], [0, ""]);
      assert.deepEqual(await report([file, ...flags]), expected);
      for (const r of [
        node([CHECK, "report", file, ...flags]),
        node([CHECK, "report", "-", ...flags], text),
        node([REPORT, ...flags], text),
        node([REPORT, "-", ...flags], text),
      ]) assert.deepEqual(r, expected);
    }
    for (const [environment, stages] of Object.entries({
      production: { exposure: 3, invocation: 2, outcome: 4, conversion: 1 },
      test: { exposure: 0, invocation: 0, outcome: 0, conversion: 1 },
      all: { exposure: 3, invocation: 2, outcome: 4, conversion: 2 },
    })) {
      const { out } = node([CHECK, "report", "--environment", environment, "--json", file]);
      assert.deepEqual(JSON.parse(out).actions.totals.stages, stages, environment);
    }
  });

  test("marque check does not load the reporter", () => {
    assert.doesNotMatch(readFileSync(CHECK, "utf8"), /^import .*report\.mjs/m);
  });
});

test("every stage and outcome in the contract has a count, in order", async () => {
  const events = [...ACTION_EVENT_STAGES.map(stage => action(stage)), ...ACTION_EVENT_OUTCOMES.map(outcome => action("outcome", { outcome }))];
  const { totals } = (await aggregate(events)).actions;
  assert.deepEqual(Object.keys(totals.stages), ACTION_EVENT_STAGES);
  assert.deepEqual(Object.keys(totals.outcomes), ACTION_EVENT_OUTCOMES);
  assert.ok(Object.values(totals.outcomes).every(n => n > 0));
});
