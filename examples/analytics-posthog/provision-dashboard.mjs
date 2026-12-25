#!/usr/bin/env node
// Create or update Marque's PostHog dashboard through the PostHog CLI, `hog`.
//
// It has no credentials of its own: hog holds the login, and this never asks for,
// reads or prints a key. Every read and every guard runs before the first write,
// it only ever changes objects that carry Marque's exact name, or a name an
// earlier version gave them, and all of Marque's tags, and it never deletes
// anything. Text that hog returns is not printed, apart from its fixed error
// codes and what HogQL says about our own queries.
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  POSTHOG_ACTION_PANEL_KEYS, POSTHOG_AGENT_OBSERVATION_PANEL_KEYS, POSTHOG_DASHBOARD_PANEL_KEYS, buildPostHogDashboardBlueprint,
  renderStandaloneQueriesSql,
} from "../../analytics/posthog-dashboard.mjs";
import { isValidPostHogHost, isValidSiteId } from "../../analytics/posthog.mjs";

const TOOL = "provision-dashboard";

export const PROVISION_EXIT_CODES = Object.freeze({ ok: 0, error: 4, usage: 5 });

export const PROVISION_HELP = `Usage:
  node provision-dashboard.mjs --site <siteId> [--plan]
  node provision-dashboard.mjs --site <siteId> --dry-run [--project-id <id>]
  node provision-dashboard.mjs --site <siteId> --apply --project-id <id>

Creates or updates one PostHog dashboard with ${POSTHOG_DASHBOARD_PANEL_KEYS.length} insights for one Marque site, through
the PostHog CLI. Log in with \`hog auth login\` first. This command takes no API key.

Modes:
  --plan                 Print the plan as JSON. Offline, never runs hog (default)
  --dry-run              Check the login, queries and API inputs with hog. Changes nothing
  --apply                Create or update the dashboard. Needs --project-id

Options:
  --site <siteId>        The site ID your Marque sink sends (required)
  --environment <name>   production or test (default production)
  --title <title>        Dashboard title, up to 120 characters
  --days <n>             Default time range, 1 to 365 (default 14)
  --project-id <id>      PostHog project. Must be the one hog is logged in to
  --host <url>           PostHog app host, such as https://us.posthog.com
  --hog-bin <path>       The PostHog CLI (default hog)
  --no-worker-health     Leave out the delivery_health panel (${POSTHOG_DASHBOARD_PANEL_KEYS.length - 1} insights). For direct PostHog
                         delivery, where no outbox worker would ever fill it. An existing one is kept
  --include-agent-observations
                         Add ${POSTHOG_AGENT_OBSERVATION_PANEL_KEYS.length} insights about every detected agent (${POSTHOG_DASHBOARD_PANEL_KEYS.length + POSTHOG_AGENT_OBSERVATION_PANEL_KEYS.length} insights, or ${POSTHOG_DASHBOARD_PANEL_KEYS.length + POSTHOG_AGENT_OBSERVATION_PANEL_KEYS.length - 1} with
                         --no-worker-health). For a site with observeAgents on. Without this flag
                         existing ones are kept, but not updated
  --include-actions      Add ${POSTHOG_ACTION_PANEL_KEYS.length} insights with separate totals of action exposures, invocations,
                         outcomes and conversions. For a site that sends marque.action.v1 events.
                         Without this flag existing ones are kept, but not updated
  --emit-template <path> Write the dashboard as JSON and exit. Offline
  --emit-sql <path>      Write the standalone queries and exit. Offline
  -h, --help             Show this help

Exit codes:
  0 ok   4 error, or refused by a guard   5 usage
`;

class ProvisionError extends Error {
  constructor(code, message, exitCode = PROVISION_EXIT_CODES.error) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

const usageError = message => new ProvisionError("usage", message, PROVISION_EXIT_CODES.usage);

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// --- Arguments -----------------------------------------------------------------

const MODE_FLAGS = Object.freeze({ "--plan": "plan", "--dry-run": "dry-run", "--apply": "apply" });
/** On when given. Like a mode, harmless when repeated. */
const SWITCH_FLAGS = Object.freeze({
  "--no-worker-health": "noWorkerHealth",
  "--include-agent-observations": "includeAgentObservations",
  "--include-actions": "includeActions",
});
const VALUE_FLAGS = Object.freeze({
  "--site": "site",
  "--environment": "environment",
  "--title": "title",
  "--days": "days",
  "--project-id": "projectId",
  "--host": "host",
  "--hog-bin": "hogBin",
  "--emit-template": "emitTemplate",
  "--emit-sql": "emitSql",
});

/**
 * Parse and check the arguments. Messages never repeat an argument: someone may
 * have pasted a key.
 * @param {string[]} argv
 * @returns {object} `{ help: true }`, or the checked options with their `blueprint`
 */
export function parseProvisionArgs(argv) {
  const given = {};
  let mode = null;
  const switches = { noWorkerHealth: false, includeAgentObservations: false, includeActions: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") return { help: true };
    if (Object.hasOwn(MODE_FLAGS, arg)) {
      if (mode !== null && mode !== MODE_FLAGS[arg]) throw usageError("use only one of --plan, --dry-run and --apply");
      mode = MODE_FLAGS[arg];
      continue;
    }
    if (Object.hasOwn(SWITCH_FLAGS, arg)) {
      switches[SWITCH_FLAGS[arg]] = true;
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (!Object.hasOwn(VALUE_FLAGS, flag)) throw usageError("unknown argument. API keys are never accepted here: use `hog auth login`");
    const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
    if (value === undefined || value === "" || (equals === -1 && value.startsWith("--"))) throw usageError(`${flag} needs a value`);
    if (Object.hasOwn(given, VALUE_FLAGS[flag])) throw usageError(`${flag} is given twice`);
    given[VALUE_FLAGS[flag]] = value;
  }

  const { site, environment = "production", title, days = "14", projectId = null, host, hogBin = "hog", emitTemplate = null, emitSql = null } = given;
  if (site === undefined) throw usageError("--site is required");
  if (!isValidSiteId(site)) throw usageError("--site must be a site ID: lowercase letters, digits and . _ -");
  if (!/^\d{1,3}$/.test(days)) throw usageError("--days must be an integer from 1 to 365");
  if (host !== undefined && !isValidPostHogHost(host)) throw usageError("--host must be an https: URL without credentials, a query or a fragment");
  if (mode === "apply" && projectId === null) throw usageError("--apply needs --project-id");
  if ((emitTemplate ?? emitSql) !== null && mode !== null && mode !== "plan") {
    throw usageError("--emit-template and --emit-sql are offline: leave out --dry-run and --apply");
  }
  let blueprint;
  try {
    blueprint = buildPostHogDashboardBlueprint({
      siteId: site, environment, title, days: Number(days), projectId,
      includeWorkerHealth: !switches.noWorkerHealth, includeAgentObservations: switches.includeAgentObservations,
      includeActions: switches.includeActions,
    });
  } catch (error) {
    throw error instanceof TypeError ? usageError(error.message.replace(/^marque: PostHog dashboard option /, "option ")) : error;
  }
  return {
    help: false,
    mode: mode ?? "plan",
    blueprint,
    host: host === undefined ? null : new URL(host).href.replace(/\/+$/, ""),
    hogBin,
    emitTemplate,
    emitSql,
  };
}

// --- Running hog ---------------------------------------------------------------

const HOG_TIMEOUT_MS = 120_000;
const HOG_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Run hog with an argument array, never through a shell.
 * @param {string} bin
 * @returns {(args: string[], options?: { input?: string, env?: Record<string, string> }) =>
 *   Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
export function createHogRunner(bin = "hog") {
  return (args, { input = "", env = {} } = {}) => new Promise((resolve, reject) => {
    const child = execFile(bin, args, {
      env: { HOG_NO_TELEMETRY: "1", ...process.env, ...env },
      encoding: "utf8",
      timeout: HOG_TIMEOUT_MS,
      maxBuffer: HOG_MAX_OUTPUT_BYTES,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (!error || typeof error.code === "number") resolve({ exitCode: error?.code ?? 0, stdout, stderr });
      else if (error.code === "ENOENT") reject(new ProvisionError("hog_not_found", "the PostHog CLI was not found. Install hog, or pass --hog-bin"));
      else reject(new ProvisionError("hog_not_completed", "hog could not be run, timed out or printed too much"));
    });
    child.stdin?.on("error", () => {}); // hog may exit without reading its input
    child.stdin?.end(input);
  });
}

/** The fixed code in hog's JSON error, or null. The message beside it can quote anything, so it is left out. */
function hogErrorCode(stderr) {
  for (const line of String(stderr).split("\n")) {
    try {
      const code = JSON.parse(line)?.error?.code;
      if (typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code)) return code;
    } catch {
      // not the JSON line
    }
  }
  return null;
}

function parseOutput(stdout, what) {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new ProvisionError("hog_unreadable_output", `${what} did not print JSON`);
  }
}

const DIRECT_RESULT_FIELDS = Object.freeze(["id", "results", "tiles", "valid"]);
const REFERENCE_TAG = /<(\/?)([a-z][a-z0-9-]*-reference)(?:\s[^>]*)?>/g;

/**
 * The result inside hog's `{ content }` envelope. Some tools put their JSON in one
 * <...-reference> tag after a notice that it is data, not instructions. hog escapes
 * "<" in that JSON, so more than one pair of tags is not its format. Only the whole
 * body is parsed: a value is never picked out of other text. A result without an
 * envelope is returned as it is.
 */
export function unwrapHogPayload(body, what = "hog") {
  if (!isObject(body) || !Object.hasOwn(body, "content") || DIRECT_RESULT_FIELDS.some(field => Object.hasOwn(body, field))) return body;
  const refused = () => new ProvisionError("unexpected_response", `${what} returned text this script cannot read as one JSON result`);
  const { content } = body;
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? content[0].text : content;
  if (typeof text !== "string" || body.isError === true) throw refused();
  let json = text.trim();
  if (!/^[{[]/.test(json)) {
    const tags = [...json.matchAll(REFERENCE_TAG)];
    const [open, close] = tags;
    if (tags.length !== 2 || open[1] !== "" || close[1] !== "/" || open[2] !== close[2]) throw refused();
    json = json.slice(open.index + open[0].length, close.index);
  }
  let result;
  try {
    result = JSON.parse(json);
  } catch {
    throw refused();
  }
  if (result === null || typeof result !== "object") throw refused();
  return result;
}

/** hog's global options come first, and are the same for every call. */
const globalArgs = host => ["-o", "json", ...(host === null ? [] : ["--host", host])];

function hogClient({ runHog, host, projectId, dryRun }) {
  const run = (args, { input, scoped = true } = {}) => runHog([...globalArgs(host), ...args], {
    ...(input === undefined ? {} : { input }),
    env: {
      ...(scoped && projectId !== null ? { HOG_PROJECT_ID: projectId } : {}),
      ...(dryRun ? { HOG_DRY_RUN: "1" } : {}), // hog itself then refuses every write
    },
  });
  const failed = (what, { exitCode, stderr }) => {
    const code = hogErrorCode(stderr);
    return new ProvisionError("hog_failed", `${what} failed with exit code ${exitCode}${code ? ` (${code})` : ""}`);
  };

  return {
    async authStatus() {
      // Without HOG_PROJECT_ID: this must report the login hog would use by itself.
      const result = await run(["auth", "status"], { scoped: false });
      let status = null;
      try {
        status = JSON.parse(result.stdout);
      } catch {
        // handled as not logged in
      }
      return result.exitCode === 0 && isObject(status) ? status : null;
    },

    /** The problems HogQL reports, or [] for a valid query. */
    async checkQuery(sql, what) {
      const result = await run(["query", "check", "-"], { input: sql });
      let report = null;
      try {
        report = JSON.parse(result.stdout);
      } catch {
        // without a report only the exit code is left, and that alone is not a pass
      }
      const errors = report?.errors ?? report?.response?.errors ?? [];
      if (Array.isArray(errors) && errors.length > 0) return errors.map(error => cleanText(error?.message));
      if (result.exitCode !== 0) throw failed(what, result);
      if (!isObject(report)) throw new ProvisionError("hog_unreadable_output", `${what} did not print JSON`);
      return [];
    },

    /** A tool's input schema, or null when this hog has no such tool. */
    async schema(tool) {
      const result = await run(["api", "schema", tool]);
      if (result.exitCode !== 0) {
        if (hogErrorCode(result.stderr) === "unknown_tool") return null;
        throw failed(`hog api schema ${tool}`, result);
      }
      const schema = parseOutput(result.stdout, `hog api schema ${tool}`);
      if (!isObject(schema)) throw new ProvisionError("hog_unreadable_output", `hog api schema ${tool} did not print an object`);
      return schema;
    },

    /** Call a tool and return what hog printed. When this returns, hog has confirmed the call. */
    async send(tool, input) {
      const args = ["api", "call", tool, "-", ...(projectId === null ? [] : ["--project-id", projectId]), ...(dryRun ? ["--dry-run"] : [])];
      const result = await run(args, { input: JSON.stringify(input) });
      if (result.exitCode !== 0) throw failed(`hog api call ${tool}`, result);
      return result.stdout;
    },

    /** The result in what send() returned. */
    read(tool, stdout) {
      const what = `hog api call ${tool}`;
      return unwrapHogPayload(parseOutput(stdout, what), what);
    },

    async call(tool, input) {
      return this.read(tool, await this.send(tool, input));
    },
  };
}

const cleanText = text => (typeof text === "string" ? text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 200) : "unknown error");

// --- API tools and their schemas -----------------------------------------------

/** What we need, and the names hog versions have for it, newest first. */
const OPERATIONS = Object.freeze({
  listDashboards: ["dashboards-get-all"],
  getDashboard: ["dashboard-get"],
  createDashboard: ["dashboard-create"],
  updateDashboard: ["dashboard-update"],
  listInsights: ["insights-list", "insights-get-all"],
  createInsight: ["insight-create", "insight-create-from-query"],
  updateInsight: ["insight-update"],
  // Newer versions have no such tool: there an insight names its dashboards itself.
  attachInsight: ["add-insight-to-dashboard"],
});
const OPTIONAL_OPERATIONS = new Set(["attachInsight"]);

/** The input fields a schema names. hog abbreviates a nested object to a list, `fields`. */
function fieldNames(node) {
  if (!isObject(node)) return new Set();
  return new Set([
    ...Object.keys(isObject(node.properties) ? node.properties : {}),
    ...(Array.isArray(node.fields) ? node.fields : []),
    ...["variants", "anyOf", "oneOf", "allOf"].flatMap(key => (Array.isArray(node[key]) ? node[key].flatMap(variant => [...fieldNames(variant)]) : [])),
  ]);
}

const ID_NAMES = Object.freeze({ dashboard: ["dashboardId", "dashboard_id"], insight: ["insightId", "insight_id"] });

/** One API tool, and how to write its input for the schema this hog has. */
function describeTool(name, rawSchema) {
  const schema = [rawSchema, rawSchema.inputSchema, rawSchema.input_schema, rawSchema.input].find(node => isObject(node?.properties)) ?? rawSchema;
  const top = fieldNames(schema);
  // Without any list of fields the check is left to hog. An empty list means there are none.
  const isOpaque = top.size === 0 && !isObject(schema.properties);
  const inner = top.has("data") ? fieldNames(schema.properties?.data) : new Set();
  const unsupported = what => new ProvisionError("tool_schema_unsupported", `this hog's ${name} ${what}. Update hog, or this script`);

  /** Where a field goes: "top", "data", or null when the schema has no place for it. */
  const placeOf = field => {
    if (top.has(field)) return "top";
    if (top.has("data")) return inner.size === 0 || inner.has(field) ? "data" : null;
    return isOpaque ? "top" : null;
  };

  return {
    name,
    accepts: field => placeOf(field) !== null,
    /**
     * @param {{ ids?: { dashboard?: number, insight?: number }, fields?: object, need?: string[] }} parts
     *   A field that is not in `need` is left out when the schema does not have it.
     */
    input({ ids = {}, fields = {}, need = [] }) {
      const input = {};
      const put = (place, field, value) => {
        if (place === "top") input[field] = value;
        else (input.data ??= {})[field] = value;
      };
      const taken = new Set();
      for (const [kind, id] of Object.entries(ids)) {
        // Exact names first. "id" alone is whichever object is left.
        const field = [...ID_NAMES[kind], "id"].find(candidate => !taken.has(candidate) && (top.has(candidate) || inner.has(candidate)));
        if (field === undefined) throw unsupported(`takes no ${kind} ID`);
        taken.add(field);
        put(top.has(field) ? "top" : "data", field, schema.properties?.[field]?.type === "string" ? String(id) : id);
      }
      for (const [field, value] of Object.entries(fields)) {
        const place = placeOf(field);
        if (place !== null) put(place, field, value);
        else if (need.includes(field)) throw unsupported(`does not take "${field}"`);
      }
      const missing = (node, target) => (Array.isArray(node?.required) ? node.required : []).some(field => !Object.hasOwn(target, field));
      if (missing(schema, input) || (input.data && missing(schema.properties?.data, input.data))) {
        throw unsupported("requires a field this script does not know");
      }
      return input;
    },
  };
}

/** Find each operation's tool. Schemas are read once per run. */
async function resolveTools(hog) {
  const tools = {};
  for (const [operation, names] of Object.entries(OPERATIONS)) {
    tools[operation] = null;
    for (const name of names) {
      const schema = await hog.schema(name);
      if (schema === null) continue;
      tools[operation] = describeTool(name, schema);
      break;
    }
    if (tools[operation] === null && !OPTIONAL_OPERATIONS.has(operation)) {
      throw new ProvisionError("tool_unavailable", `this hog has no ${names.join(" or ")} tool. Update hog, or run \`hog api refresh\``);
    }
  }
  return tools;
}

// --- Inputs --------------------------------------------------------------------

/** Marque's tags added to those an object has, so that tags of your own stay. */
const mergeTags = (existing, tags) => [...new Set([...(Array.isArray(existing) ? existing.filter(tag => typeof tag === "string") : []), ...tags])];

/** Every write this script makes, as `[tool, input]`. */
function writeInputs(tools, blueprint) {
  const { name, description, tags, filters } = blueprint.dashboard;
  const insightFields = ({ query, ...panel }, existingTags, dashboards) => ({
    fields: {
      name: panel.name,
      description: panel.description,
      query,
      tags: mergeTags(existingTags, panel.tags),
      ...(dashboards === null ? {} : { dashboards }),
    },
    need: ["name", "query", "tags", "dashboards"],
  });
  return {
    createDashboard: () => [tools.createDashboard, tools.createDashboard.input({ fields: { name, description, tags, filters }, need: ["name", "tags"] })],
    updateDashboard: (id, existingTags) => [
      tools.updateDashboard,
      tools.updateDashboard.input({
        ids: { dashboard: id },
        fields: { name, description, tags: mergeTags(existingTags, tags), filters },
        need: ["name", "tags", "filters"],
      }),
    ],
    /** `dashboards` is every dashboard the insight belongs to, or null to leave that alone. */
    createInsight: (panel, dashboards) => [tools.createInsight, tools.createInsight.input(insightFields(panel, [], dashboards))],
    updateInsight: (panel, id, existingTags, dashboards) => [
      tools.updateInsight, tools.updateInsight.input({ ids: { insight: id }, ...insightFields(panel, existingTags, dashboards) }),
    ],
    attachInsight: (dashboard, insight) => [tools.attachInsight, tools.attachInsight.input({ ids: { dashboard, insight } })],
  };
}

/** One of each write with placeholder IDs. Throws when this hog's schemas cannot take them. */
function sampleWrites(tools, blueprint) {
  const writes = writeInputs(tools, blueprint);
  const placeholder = 1;
  const dashboards = tools.attachInsight ? null : [placeholder];
  return [
    writes.createDashboard(),
    writes.updateDashboard(placeholder, []),
    ...blueprint.panels.map(panel => writes.createInsight(panel, dashboards)),
    ...blueprint.panels.map(panel => writes.updateInsight(panel, placeholder, [], dashboards)),
    ...(tools.attachInsight ? [writes.attachInsight(placeholder, placeholder)] : []),
  ];
}

// --- Reading what exists -------------------------------------------------------

const PAGE_SIZE = 100;
const MAX_PAGES = 500;

/** A numeric ID as a number, or null. */
function parseId(value) {
  const id = typeof value === "string" && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** The same, or an error: an ID we cannot read must not reach a write. */
function readId(value, what) {
  const id = parseId(value);
  if (id === null) throw new ProvisionError("unexpected_response", `${what} returned no usable ID`);
  return id;
}

/** Every object that is not deleted. A list that may be incomplete is an error, because the guards depend on it. */
async function listAll(hog, tool, extra = {}) {
  const what = `hog api call ${tool.name}`;
  const paged = tool.accepts("limit") && tool.accepts("offset");
  const found = new Map();
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await hog.call(tool.name, tool.input({ fields: { ...(paged ? { limit: PAGE_SIZE, offset } : {}), ...extra } }));
    const rows = Array.isArray(body) ? body : body?.results;
    if (!Array.isArray(rows)) throw new ProvisionError("unexpected_response", `${what} returned no list`);
    const before = found.size;
    for (const row of rows) {
      const id = readId(row?.id, what);
      found.set(id, { ...row, id });
    }
    offset += rows.length;
    const hasNext = body.next !== undefined && body.next !== null;
    const isComplete = !hasNext && (!paged || rows.length === 0 || body.next === null || (Number.isSafeInteger(body.count) && offset >= body.count));
    // A server that ignores the offset repeats itself. Without a next page that is still everything.
    if (isComplete || (!hasNext && found.size === before)) return [...found.values()].filter(row => row.deleted !== true);
    if (!paged || found.size === before) break;
  }
  throw new ProvisionError("list_incomplete", `${what} did not return the whole list`);
}

const listDashboards = (hog, tools) => listAll(hog, tools.listDashboards);
const listInsights = (hog, tools) => listAll(hog, tools.listInsights, { include_dashboards: true });

/** What messages call the objects. */
const DASHBOARD_LABEL = "a dashboard with this title";
const insightLabel = ({ key }) => `the ${key} insight`;

const hasManagedTags = (row, tags) => Array.isArray(row.tags) && tags.every(tag => row.tags.includes(tag));

/**
 * The one object Marque manages under this name, or null when there is none and
 * the name is free. Anything else is refused. Once the managed object has the name,
 * something of yours with the same one is no conflict: the tags tell them apart.
 *
 * An insight may still have one of its `legacyNames`. It is then the same insight,
 * to be renamed in place: its ID, short ID, dashboards and tile stay. Any other
 * name, such as that of a copy, is not a match whatever its tags.
 */
function matchManaged(kind, rows, { name, tags, legacyNames = [] }, label) {
  const sameName = rows.filter(row => row.name === name);
  const managedExact = sameName.filter(row => hasManagedTags(row, tags));
  const managedLegacy = rows.filter(row => legacyNames.includes(row.name) && hasManagedTags(row, tags));
  const managed = [...managedExact, ...managedLegacy];
  if (managed.length > 1) {
    throw new ProvisionError(`ambiguous_${kind}_match`, `${managed.length} managed ${kind}s match ${label}. Rename or delete all but one in PostHog`);
  }
  // Neither a new object nor a rename may land on a name that something of yours already has.
  if (managedExact.length === 0 && sameName.length > 0) {
    throw new ProvisionError(`unmanaged_${kind}_conflict`, `${label} already exists without Marque's tags, and is left alone. Rename it in PostHog`);
  }
  return managed[0] ?? null;
}

/** The ID a tile gives for its insight, or undefined for a text, image or widget tile. */
function tileInsightId(tile) {
  if (isObject(tile.insight)) return tile.insight.id ?? tile.insight_id ?? null; // null is an insight we cannot identify
  return tile.insight ?? tile.insight_id ?? undefined;
}

/** The IDs of the insights on a dashboard. */
async function readAttached(hog, tools, dashboardId) {
  const { name } = tools.getDashboard;
  const what = `hog api call ${name}`;
  const body = await hog.call(name, tools.getDashboard.input({ ids: { dashboard: dashboardId } }));
  if (!Array.isArray(body?.tiles) || !body.tiles.every(isObject)) throw new ProvisionError("unexpected_response", `${what} returned no tiles`);
  const ids = body.tiles.filter(tile => tile.deleted !== true).map(tileInsightId);
  return new Set(ids.filter(id => id !== undefined).map(id => readId(id, what)));
}

/** The dashboards an insight is on. Writing that list replaces it, so an unknown one is an error. */
function readMemberships(row, label) {
  const list = Array.isArray(row.dashboards) ? row.dashboards.map(entry => entry?.id ?? entry)
    : Array.isArray(row.dashboard_tiles) ? row.dashboard_tiles.map(tile => tile?.dashboard_id)
      : null;
  if (list === null) {
    throw new ProvisionError("insight_dashboards_unknown", `hog does not say which dashboards ${label} is on. Add it to the dashboard in PostHog, then run again`);
  }
  return list.map(id => readId(id, label));
}

// --- Provisioning --------------------------------------------------------------

/** Refuse unless hog is logged in to exactly this project, and to this host when one is given. */
async function checkLogin(hog, { projectId, host }) {
  const status = await hog.authStatus();
  const isLoggedIn = status !== null && (status.authenticated ?? status.loggedIn ?? status.logged_in ?? status.status === "logged_in") === true;
  if (!isLoggedIn) throw new ProvisionError("not_authenticated", "hog is not logged in. Run `hog auth login`");
  const actual = status.projectId ?? status.project_id ?? status.project?.id;
  if (actual === undefined || actual === null) throw new ProvisionError("project_id_unverified", "hog does not say which project it is logged in to");
  if (String(actual) !== projectId) {
    throw new ProvisionError("project_id_mismatch", "hog is logged in to another project than --project-id. Run `hog auth login` for it, or set HOG_PROJECT_ID if you already have");
  }
  if (host !== null && typeof status.host === "string" && (!URL.canParse(status.host) || new URL(status.host).origin !== new URL(host).origin)) {
    throw new ProvisionError("host_mismatch", "hog is logged in to another host than --host");
  }
}

async function checkQueries(hog, panels) {
  for (const { key, standaloneSql } of panels) {
    const errors = await hog.checkQuery(standaloneSql, `hog query check for ${key}`);
    if (errors.length > 0) throw new ProvisionError("query_check_failed", `HogQL refuses the ${key} query: ${errors.slice(0, 3).join("; ")}`);
  }
}

async function dryRun(hog, blueprint, host) {
  if (blueprint.projectId !== null) await checkLogin(hog, { projectId: blueprint.projectId, host });
  await checkQueries(hog, blueprint.panels);
  const tools = await resolveTools(hog);
  const samples = sampleWrites(tools, blueprint);
  for (const [tool, input] of samples) {
    const result = await hog.call(tool.name, input);
    if (result?.valid !== true) throw new ProvisionError("input_check_failed", `hog did not confirm the input for ${tool.name}`);
  }
  return {
    projectVerified: blueprint.projectId !== null,
    queriesChecked: blueprint.panels.length,
    inputsChecked: samples.length,
    tools: [...new Set(Object.values(tools).filter(Boolean).map(({ name }) => name))],
    writes: 0,
  };
}

/** Everything `apply` needs to know, and every guard. Reads only. */
async function preflight(hog, blueprint, host) {
  await checkLogin(hog, { projectId: blueprint.projectId, host });
  await checkQueries(hog, blueprint.panels);
  const tools = await resolveTools(hog);
  sampleWrites(tools, blueprint);

  const dashboard = matchManaged("dashboard", await listDashboards(hog, tools), blueprint.dashboard, DASHBOARD_LABEL);
  const insights = await listInsights(hog, tools);
  const attached = dashboard === null ? new Set() : await readAttached(hog, tools, dashboard.id);
  const panels = blueprint.panels.map(panel => {
    const insight = matchManaged("insight", insights, panel, insightLabel(panel));
    const isAttached = insight !== null && attached.has(insight.id);
    const memberships = insight === null || isAttached || tools.attachInsight ? [] : readMemberships(insight, insightLabel(panel));
    return { panel, insight, isAttached, memberships };
  });
  return { tools, dashboard, panels };
}

async function apply(hog, blueprint, host, progress) {
  const { tools, dashboard, panels } = await preflight(hog, blueprint, host);
  const writes = writeInputs(tools, blueprint);

  const send = async ([tool, input]) => {
    progress.attempted += 1;
    const stdout = await hog.send(tool.name, input);
    progress.confirmed += 1;
    return stdout;
  };
  const write = async request => hog.read(request[0].name, await send(request));

  /**
   * Create one object and return its ID. When hog confirms the call but its answer
   * holds no ID, the object is looked up by its exact name and tags. It is never
   * created again: that could make a second one.
   */
  const create = async (request, kind, { name, tags }, label, list) => {
    const what = `hog api call ${request[0].name}`;
    const stdout = await send(request);
    let body = null;
    try {
      body = hog.read(request[0].name, stdout);
    } catch (error) {
      if (!(error instanceof ProvisionError)) throw error;
    }
    const id = parseId(body?.id);
    if (id === null) {
      const row = matchManaged(kind, await list(), { name, tags }, label);
      if (row === null) throw new ProvisionError("unexpected_response", `${what} returned no usable ID, and PostHog does not list ${label}`);
      return row.id;
    }
    // Without its tags the next run could not recognize it.
    if (Array.isArray(body.tags) && !tags.every(tag => body.tags.includes(tag))) {
      throw new ProvisionError("tags_not_saved", `${what} created ID ${id} without Marque's tags. Check that this project allows tags, then delete it in PostHog`);
    }
    return id;
  };

  let dashboardId = dashboard?.id;
  if (dashboard === null) {
    dashboardId = await create(writes.createDashboard(), "dashboard", blueprint.dashboard, DASHBOARD_LABEL, () => listDashboards(hog, tools));
  }
  // Newer versions of dashboard-create take no filters, so a new dashboard gets them here.
  if (dashboard !== null || !tools.createDashboard.accepts("filters")) {
    await write(writes.updateDashboard(dashboardId, dashboard?.tags));
  }

  const insights = [];
  for (const { panel, insight, isAttached, memberships } of panels) {
    const belongsTo = tools.attachInsight || isAttached ? null : [...new Set([...memberships, dashboardId])];
    let id = insight?.id;
    if (insight === null) {
      id = await create(writes.createInsight(panel, belongsTo), "insight", panel, insightLabel(panel), () => listInsights(hog, tools));
    } else {
      await write(writes.updateInsight(panel, id, insight.tags, belongsTo));
    }
    if (tools.attachInsight && !isAttached) await write(writes.attachInsight(dashboardId, id));
    insights.push({ key: panel.key, id, action: insight === null ? "created" : "updated", attached: isAttached ? "already" : "added" });
  }

  const attached = await readAttached(hog, tools, dashboardId);
  const absent = insights.filter(({ id }) => !attached.has(id)).map(({ key }) => key);
  if (absent.length > 0) throw new ProvisionError("attach_unverified", `the dashboard does not show: ${absent.join(", ")}`);
  return {
    projectVerified: true,
    queriesChecked: panels.length,
    dashboard: { id: dashboardId, name: blueprint.dashboard.name, action: dashboard === null ? "created" : "updated" },
    insights,
    writes: progress.confirmed,
  };
}

/**
 * Check a blueprint with hog, or create and update it in PostHog.
 * @param {object} options
 * @param {ReturnType<typeof buildPostHogDashboardBlueprint>} options.blueprint
 * @param {"dry-run" | "apply"} options.mode "apply" needs a blueprint with a projectId
 * @param {string | null} [options.host]
 * @param {ReturnType<typeof createHogRunner>} [options.runHog]
 * @returns {Promise<object>} what was checked or changed
 */
export async function provisionDashboard({ blueprint, mode, host = null, runHog = createHogRunner() }) {
  if (mode !== "dry-run" && mode !== "apply") throw usageError("mode must be dry-run or apply");
  const { projectId, siteId, environment } = blueprint;
  if (mode === "apply" && projectId === null) throw usageError("--apply needs --project-id");
  const hog = hogClient({ runHog, host, projectId, dryRun: mode === "dry-run" });
  const progress = { attempted: 0, confirmed: 0 };
  try {
    const result = mode === "dry-run" ? await dryRun(hog, blueprint, host) : await apply(hog, blueprint, host, progress);
    return { mode, siteId, environment, projectId, host, ...result };
  } catch (error) {
    if (error instanceof ProvisionError && progress.attempted > 0) {
      error.message += `. PostHog confirmed ${progress.confirmed} of ${progress.attempted} writes. Fix the cause and run the same command again: it continues with what exists`;
    }
    throw error;
  }
}

// --- Offline output ------------------------------------------------------------

/** What `--apply` would do, without running hog. */
function describePlan(blueprint, host) {
  const project = blueprint.projectId ?? "<PROJECT_ID>";
  const hog = (...args) => ["hog", ...globalArgs(host), ...args].join(" ");
  const call = (operation, when) => ({
    tools: OPERATIONS[operation],
    command: hog("api", "call", "<tool>", "-", "--project-id", project),
    when,
  });
  return {
    mode: "plan",
    siteId: blueprint.siteId,
    environment: blueprint.environment,
    projectId: blueprint.projectId,
    host,
    title: blueprint.dashboard.name,
    tags: blueprint.dashboard.tags,
    panelKeys: blueprint.panels.map(({ key }) => key),
    operations: {
      reads: [
        { command: hog("auth", "status"), when: "first, to check the project" },
        { command: hog("query", "check", "-"), when: "for each panel" },
        { command: hog("api", "schema", "<tool>"), when: "for each tool below" },
        call("listDashboards", "to find the managed dashboard"),
        call("listInsights", "to find the managed insights"),
        call("getDashboard", "to see which insights it has, before and after the writes"),
      ],
      writes: [
        call("createDashboard", "if there is no managed dashboard"),
        call("updateDashboard", "if there is one, or to set the filters of a new one"),
        call("createInsight", "for each panel without a managed insight"),
        call("updateInsight", "for each panel with one"),
        call("attachInsight", "for each insight not on the dashboard, if this hog has the tool"),
      ],
      deletes: [],
    },
    blueprint,
  };
}

const toJson = value => `${JSON.stringify(value, null, 2)}\n`;

async function emitFiles({ blueprint, emitTemplate, emitSql }) {
  const files = [[emitTemplate, () => toJson(blueprint)], [emitSql, () => renderStandaloneQueriesSql(blueprint)]].filter(([path]) => path !== null);
  for (const [path, render] of files) {
    try {
      await writeFile(path, render());
    } catch {
      throw new ProvisionError("write_failed", "could not write the output file");
    }
  }
  return { mode: "emit", siteId: blueprint.siteId, environment: blueprint.environment, written: files.map(([path]) => path) };
}

/**
 * CLI entry usable in-process.
 * @param {string[]} argv
 * @param {{ stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [io]
 * @param {{ runHog?: ReturnType<typeof createHogRunner> }} [options]
 * @returns {Promise<number>} exit code
 */
export async function runProvisioner(argv, io = {}, options = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  try {
    const parsed = parseProvisionArgs(argv);
    if (parsed.help) {
      stdout.write(PROVISION_HELP);
      return PROVISION_EXIT_CODES.ok;
    }
    const { mode, blueprint, host, hogBin, emitTemplate, emitSql } = parsed;
    let result;
    if ((emitTemplate ?? emitSql) !== null) result = await emitFiles(parsed);
    else if (mode === "plan") result = describePlan(blueprint, host);
    else result = await provisionDashboard({ blueprint, mode, host, runHog: options.runHog ?? createHogRunner(hogBin) });
    stdout.write(toJson(result));
    return PROVISION_EXIT_CODES.ok;
  } catch (error) {
    const { code, message, exitCode } = error instanceof ProvisionError ? error : new ProvisionError("internal_error", "internal error");
    const hint = code === "usage" ? "Run with --help for usage.\n" : "";
    stderr.write(`${TOOL}: ${code === "usage" ? "usage error" : code}: ${message}\n${hint}`);
    return exitCode;
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await runProvisioner(process.argv.slice(2));
