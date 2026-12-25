#!/usr/bin/env node
// A minimal self-hosted collector for analytics/http.mjs: one authenticated
// POST route that stores marque.response.v1 events durably before it answers.
// Node built-ins only. One process per data directory, held by a lock file.
//
// journal.jsonl is the authority: one {"k":<Idempotency-Key>,"e":<event>} line
// per stored event, for deduplication and recovery. events.jsonl holds the same
// events alone, in the same order, for `marque report`. An event is acknowledged
// only after both files are fsynced.
//
// With `observeAgents` it also takes marque.agent_observation.v1 events. They share
// the journal, but go to agent-observations.jsonl instead of events.jsonl, which
// stays a file of marque.response.v1 events only.
//
// With `includeActions` it also takes marque.action.v1 events. They share the
// journal too, and go to actions.jsonl. The two options are independent. Without its
// option, a schema is a 400, so it can never end up in events.jsonl.
//
// No token, path, URL, header, body or error text reaches a response, a log
// entry or an error message.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { link, lstat, mkdir, open as openFile, realpath, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { IDEMPOTENCY_KEY_HEADER, isValidBearerToken, isValidIdempotencyKey } from "../../analytics/http.mjs";
import {
  ACTION_EVENT_SCHEMA, AGENT_OBSERVATION_SCHEMA, canonicalizeActionEvent, canonicalizeAgentObservationEvent, canonicalizeEvent,
  EVENT_SCHEMA, isSafeRoutePath, validateActionEvent, validateAgentObservationEvent, validateEvent,
} from "../../analytics/schema.mjs";

export const DEFAULT_COLLECTOR_OPTIONS = Object.freeze({
  host: "127.0.0.1",
  port: 8787,
  ingestPath: "/v1/events",
  healthPath: "/healthz",
  maxBodyBytes: 4096,
  requestTimeoutMs: 5000,
  observeAgents: false,
  includeActions: false,
});

const MAX_BODY_BYTES_LIMIT = 1024 * 1024;
const MAX_REQUEST_TIMEOUT_MS = 60_000;
const MAX_TOKEN_FILE_BYTES = 4096 + 2; // the longest token and one line ending

const EXIT_CODES = Object.freeze({ ok: 0, error: 4, usage: 5 });

/** Every error this file throws, with its fixed message. */
const RUNTIME_ERRORS = Object.freeze({
  unsafe_data_dir: "the data directory must be a real directory, not a symlink or a file",
  unsafe_data_file: "files in the data directory must be regular files, not symlinks",
  data_dir_locked: "another collector uses the data directory, or left a .collector.lock that cannot be proven stale",
  corrupt_journal: "journal.jsonl has an invalid line; nothing was changed",
  corrupt_events: "events.jsonl does not match journal.jsonl; nothing was changed",
  storage_error: "could not read or write the data directory",
  token_file_error: "the token file must be a readable regular file, not a symlink",
  invalid_token: "the token must be 1 to 4096 visible ASCII characters without spaces",
  invalid_options: "a collector option is invalid",
  listen_failed: "could not listen on the configured host and port",
  internal_error: "internal error",
});
const USAGE_ERRORS = Object.freeze({
  token_on_command_line: "a token on the command line is visible to other users; use MARQUE_COLLECTOR_TOKEN or --token-file",
  unknown_option: "unknown option or argument",
  missing_value: "an option is missing its value",
  missing_data_dir: "set --data-dir or MARQUE_COLLECTOR_DATA_DIR",
  missing_token: "set MARQUE_COLLECTOR_TOKEN or --token-file",
  ambiguous_token: "set either MARQUE_COLLECTOR_TOKEN or --token-file, not both",
  invalid_port: "the port must be an integer from 0 to 65535",
  invalid_path: "--path must be a plain absolute path other than the health path",
  invalid_max_body_bytes: `--max-body-bytes must be an integer from 1 to ${MAX_BODY_BYTES_LIMIT}`,
});

/** The messages of `corrupt_events` when it is one of the other projections that is damaged. */
const CORRUPT_OBSERVATIONS = "agent-observations.jsonl does not match journal.jsonl; nothing was changed";
const CORRUPT_ACTIONS = "actions.jsonl does not match journal.jsonl; nothing was changed";

/** An expected failure. Its code and message are fixed and safe to print. */
export class CollectorError extends Error {
  /**
   * @param {string} code
   * @param {string} [message] another fixed text for the code
   */
  constructor(code, message) {
    const known = Object.hasOwn(RUNTIME_ERRORS, code) || Object.hasOwn(USAGE_ERRORS, code) ? code : "internal_error";
    super(message ?? RUNTIME_ERRORS[known] ?? USAGE_ERRORS[known]);
    this.name = "CollectorError";
    this.code = known;
  }
}

const asCollectorError = (error, fallback) => (error instanceof CollectorError ? error : new CollectorError(fallback));

const noop = () => undefined;
const sha256 = text => createHash("sha256").update(text).digest();
const sha256Hex = text => sha256(text).toString("hex");

/** Strict UTF-8 JSON. Throws on either kind of error. */
const parseJsonBytes = bytes => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

// ---------------------------------------------------------------------------
// Files

/**
 * Open a regular file without following a symlink, or return null when it does
 * not exist and `flags` does not create it.
 */
async function openRegularFile(path, flags, unsafeCode) {
  let handle;
  try {
    // lstat covers platforms without O_NOFOLLOW. O_NONBLOCK: a FIFO must be refused, not waited for.
    const existing = await lstat(path).catch(error => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (existing === null && !(flags & constants.O_CREAT)) return null;
    if (existing !== null && !existing.isFile()) throw new CollectorError(unsafeCode);
    handle = await openFile(path, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
    if (!(await handle.stat()).isFile()) throw new CollectorError(unsafeCode);
    return handle;
  } catch (error) {
    await handle?.close().catch(noop);
    throw error?.code === "ELOOP" ? new CollectorError(unsafeCode) : error;
  }
}

/** Create the directory if it is missing, and refuse a symlink or anything else in its place. */
async function prepareDirectory(dir) {
  const missing = await lstat(dir).then(() => false, error => {
    if (error?.code === "ENOENT") return true;
    throw error;
  });
  if (missing) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await syncDirectory(dirname(dir));
  }
  if (!(await lstat(dir)).isDirectory()) throw new CollectorError("unsafe_data_dir");
}

/** Make new directory entries durable where the platform can. */
async function syncDirectory(dir) {
  let handle;
  try {
    handle = await openFile(dir, constants.O_RDONLY);
    await handle.sync();
  } catch {
    // Some platforms cannot open or fsync a directory.
  } finally {
    await handle?.close().catch(noop);
  }
}

async function writeFully(handle, bytes, position) {
  for (let done = 0; done < bytes.byteLength; ) {
    const { bytesWritten } = await handle.write(bytes, done, bytes.byteLength - done, position + done);
    done += bytesWritten;
  }
}

// ---------------------------------------------------------------------------
// Lock

/** Real paths of the directories open in this process. */
const ACTIVE_DATA_DIRS = new Set();
const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EXDEV"]);
const MAX_LOCK_BYTES = 1024;

/** True only when the lock names another process on this host that no longer exists. */
function isStale(lock) {
  if (lock?.hostname !== hostname() || !Number.isInteger(lock.pid) || lock.pid <= 0 || lock.pid === process.pid) return false;
  try {
    process.kill(lock.pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH"; // EPERM means it is running as another user.
  }
}

/**
 * Exclusive use of a directory, by one store on one host. Node has no flock(),
 * so <dir>/.collector.lock names its holder. Whatever cannot be proven stale
 * counts as held.
 */
function createDirectoryLock(dir) {
  const lockPath = join(dir, ".collector.lock");
  const instanceId = randomUUID();
  const content = Buffer.from(JSON.stringify({ pid: process.pid, hostname: hostname(), instanceId }));
  let activeDir = null;

  /** Create a file with our identity. False when something is already there. */
  async function createExclusive(path) {
    let handle;
    try {
      handle = await openRegularFile(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, "unsafe_data_file");
      await writeFully(handle, content, 0);
      await handle.sync();
      return true;
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      throw error;
    } finally {
      await handle?.close().catch(noop);
    }
  }

  /** Put the lock in place in one step, so nobody reads a half-written one. False when it is held. */
  async function install() {
    const temporary = `${lockPath}.${instanceId}`;
    await createExclusive(temporary);
    try {
      await link(temporary, lockPath);
      return true;
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      if (NO_HARD_LINKS.has(error?.code)) return createExclusive(lockPath);
      throw error;
    } finally {
      await unlink(temporary).catch(noop);
    }
  }

  /** The current lock, or null when it is missing, unreadable or malformed. Refuses a symlink. */
  async function readLock() {
    let handle;
    try {
      handle = await openRegularFile(lockPath, constants.O_RDONLY, "unsafe_data_file");
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_LOCK_BYTES), 0, MAX_LOCK_BYTES, 0);
      return parseJsonBytes(buffer.subarray(0, bytesRead));
    } catch (error) {
      if (error instanceof CollectorError) throw error;
      return null;
    } finally {
      await handle?.close().catch(noop);
    }
  }

  /** Replace a dead holder's lock. One process at a time, so nobody removes a lock that was just installed. */
  async function reclaim(dead) {
    const reclaimPath = `${lockPath}.reclaim`;
    if (!(await createExclusive(reclaimPath))) return false;
    try {
      const current = await readLock();
      if (current?.instanceId !== dead.instanceId || !isStale(current)) return false;
      await unlink(lockPath);
      return await install();
    } finally {
      await unlink(reclaimPath).catch(noop);
    }
  }

  return {
    async acquire() {
      const real = await realpath(dir);
      if (ACTIVE_DATA_DIRS.has(real)) throw new CollectorError("data_dir_locked");
      ACTIVE_DATA_DIRS.add(real);
      activeDir = real;
      try {
        if (await install()) return;
        const holder = await readLock();
        if (!isStale(holder) || !(await reclaim(holder))) throw new CollectorError("data_dir_locked");
      } catch (error) {
        await this.release();
        throw error;
      }
    },

    /** Does nothing unless this instance holds the lock. */
    async release() {
      if (activeDir === null) return;
      const current = await readLock().catch(noop);
      if (current?.instanceId === instanceId) await unlink(lockPath).catch(noop);
      ACTIVE_DATA_DIRS.delete(activeDir);
      activeDir = null;
    },
  };
}

// ---------------------------------------------------------------------------
// Store

/** Whether a value says it has this schema. False when reading it throws: validateEvent() then refuses it. */
function hasSchema(value, schema) {
  try {
    return value?.schema === schema;
  } catch {
    return false;
  }
}
const isObservation = value => hasSchema(value, AGENT_OBSERVATION_SCHEMA);
const isAction = value => hasSchema(value, ACTION_EVENT_SCHEMA);

const RESPONSE_CONTRACT = Object.freeze({ validate: validateEvent, canonicalize: canonicalizeEvent });
const OBSERVATION_CONTRACT = Object.freeze({ validate: validateAgentObservationEvent, canonicalize: canonicalizeAgentObservationEvent });
const ACTION_CONTRACT = Object.freeze({ validate: validateActionEvent, canonicalize: canonicalizeActionEvent });

/**
 * How events are checked and written: marque.response.v1, and the schemas that are
 * turned on. Not validateAnalyticsEvent() and its siblings, which take every schema
 * of the contract, also one this store has no file for.
 */
function contractFor({ observeAgents, includeActions }) {
  const contractOf = value => {
    if (observeAgents && isObservation(value)) return OBSERVATION_CONTRACT;
    if (includeActions && isAction(value)) return ACTION_CONTRACT;
    return RESPONSE_CONTRACT;
  };
  const canonicalize = value => contractOf(value).canonicalize(value);
  return {
    validate: value => contractOf(value).validate(value),
    canonicalize,
    serialize(value) {
      const canonical = canonicalize(value);
      return canonical === null ? null : JSON.stringify(canonical);
    },
  };
}

/** Which schema a canonical line has. `schema` is always its first key. */
const RESPONSE_PREFIX = `{"schema":${JSON.stringify(EVENT_SCHEMA)},`;
const OBSERVATION_PREFIX = `{"schema":${JSON.stringify(AGENT_OBSERVATION_SCHEMA)},`;
const ACTION_PREFIX = `{"schema":${JSON.stringify(ACTION_EVENT_SCHEMA)},`;
const isResponseLine = canonicalLine => canonicalLine.startsWith(RESPONSE_PREFIX);
const isObservationLine = canonicalLine => canonicalLine.startsWith(OBSERVATION_PREFIX);
const isActionLine = canonicalLine => canonicalLine.startsWith(ACTION_PREFIX);

const encodeEvent = canonicalLine => Buffer.from(`${canonicalLine}\n`);
const encodeRecord = (key, canonicalLine) => Buffer.from(`{"k":${JSON.stringify(key)},"e":${canonicalLine}}\n`);

/** The newline-terminated lines of `bytes`, newline included, and the offset where the last one ends. */
function completeLines(bytes) {
  const lines = [];
  let end = 0;
  for (let newline; (newline = bytes.indexOf(0x0a, end)) !== -1; end = newline + 1) {
    lines.push(bytes.subarray(end, newline + 1));
  }
  return { lines, end };
}

/**
 * The event text in a journal line, exactly as commit() wrote it, or null when
 * commit() cannot have written that line. Comparing bytes also rejects extra
 * keys, spacing and a BOM. Collectors from before `metrics` kept the sender's
 * key order, so a base event may have its keys in any order. Nothing newer may.
 */
function journaledLine(line, { k: key, e: event }, canonicalLine) {
  if (encodeRecord(key, canonicalLine).equals(line)) return canonicalLine;
  if (event.schema !== EVENT_SCHEMA || Object.hasOwn(event, "metrics") || Object.hasOwn(event, "agent")) return null;
  const storedLine = JSON.stringify(event);
  return encodeRecord(key, storedLine).equals(line) ? storedLine : null;
}

/**
 * Rebuild the dedup index and what each projection must hold. Any bad complete
 * line, wherever it is, is corruption. So is an observation or action that
 * `serialize` does not take: a collector must not drop events it has confirmed.
 */
function parseJournal(bytes, serialize) {
  const committed = new Map(); // key -> digest
  const projectedEvents = [];
  const projectedObservations = [];
  const projectedActions = [];
  const { lines, end } = completeLines(bytes);
  for (const line of lines) {
    let record;
    try {
      record = parseJsonBytes(line);
    } catch {
      throw new CollectorError("corrupt_journal");
    }
    const canonicalLine = serialize(record?.e);
    if (canonicalLine === null || !isValidIdempotencyKey(record.k)) throw new CollectorError("corrupt_journal");
    const storedLine = journaledLine(line, record, canonicalLine);
    if (storedLine === null) throw new CollectorError("corrupt_journal");
    // Always of the canonical order, so a retry is a duplicate whatever order either one has.
    const digest = sha256Hex(canonicalLine);
    const known = committed.get(record.k);
    if (known === digest) continue;
    if (known !== undefined) throw new CollectorError("corrupt_journal");
    committed.set(record.k, digest);
    // A projection has the same bytes as the journal.
    if (isObservationLine(canonicalLine)) projectedObservations.push(storedLine);
    else if (isActionLine(canonicalLine)) projectedActions.push(storedLine);
    else projectedEvents.push(storedLine);
  }
  return { committed, projectedEvents, projectedObservations, projectedActions, end };
}

/** Check that the complete lines of a projection are exactly the first of the events it must hold, byte for byte. */
function verifyProjection(bytes, projected, message) {
  const { lines, end } = completeLines(bytes);
  const matches = lines.every((line, i) => i < projected.length && encodeEvent(projected[i]).equals(line));
  if (!matches) throw new CollectorError("corrupt_events", message);
  return { verifiedCount: lines.length, end };
}

/** What a commit does to each file. Tests replace these to inject faults and delays. */
const DEFAULT_FS_OPS = Object.freeze({
  writeJournal: writeFully,
  syncJournal: handle => handle.sync(),
  writeEvents: writeFully,
  syncEvents: handle => handle.sync(),
  writeObservations: writeFully,
  syncObservations: handle => handle.sync(),
  writeActions: writeFully,
  syncActions: handle => handle.sync(),
});

/**
 * The durable event store. Call open() before commit(). A directory that another
 * store has open is refused.
 * @param {object} options
 * @param {string} options.dataDir created if missing
 * @param {boolean} [options.observeAgents] also store marque.agent_observation.v1
 *   events, in agent-observations.jsonl. Without it, a journal that holds one is refused
 * @param {boolean} [options.includeActions] the same for marque.action.v1 events, in actions.jsonl
 * @param {Partial<typeof DEFAULT_FS_OPS>} [options.fsOps]
 */
export function createCollectorStore({
  dataDir,
  observeAgents = DEFAULT_COLLECTOR_OPTIONS.observeAgents,
  includeActions = DEFAULT_COLLECTOR_OPTIONS.includeActions,
  fsOps,
} = {}) {
  if (typeof dataDir !== "string" || dataDir === "") throw new CollectorError("missing_data_dir");
  if (typeof observeAgents !== "boolean" || typeof includeActions !== "boolean") throw new CollectorError("invalid_options");
  const { serialize } = contractFor({ observeAgents, includeActions });
  const dir = resolvePath(dataDir); // Also drops a trailing slash, which would make lstat follow a symlink.
  const ops = { ...DEFAULT_FS_OPS, ...fsOps };
  const lock = createDirectoryLock(dir);

  // `offset` is the committed size. `dirty` means bytes past it may remain from a failed append.
  const newFile = (name, write, sync) => ({ path: join(dir, name), handle: null, offset: 0, dirty: false, write, sync });
  const journal = newFile("journal.jsonl", ops.writeJournal, ops.syncJournal);
  const events = newFile("events.jsonl", ops.writeEvents, ops.syncEvents);
  const observations = observeAgents ? newFile("agent-observations.jsonl", ops.writeObservations, ops.syncObservations) : null;
  const actions = includeActions ? newFile("actions.jsonl", ops.writeActions, ops.syncActions) : null;
  const files = [journal, events, observations, actions].filter(file => file !== null);

  let isOpen = false;
  let committed = new Map(); // key -> digest, for events durable in the journal and their projection
  // key -> { digest, canonicalLine }, in journal order: durable in the journal, not yet in their projection
  const pendingProjection = new Map();
  const inFlight = new Map(); // key -> { digest, promise }
  let writeChain = Promise.resolve();

  async function closeFiles() {
    for (const file of files) {
      const { handle } = file;
      file.handle = null;
      await handle?.close().catch(noop);
    }
  }

  /** The current bytes of an existing file, or null when it does not exist. */
  async function readExisting(file) {
    file.handle = await openRegularFile(file.path, constants.O_RDWR, "unsafe_data_file");
    return file.handle === null ? null : file.handle.readFile();
  }

  async function createIfMissing(file) {
    const flags = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL;
    file.handle ??= await openRegularFile(file.path, flags, "unsafe_data_file");
  }

  /**
   * Keep the first `end` bytes and make them durable. Always fsyncs: a process
   * killed before its own fsync leaves lines that are readable but not yet
   * durable, and a retry of one of them is about to be acknowledged.
   * @returns {Promise<number>} how many bytes were dropped
   */
  async function keepPrefix(file, size, end) {
    if (size > end) await file.handle.truncate(end);
    await file.handle.sync();
    file.offset = end;
    file.dirty = false;
    return size - end;
  }

  /** Compare a projection with the journal, changing nothing. Returns what restoreProjection() needs. */
  function checkProjection(file, bytes, projected, hasJournal, message) {
    const { verifiedCount, end } = verifyProjection(bytes ?? Buffer.alloc(0), projected, message);
    // The journal is always created first, so no crash leaves events without one.
    if (!hasJournal && bytes?.byteLength > 0) throw new CollectorError("corrupt_events", message);
    return { file, size: bytes?.byteLength ?? 0, end, missing: projected.slice(verifiedCount) };
  }

  /** Drop the unfinished last line of a projection and add what the journal has beyond it. */
  async function restoreProjection({ file, size, end, missing }) {
    await createIfMissing(file);
    const truncatedBytes = await keepPrefix(file, size, end);
    const replay = Buffer.concat(missing.map(encodeEvent));
    await writeFully(file.handle, replay, file.offset);
    await file.handle.sync();
    file.offset += replay.byteLength;
    return { truncatedBytes, replayed: missing.length };
  }

  async function recover() {
    // Check every file in full before changing any.
    const journalBytes = await readExisting(journal);
    const eventsBytes = await readExisting(events);
    const observationsBytes = observations === null ? null : await readExisting(observations);
    const actionsBytes = actions === null ? null : await readExisting(actions);
    const parsed = parseJournal(journalBytes ?? Buffer.alloc(0), serialize);
    const hasJournal = journalBytes !== null;
    const checkedEvents = checkProjection(events, eventsBytes, parsed.projectedEvents, hasJournal);
    const checkedObservations = observations === null
      ? null
      : checkProjection(observations, observationsBytes, parsed.projectedObservations, hasJournal, CORRUPT_OBSERVATIONS);
    const checkedActions = actions === null
      ? null
      : checkProjection(actions, actionsBytes, parsed.projectedActions, hasJournal, CORRUPT_ACTIONS);

    await createIfMissing(journal);
    const journalTruncatedBytes = await keepPrefix(journal, journalBytes?.byteLength ?? 0, parsed.end);
    const restoredEvents = await restoreProjection(checkedEvents);
    const restoredObservations = checkedObservations === null ? null : await restoreProjection(checkedObservations);
    const restoredActions = checkedActions === null ? null : await restoreProjection(checkedActions);
    await syncDirectory(dir);

    committed = parsed.committed;
    pendingProjection.clear();
    return {
      events: committed.size,
      journalTruncatedBytes,
      eventsTruncatedBytes: restoredEvents.truncatedBytes,
      eventsReplayed: restoredEvents.replayed,
      ...(restoredObservations !== null && {
        observationsTruncatedBytes: restoredObservations.truncatedBytes,
        observationsReplayed: restoredObservations.replayed,
      }),
      ...(restoredActions !== null && {
        actionsTruncatedBytes: restoredActions.truncatedBytes,
        actionsReplayed: restoredActions.replayed,
      }),
    };
  }

  /** Append and fsync, or put the file back as it was and throw. */
  async function append(file, bytes) {
    try {
      if (file.dirty) await rollBack(file);
      // Another writer changed the file. Neither write nor roll back: both could destroy its bytes.
      if ((await file.handle.stat()).size !== file.offset) throw new CollectorError("storage_error");
      file.dirty = true;
      await file.write(file.handle, bytes, file.offset);
      await file.sync(file.handle);
      file.offset += bytes.byteLength;
      file.dirty = false;
    } catch {
      // If this fails too, the next append tries again before it writes.
      if (file.dirty) await rollBack(file).catch(noop);
      throw new CollectorError("storage_error");
    }
  }

  async function rollBack(file) {
    await file.handle.truncate(file.offset);
    await file.sync(file.handle);
    file.dirty = false;
  }

  /** The file for a line that commit() or parseJournal() has let through. */
  function projectionFor(canonicalLine) {
    if (isObservationLine(canonicalLine)) return observations;
    return isActionLine(canonicalLine) ? actions : events;
  }

  /** Copy journaled events to their projections in journal order. A failure leaves the rest pending. */
  async function flushPending() {
    while (pendingProjection.size > 0) {
      const [key, { digest, canonicalLine }] = pendingProjection.entries().next().value;
      await append(projectionFor(canonicalLine), encodeEvent(canonicalLine));
      committed.set(key, digest); // Before the delete, so commit() always finds the key in one of them.
      pendingProjection.delete(key);
    }
  }

  /** Runs alone, on writeChain. */
  async function persist(key, digest, canonicalLine) {
    if (committed.has(key)) return { status: committed.get(key) === digest ? "duplicate" : "conflict" };
    await flushPending();
    // An earlier attempt journaled this key but failed on its projection, so nobody was told it is stored.
    if (committed.has(key)) return { status: committed.get(key) === digest ? "created" : "conflict" };
    await append(journal, encodeRecord(key, canonicalLine));
    pendingProjection.set(key, { digest, canonicalLine });
    await flushPending();
    return { status: "created" };
  }

  return {
    journalPath: journal.path,
    eventsPath: events.path,
    observationsPath: observations?.path ?? null,
    actionsPath: actions?.path ?? null,

    /**
     * Lock the directory, then recover and open the files. Only an unterminated
     * final line is dropped. Any other damage throws and leaves every file as it
     * was. `events` counts all stored events. The `observations` fields are only there
     * with `observeAgents`, and the `actions` fields only with `includeActions`.
     * @returns {Promise<{ events: number, journalTruncatedBytes: number, eventsTruncatedBytes: number, eventsReplayed: number,
     *   observationsTruncatedBytes?: number, observationsReplayed?: number,
     *   actionsTruncatedBytes?: number, actionsReplayed?: number }>}
     */
    async open() {
      try {
        await prepareDirectory(dir);
        await lock.acquire(); // Outside the cleanup below: a refused open must not close what is already open.
        try {
          const recovery = await recover();
          isOpen = true;
          return recovery;
        } catch (error) {
          await closeFiles();
          await lock.release();
          throw error;
        }
      } catch (error) {
        throw asCollectorError(error, "storage_error");
      }
    },

    /**
     * Store one event under its key. Resolves once the event is durable in the
     * journal and its projection, and rejects when it is not.
     * @param {string} key a valid Idempotency-Key
     * @param {string} canonicalLine a marque.response.v1 event in canonical key order, as from
     *   serializeEvent(), or with `observeAgents` also a marque.agent_observation.v1, or with
     *   `includeActions` also a marque.action.v1. Rejects for any other
     * @returns {Promise<{ status: "created" | "duplicate" | "conflict" }>}
     */
    async commit(key, canonicalLine) {
      if (!isOpen) throw new CollectorError("storage_error");
      // Journaling it would leave a directory that this store cannot open again.
      const isStorable = typeof canonicalLine === "string" && (
        isResponseLine(canonicalLine) ||
        (observations !== null && isObservationLine(canonicalLine)) ||
        (actions !== null && isActionLine(canonicalLine))
      );
      if (!isStorable) throw new CollectorError("storage_error");
      const digest = sha256Hex(canonicalLine);
      if (committed.has(key)) return { status: committed.get(key) === digest ? "duplicate" : "conflict" };
      // The journaled event owns the key. A different one must not become the leader that its retries are compared with.
      const pending = pendingProjection.get(key);
      if (pending !== undefined && pending.digest !== digest) return { status: "conflict" };

      const leader = inFlight.get(key);
      if (leader !== undefined) {
        if (leader.digest !== digest) return { status: "conflict" };
        const { status } = await leader.promise; // Rejects if the leader failed: a follower never confirms alone.
        return { status: status === "conflict" ? "conflict" : "duplicate" };
      }

      // No await between the checks above and this registration.
      const promise = writeChain.then(() => persist(key, digest, canonicalLine));
      writeChain = promise.then(noop, noop);
      inFlight.set(key, { digest, promise });
      try {
        return await promise;
      } finally {
        inFlight.delete(key);
      }
    },

    /** Refuse new commits, finish the queued ones, close the files and release the lock. */
    async close() {
      isOpen = false;
      await writeChain;
      await closeFiles();
      await lock.release();
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP

const BASE_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
});

const AUTHORIZATION = /^Bearer ([\x21-\x7e]{1,4096})$/i;
const JSON_CONTENT_TYPE = /^application\/json\s*(?:;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*)?$/i;

/** Requests the HTTP parser refuses before they reach a route: [status, status text, error]. */
const PARSER_ERRORS = new Map([
  ["HPE_INVALID_CONTENT_LENGTH", [400, "Bad Request", "invalid_content_length"]],
  ["HPE_HEADER_OVERFLOW", [431, "Request Header Fields Too Large", "headers_too_large"]],
  ["ERR_HTTP_REQUEST_TIMEOUT", [408, "Request Timeout", "request_timeout"]],
]);
const DEFAULT_PARSER_ERROR = [400, "Bad Request", "bad_request"];

/** The value of a header sent exactly once, else null. */
function singleHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : null;
}

const reject = (status, error, { headers, reason } = {}) => ({ status, outcome: "rejected", error, reason, headers });
const methodNotAllowed = allow => reject(405, "method_not_allowed", { headers: { Allow: allow } });

/** The body as `{ bytes }`, a rejection as `{ rejection }`, or null when the client went away. */
function readBody(req, maxBodyBytes, timeoutMs) {
  return new Promise(resolve => {
    let chunks = [];
    let total = 0;
    const finish = result => {
      clearTimeout(timer);
      chunks = null; // Later data is discarded.
      resolve(result);
    };
    const timer = setTimeout(() => finish({ rejection: reject(408, "request_timeout") }), timeoutMs);
    req.on("data", chunk => {
      if (chunks === null) return;
      total += chunk.byteLength;
      if (total > maxBodyBytes) finish({ rejection: reject(413, "payload_too_large") });
      else chunks.push(chunk);
    });
    req.on("end", () => finish(chunks === null ? null : { bytes: Buffer.concat(chunks) }));
    req.on("error", () => finish(null));
    req.on("close", () => finish(null)); // After "end" this changes nothing.
  });
}

const isIntegerIn = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

function checkServerOptions({
  host, port, ingestPath, healthPath, maxBodyBytes, requestTimeoutMs, observeAgents, includeActions, onLog,
}) {
  return (
    typeof observeAgents === "boolean" &&
    typeof includeActions === "boolean" &&
    typeof host === "string" && host !== "" &&
    isIntegerIn(port, 0, 65_535) &&
    isSafeRoutePath(ingestPath) &&
    (healthPath === null || isSafeRoutePath(healthPath)) &&
    ingestPath !== healthPath &&
    isIntegerIn(maxBodyBytes, 1, MAX_BODY_BYTES_LIMIT) &&
    isIntegerIn(requestTimeoutMs, 1, MAX_REQUEST_TIMEOUT_MS) &&
    (onLog === undefined || typeof onLog === "function")
  );
}

const isOptionalFunction = value => value === undefined || typeof value === "function";

/**
 * The file store for `dataDir`, or the caller's `store` with its optional parts
 * filled in. Errors a custom open() or close() throws are replaced, since their
 * text could hold a URL or a credential. ingest() does the same for commit().
 */
function resolveStore({ store, dataDir, observeAgents, includeActions, fsOps }) {
  if (store === undefined) return createCollectorStore({ dataDir, observeAgents, includeActions, fsOps });
  const isUsable =
    store !== null && typeof store === "object" &&
    typeof store.commit === "function" && isOptionalFunction(store.open) && isOptionalFunction(store.close);
  // Both would leave the caller believing that dataDir is written to.
  if (!isUsable || dataDir !== undefined) throw new CollectorError("invalid_options");

  const guarded = async call => {
    try {
      return await call();
    } catch (error) {
      throw asCollectorError(error, "storage_error");
    }
  };
  const nothingRecovered = { events: 0, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0 };
  return {
    journalPath: store.journalPath ?? null,
    eventsPath: store.eventsPath ?? null,
    observationsPath: store.observationsPath ?? null,
    actionsPath: store.actionsPath ?? null,
    open: () => guarded(() => (store.open === undefined ? nothingRecovered : store.open())),
    commit: (key, canonicalLine, event) => store.commit(key, canonicalLine, event),
    close: () => guarded(() => store.close?.()),
  };
}

/**
 * Where a collector puts its events, when that is not a data directory.
 *
 * commit() gets a valid key, the event from serializeEvent() and the validated
 * event, both in canonical key order and with `metrics` and `agent` if they were
 * sent, after every request check has passed. It resolves to "created" or
 * "duplicate" only once the event is durable: these become the ACK, after which
 * the sender forgets the event. Anything else but "conflict" is a 503, so the
 * sender retries. With `observeAgents` the event can also be a
 * marque.agent_observation.v1, and with `includeActions` a marque.action.v1: tell
 * them apart by `schema`.
 *
 * close() may run while a commit() is still pending, and should wait for it. An
 * open() that rejects cleans up after itself.
 * @typedef {object} CollectorStore
 * @property {(key: string, canonicalLine: string, event: object) =>
 *   Promise<{ status: "created" | "duplicate" | "conflict" }>} commit
 * @property {() => unknown} [open] runs before listening; listen() returns its result as `recovery`
 * @property {() => unknown} [close]
 * @property {string} [journalPath]
 * @property {string} [eventsPath]
 * @property {string} [observationsPath]
 * @property {string} [actionsPath]
 */

/**
 * The collector: POST <ingestPath> and GET <healthPath>, nothing else.
 * @param {object} options
 * @param {string} [options.dataDir] required unless `store` is given
 * @param {CollectorStore} [options.store] used instead of the files in `dataDir`; giving both is an error
 * @param {string} options.token the ingest-only bearer token
 * @param {string} [options.host]
 * @param {number} [options.port] 0 picks a free port
 * @param {string} [options.ingestPath]
 * @param {string | null} [options.healthPath] null disables the health check
 * @param {number} [options.maxBodyBytes]
 * @param {number} [options.requestTimeoutMs] limit for receiving one request body
 * @param {boolean} [options.observeAgents] also accept marque.agent_observation.v1 events. By default they
 *   are a 400, like any other event that is not a marque.response.v1
 * @param {boolean} [options.includeActions] the same for marque.action.v1 events
 * @param {(entry: { method: string | null, route: string, status: number | null, outcome: string,
 *   error: string | null, reason: string | null, durationMs: number }) => unknown} [options.onLog]
 * @param {Partial<typeof DEFAULT_FS_OPS>} [options.fsOps] fault injection for tests
 */
export function createCollectorServer(options) {
  const config = { ...DEFAULT_COLLECTOR_OPTIONS, ...options };
  if (!isValidBearerToken(config.token)) throw new CollectorError("invalid_token");
  if (!checkServerOptions(config)) throw new CollectorError("invalid_options");
  const { host, port, ingestPath, healthPath, maxBodyBytes, requestTimeoutMs, onLog } = config;
  const expectedDigest = sha256(config.token);
  const { validate, canonicalize, serialize } = contractFor(config);
  const store = resolveStore(config);
  const activeResponses = new WeakMap(); // socket -> how many of its requests are not fully received and answered
  let closing = null;

  function log({ method = null, route = "unknown", status = null, outcome, error = null, reason = null, durationMs = 0 }) {
    try {
      const result = onLog?.({ method, route, status, outcome, error, reason, durationMs });
      if (typeof result?.then === "function") Promise.resolve(result).then(noop, noop);
    } catch {
      // Logging must not affect ingestion.
    }
  }

  function isAuthorized(req) {
    const presented = AUTHORIZATION.exec(singleHeader(req, "authorization") ?? "")?.[1];
    return presented !== undefined && timingSafeEqual(sha256(presented), expectedDigest);
  }

  /** The response to one POST, or null when the client went away before sending it all. */
  async function ingest(req) {
    if (!isAuthorized(req)) return reject(401, "unauthorized", { headers: { "WWW-Authenticate": "Bearer" } });

    if (!JSON_CONTENT_TYPE.test(singleHeader(req, "content-type") ?? "")) return reject(415, "unsupported_media_type");
    const hasEncoding = req.headersDistinct["content-encoding"] !== undefined;
    if (hasEncoding && singleHeader(req, "content-encoding")?.toLowerCase() !== "identity") {
      return reject(415, "unsupported_content_encoding");
    }
    const key = singleHeader(req, "idempotency-key");
    if (!isValidIdempotencyKey(key)) return reject(400, "invalid_idempotency_key");
    const declaredLength = req.headers["content-length"];
    if (declaredLength !== undefined) {
      if (!/^\d+$/.test(declaredLength)) return reject(400, "invalid_content_length");
      if (Number(declaredLength) > maxBodyBytes) return reject(413, "payload_too_large");
    }

    const body = await readBody(req, maxBodyBytes, requestTimeoutMs);
    if (body === null) return null;
    if (body.rejection) return body.rejection;

    let given;
    try {
      given = parseJsonBytes(body.bytes);
    } catch {
      return reject(400, "invalid_json");
    }
    const check = validate(given);
    if (!check.ok) return reject(400, "invalid_event", { reason: check.reason });
    // One key order, also inside `metrics` and `agent`: a retry may order its JSON differently.
    const event = canonicalize(given);

    let status;
    try {
      status = (await store.commit(key, serialize(event), event))?.status;
    } catch {
      // Handled below, like any answer that is not a known status.
    }
    if (status === "conflict") return reject(409, "idempotency_conflict");
    if (status !== "created" && status !== "duplicate") return { status: 503, outcome: "failed", error: "storage_unavailable" };
    // The only two responses that carry the key, which is what createHttpSink takes as the ACK.
    return {
      status: status === "created" ? 201 : 200,
      outcome: status,
      body: { ok: true, duplicate: status === "duplicate" },
      headers: { [IDEMPOTENCY_KEY_HEADER]: key },
    };
  }

  function respond(req, route) {
    if (route === "ingest") return req.method === "POST" ? ingest(req) : methodNotAllowed("POST");
    if (route === "health") return req.method === "GET" ? { status: 200, outcome: "ok", body: { ok: true } } : methodNotAllowed("GET");
    return reject(404, "not_found");
  }

  /** Whether Node can discard the rest of the request cheaply and reuse the connection. */
  function canKeepAlive(req, status) {
    if (closing !== null || status === 408) return false;
    if (req.complete) return true;
    return req.headers["transfer-encoding"] === undefined && Number(req.headers["content-length"] ?? 0) <= maxBodyBytes;
  }

  /** Count a request on its socket until its response is done and its body, if refused early, has arrived. */
  function trackResponse(socket, req, res) {
    activeResponses.set(socket, (activeResponses.get(socket) ?? 0) + 1);
    let open = 2;
    const release = () => {
      if (--open > 0) return;
      const count = activeResponses.get(socket) - 1;
      if (count > 0) activeResponses.set(socket, count);
      else activeResponses.delete(socket);
    };
    res.once("close", release);
    req.once("close", release);
  }

  async function handle(req, res) {
    const startedAt = performance.now();
    const { socket } = req;
    if (socket) trackResponse(socket, req, res);
    const path = req.url.split("?", 1)[0];
    const route = path === ingestPath ? "ingest" : path === healthPath ? "health" : "unknown";
    let result;
    try {
      result = await respond(req, route);
    } catch {
      result = { status: 500, outcome: "failed", error: "internal_error" };
    }
    if (result !== null && !res.destroyed && !socket?.destroyed) {
      const { status, error, reason, headers } = result;
      const text = JSON.stringify(result.body ?? { ok: false, error, reason }); // An undefined reason is left out.
      res.writeHead(status, {
        ...BASE_HEADERS,
        "Content-Length": Buffer.byteLength(text),
        ...(canKeepAlive(req, status) ? {} : { Connection: "close" }),
        ...headers,
      });
      res.end(text);
    }
    log({
      ...(result ?? { outcome: "aborted" }),
      method: ["GET", "POST"].includes(req.method) ? req.method : "OTHER",
      route,
      durationMs: Math.round(performance.now() - startedAt),
    });
  }

  const server = createServer(
    // Backstops for slow headers and for bodies discarded after an early rejection.
    { headersTimeout: requestTimeoutMs, requestTimeout: requestTimeoutMs * 2, connectionsCheckingInterval: requestTimeoutMs },
    handle,
  );

  server.on("clientError", (parserError, socket) => {
    // An error here must not read as the answer to a request still being received, stored or answered.
    if (!socket.writable || (activeResponses.get(socket) ?? 0) > 0) {
      socket.destroy();
      return;
    }
    const [status, statusText, error] = PARSER_ERRORS.get(parserError?.code) ?? DEFAULT_PARSER_ERROR;
    const text = JSON.stringify({ ok: false, error });
    const headers = { ...BASE_HEADERS, "Content-Length": Buffer.byteLength(text), Connection: "close" };
    const head = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
    socket.end(`HTTP/1.1 ${status} ${statusText}\r\n${head}\r\n${text}`, () => socket.destroy());
    log({ status, outcome: "rejected", error });
  });

  return {
    server,
    journalPath: store.journalPath,
    eventsPath: store.eventsPath,
    observationsPath: store.observationsPath,
    actionsPath: store.actionsPath,

    /** Recover the store, then start listening. */
    async listen() {
      const recovery = await store.open();
      try {
        await new Promise((resolve, fail) => {
          server.once("error", fail);
          server.listen({ host, port }, () => {
            server.off("error", fail);
            resolve();
          });
        });
      } catch {
        await store.close().catch(noop);
        throw new CollectorError("listen_failed");
      }
      const origin = `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}`;
      return { origin, url: `${origin}${ingestPath}`, port: server.address().port, recovery };
    },

    /** Stop accepting requests, finish those in progress and close the store. */
    close() {
      closing ??= (async () => {
        const force = setTimeout(() => server.closeAllConnections(), requestTimeoutMs);
        await new Promise(resolve => { server.close(resolve); });
        clearTimeout(force);
        await store.close();
      })();
      return closing;
    },
  };
}

// ---------------------------------------------------------------------------
// CLI

const HELP = `Usage:
  MARQUE_COLLECTOR_TOKEN=<token> node collector.mjs --data-dir <dir> [options]

Receives marque.response.v1 events over HTTP and stores them in
<dir>/events.jsonl, which \`marque report\` reads.

Options:
  --data-dir <dir>       where events are stored (or MARQUE_COLLECTOR_DATA_DIR)
  --token-file <path>    read the token from a file instead of MARQUE_COLLECTOR_TOKEN
  --host <host>          default ${DEFAULT_COLLECTOR_OPTIONS.host} (or MARQUE_COLLECTOR_HOST)
  --port <port>          default ${DEFAULT_COLLECTOR_OPTIONS.port} (or MARQUE_COLLECTOR_PORT)
  --path <path>          default ${DEFAULT_COLLECTOR_OPTIONS.ingestPath}
  --max-body-bytes <n>   default ${DEFAULT_COLLECTOR_OPTIONS.maxBodyBytes}
  --observe-agents       also accept marque.agent_observation.v1 events, and store
                         them in <dir>/agent-observations.jsonl
  --include-actions      also accept marque.action.v1 events, and store them in
                         <dir>/actions.jsonl
  -h, --help             Show this help

Exit codes:
  0 ok   4 error   5 usage
`;

const OPTION_NAMES = new Map([
  ["--data-dir", "dataDir"],
  ["--token-file", "tokenFile"],
  ["--host", "host"],
  ["--port", "port"],
  ["--path", "ingestPath"],
  ["--max-body-bytes", "maxBodyBytes"],
]);
/** Options that take no value. */
const FLAG_NAMES = new Map([
  ["--observe-agents", "observeAgents"],
  ["--include-actions", "includeActions"],
]);

function parseInteger(text, min, max, code) {
  const value = /^\d{1,9}$/.test(text) ? Number(text) : NaN;
  if (!isIntegerIn(value, min, max)) throw new CollectorError(code);
  return value;
}

/**
 * Parse the command line and environment. Errors never repeat an argument.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 */
export function parseCollectorArgs(argv, env = {}) {
  // First, so that no other error hides it.
  if (argv.some(arg => arg === "--token" || arg.startsWith("--token="))) throw new CollectorError("token_on_command_line");

  const given = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--help" || argv[i] === "-h") return { help: true };
    const flag = FLAG_NAMES.get(argv[i]);
    if (flag !== undefined) {
      given[flag] = true;
      continue;
    }
    const equals = argv[i].indexOf("=");
    const name = OPTION_NAMES.get(equals === -1 ? argv[i] : argv[i].slice(0, equals));
    if (name === undefined) throw new CollectorError("unknown_option");
    const value = equals === -1 ? argv[++i] : argv[i].slice(equals + 1);
    if (!value || (equals === -1 && value.startsWith("-"))) throw new CollectorError("missing_value");
    given[name] = value;
  }

  const dataDir = given.dataDir ?? (env.MARQUE_COLLECTOR_DATA_DIR || null);
  if (dataDir === null) throw new CollectorError("missing_data_dir");
  const token = env.MARQUE_COLLECTOR_TOKEN || null;
  const tokenFile = given.tokenFile ?? null;
  if (token === null && tokenFile === null) throw new CollectorError("missing_token");
  if (token !== null && tokenFile !== null) throw new CollectorError("ambiguous_token");

  const defaults = DEFAULT_COLLECTOR_OPTIONS;
  const ingestPath = given.ingestPath ?? defaults.ingestPath;
  if (!isSafeRoutePath(ingestPath) || ingestPath === defaults.healthPath) throw new CollectorError("invalid_path");
  return {
    help: false,
    dataDir,
    token,
    tokenFile,
    host: given.host ?? (env.MARQUE_COLLECTOR_HOST || defaults.host),
    port: parseInteger(given.port ?? (env.MARQUE_COLLECTOR_PORT || String(defaults.port)), 0, 65_535, "invalid_port"),
    ingestPath,
    maxBodyBytes: parseInteger(
      given.maxBodyBytes ?? String(defaults.maxBodyBytes), 1, MAX_BODY_BYTES_LIMIT, "invalid_max_body_bytes",
    ),
    observeAgents: given.observeAgents ?? defaults.observeAgents,
    includeActions: given.includeActions ?? defaults.includeActions,
  };
}

/**
 * The token in a file, without one trailing line ending. Refuses a symlink and
 * anything else that is not a regular file. The result is not validated: check it
 * with isValidBearerToken(), as createCollectorServer does. That also refuses an
 * oversized file, whose content is cut just past the limit.
 * @param {string} path
 * @returns {Promise<string>}
 */
export async function readTokenFile(path) {
  let handle;
  try {
    handle = await openRegularFile(resolvePath(path), constants.O_RDONLY, "token_file_error");
    // One byte more than the limit makes an oversized file fail the token check.
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1), 0, MAX_TOKEN_FILE_BYTES + 1, 0);
    return buffer.toString("utf8", 0, bytesRead).replace(/\r?\n$/, "");
  } catch {
    throw new CollectorError("token_file_error"); // including a missing file
  } finally {
    await handle?.close().catch(noop);
  }
}

/** Resolves on SIGINT, SIGTERM or the caller's abort signal. */
function stopRequest(signal) {
  const signals = ["SIGINT", "SIGTERM"];
  let stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  for (const name of signals) process.once(name, stop);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  const dispose = () => {
    for (const name of signals) process.off(name, stop);
    signal?.removeEventListener("abort", stop);
  };
  return { stopped, dispose };
}

/**
 * CLI entry usable in-process. Serves until SIGINT, SIGTERM or `io.signal`.
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, stdout?: { write(s: string): unknown },
 *   stderr?: { write(s: string): unknown }, signal?: AbortSignal }} [io]
 * @returns {Promise<number>} exit code
 */
export async function runCollector(argv, io = {}) {
  const { env = process.env, stdout = process.stdout, stderr = process.stderr, signal } = io;
  const { stopped, dispose } = stopRequest(signal);
  try {
    const { help, tokenFile, ...options } = parseCollectorArgs(argv, env);
    if (help) {
      stdout.write(HELP);
      return EXIT_CODES.ok;
    }
    const collector = createCollectorServer({
      ...options,
      token: tokenFile === null ? options.token : await readTokenFile(tokenFile),
      onLog: entry => { if (entry.error !== null) stderr.write(`${JSON.stringify(entry)}\n`); },
    });
    const { url, recovery } = await collector.listen();
    const { events, journalTruncatedBytes, eventsTruncatedBytes, eventsReplayed } = recovery;
    const { observationsTruncatedBytes = 0, observationsReplayed = 0, actionsTruncatedBytes = 0, actionsReplayed = 0 } = recovery;
    const hasRestoredObservations = observationsTruncatedBytes + observationsReplayed > 0;
    const hasRestoredActions = actionsTruncatedBytes + actionsReplayed > 0;
    if (journalTruncatedBytes + eventsTruncatedBytes + eventsReplayed > 0 || hasRestoredObservations || hasRestoredActions) {
      stderr.write(
        `marque collector: recovered from an interrupted write: dropped ${journalTruncatedBytes} journal and ` +
          `${eventsTruncatedBytes} events bytes, restored ${eventsReplayed} events` +
          `${hasRestoredObservations ? `; dropped ${observationsTruncatedBytes} agent-observations bytes, restored ${observationsReplayed}` : ""}` +
          `${hasRestoredActions ? `; dropped ${actionsTruncatedBytes} actions bytes, restored ${actionsReplayed}` : ""}\n`,
      );
    }
    stdout.write(`marque collector: listening on ${url} with ${events} stored events\n`);
    await stopped;
    await collector.close();
    return EXIT_CODES.ok;
  } catch (error) {
    const { code, message } = asCollectorError(error, "internal_error");
    const isUsage = Object.hasOwn(USAGE_ERRORS, code);
    stderr.write(`marque collector: ${isUsage ? "usage error" : code}: ${message}\n${isUsage ? "Run with --help for usage.\n" : ""}`);
    return isUsage ? EXIT_CODES.usage : EXIT_CODES.error;
  } finally {
    dispose();
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await runCollector(process.argv.slice(2));
