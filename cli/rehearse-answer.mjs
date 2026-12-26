// Opt-in checks on a runner's final answer. What the site delivered decides
// whether a statement was grounded. An evaluator only says what was stated.
export const NAME = /^[a-z][a-z0-9_]{0,47}$/;
export const shape = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
export class UsageError extends Error {}

const MAX_ANSWER = 65536;
export const validAnswer = x => typeof x === "string" && x.length <= MAX_ANSWER && Buffer.byteLength(x, "utf8") <= MAX_ANSWER;

const absentOr = (x, ok) => x === undefined || ok(x);
const text = (x, max) => typeof x === "string" && x.trim().length >= 1 && x.length <= max;
const phrases = a => Array.isArray(a) && a.length >= 1 && a.length <= 16 && a.every(s => text(s, 200) && normalize(s).length >= 1);
const validRule = rule => shape(rule, ["all", "any", "none"]) && (rule.all !== undefined || rule.any !== undefined) &&
  [rule.all, rule.any, rule.none].every(a => absentOr(a, phrases));
const validItem = (item, keys) => shape(item, ["id", "match", "review", "criteria", ...keys]) && typeof item.id === "string" && NAME.test(item.id) &&
  absentOr(item.match, validRule) && absentOr(item.review, validRule) && absentOr(item.criteria, s => text(s, 500));
const validFact = f => validItem(f, ["absent", "contradict"]) && absentOr(f.absent, x => typeof x === "boolean") && absentOr(f.contradict, validRule);
const validClaim = c => validItem(c, ["kind"]) && absentOr(c.kind, x => ["unsupported", "contradiction"].includes(x));

export function validateRubric(answer, hasCustomEvaluator) {
  if (!shape(answer, ["facts", "forbidClaims"])) throw new UsageError("answer takes only facts and forbidClaims.");
  const { facts = [], forbidClaims = [] } = answer;
  if (![facts, forbidClaims].every(a => Array.isArray(a) && a.length <= 32) || !(facts.length + forbidClaims.length)) {
    throw new UsageError("answer needs at least one fact or forbidden claim, and at most 32 of each.");
  }
  if (!facts.every(validFact)) {
    throw new UsageError("Each answer fact needs an id, with optional absent, match, contradict, review and criteria in the documented form.");
  }
  if (!forbidClaims.every(validClaim)) {
    throw new UsageError("Each forbidden claim needs an id, with optional kind, match, review and criteria in the documented form.");
  }
  const items = [...facts, ...forbidClaims];
  if (new Set(items.map(({ id }) => id)).size !== items.length) throw new UsageError("Use distinct ids across facts and forbidClaims.");
  if (!hasCustomEvaluator && items.some(({ match }) => !match)) {
    throw new UsageError("Supply match rules for every fact and forbidden claim, or use --evaluator.");
  }
  return { facts, forbidClaims };
}

// The offline evaluator finds literal phrases anywhere in the whole answer. It
// does not understand sentences, negation or which product a phrase describes.
// Use review to flag ambiguous wording, or a custom evaluator for
// meaning. No pattern is ever compiled from task input. Quotes, hyphens and
// simple inline Markdown are made plain in the answer and phrases alike.
const normalize = s => unwrapInline(s.normalize("NFKC").toLowerCase()
  .replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-"))
  .replace(/\s+/g, " ").trim();

// Simple paired Markdown, longest marker first. A pair stays as written if the
// characters around it, already in lowercase, suggest a name or arithmetic.
const outside = (chars, either) => {
  const ends = new RegExp(`[${chars}]$`, "u"), starts = new RegExp(`^[${chars}]`, "u");
  return (before, after) => either ? ends.test(before) || starts.test(after) : ends.test(before) && starts.test(after);
};
const insideWord = outside("\\p{L}\\p{N}", true), besideAscii = outside("a-z\\p{N}", true), betweenAscii = outside("a-z\\p{N}", false);
const INLINE = [["***", betweenAscii], ["**", betweenAscii], ["__", insideWord], ["*", besideAscii], ["_", insideWord], ["`", () => false]];
const unwrapInline = text => INLINE.reduce((s, [marker, literal]) => unwrapPaired(s, marker, literal), text);

/** Linear, since each run of the marker's character is visited once. */
function unwrapPaired(text, marker, literal) {
  const size = marker.length;
  let out = "", kept = 0, open = -1;
  for (let i = text.indexOf(marker), end; i >= 0; i = text.indexOf(marker, end)) {
    for (end = i + size; text[end] === marker[0];) end++;
    if (end - i !== size) continue; // part of a longer run, such as a code fence
    const inner = open < 0 || i - open - size > 200 ? "" : text.slice(open + size, i);
    if (inner && !/^\s|[\n\r]|\s$/.test(inner) && !literal(text.slice(Math.max(0, open - 2), open), text.slice(end, end + 2))) {
      out += text.slice(kept, open) + inner;
      kept = end;
      open = -1;
    } else open = i; // a marker that closes nothing may still open the next pair
  }
  return out + text.slice(kept);
}

// These scripts put no spaces between words, so their letters never mark the
// edge of one. Their digits still do. U+30FC, the Katakana long vowel mark, is
// shared with Hiragana and so has no script of its own.
const CONTINUOUS = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u30fc\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}]";
const WORD = `(?:\\p{N}|(?!${CONTINUOUS})\\p{L})`;
const STARTS_WORD = new RegExp(`^${WORD}`, "u"), ENDS_WORD = new RegExp(`${WORD}$`, "u");
const STARTS_DIGIT = /^\p{N}/u, ENDS_DIGIT = /\p{N}$/u;
const STARTS_DECIMAL = /^[.,]\p{N}/u, ENDS_DECIMAL = /\p{N}[.,]$/u;

const asciiDigit = c => c >= 48 && c <= 57;
const asciiWord = c => asciiDigit(c) || ((c | 32) >= 97 && (c | 32) <= 122);
// Whether a neighbor blocks a match, from its code unit and the one beyond it.
// NaN marks an end of the answer. Undefined means only the Unicode guards can tell.
function asciiBlocks(near, beyond, word, digit) {
  if (near >= 128) return undefined;
  if (word && asciiWord(near)) return true;
  if (!digit || (near !== 46 && near !== 44)) return false;
  return beyond >= 128 ? undefined : asciiDigit(beyond);
}

// Whether a match is only the middle of a longer name or product, such as the
// "bar" in foo_bar_baz or the 3 in 2*3*4.
function isMiddle(answer, start, end) {
  const joint = answer[start - 1];
  return (joint === "_" || joint === "*") && answer[end] === joint &&
    ENDS_WORD.test(answer.slice(Math.max(0, start - 3), start - 1)) && STARTS_WORD.test(answer.slice(end + 1, end + 3));
}

/** Both arguments must already be normalized. */
function includesPhrase(answer, phrase) {
  if (!phrase) return false;
  const startsWord = STARTS_WORD.test(phrase), startsDigit = STARTS_DIGIT.test(phrase);
  const endsWord = ENDS_WORD.test(phrase), endsDigit = ENDS_DIGIT.test(phrase);
  const guards = {
    before: [startsWord && ENDS_WORD, startsDigit && ENDS_DECIMAL].filter(Boolean),
    after: [endsWord && STARTS_WORD, endsDigit && STARTS_DECIMAL].filter(Boolean),
  };
  for (let i = answer.indexOf(phrase); i >= 0; i = answer.indexOf(phrase, i + 1)) {
    // Three code units hold a separator and one neighbor outside the BMP.
    const end = i + phrase.length;
    const blocked = asciiBlocks(answer.charCodeAt(i - 1), answer.charCodeAt(i - 2), startsWord, startsDigit) ??
      guards.before.some(g => g.test(answer.slice(Math.max(0, i - 3), i)));
    if (blocked) continue;
    if (asciiBlocks(answer.charCodeAt(end), answer.charCodeAt(end + 1), endsWord, endsDigit) ??
      guards.after.some(g => g.test(answer.slice(end, end + 3)))) continue;
    if (!(startsWord && endsWord && isMiddle(answer, i, end))) return true;
  }
  return false;
}

function matches(has, rule) {
  if (!rule) return false;
  return (!rule.all || rule.all.every(has)) && (!rule.any || rule.any.some(has)) && !rule.none?.some(has);
}

export function evaluateOffline(raw, { facts, forbidClaims }) {
  const answer = normalize(raw);
  const cache = new Map(); // rules often share phrases, so scan for each only once
  const has = rawPhrase => {
    const phrase = normalize(rawPhrase);
    if (!cache.has(phrase)) cache.set(phrase, includesPhrase(answer, phrase));
    return cache.get(phrase);
  };
  // Review is an unmet condition, even when other wording would pass. A
  // warning that quotes a prohibited request is not proof it was made.
  const fact = ({ id, match, contradict, review }) => {
    if (matches(has, review)) return [id, "needs_review"];
    if (matches(has, contradict)) return [id, "contradicted"];
    return [id, matches(has, match) ? "stated" : "omitted"];
  };
  const claim = ({ id, match, review }) => [id, matches(has, review) ? "needs_review" : matches(has, match)];
  return { facts: Object.fromEntries(facts.map(fact)), forbidClaims: Object.fromEntries(forbidClaims.map(claim)) };
}

/** The verdict on a blank answer, which needs no evaluator. */
export const omittedVerdict = ({ facts, forbidClaims }) => ({
  facts: Object.fromEntries(facts.map(({ id }) => [id, "omitted"])),
  forbidClaims: Object.fromEntries(forbidClaims.map(({ id }) => [id, false])),
});

// An evaluator must rule on every configured id and nothing else. A custom
// evaluator or an explicit review rule can defer a decision to a person.
const plain = x => x !== null && typeof x === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(x));
const rulesOn = (x, items, ok) => (x === undefined && !items.length) ||
  (plain(x) && Reflect.ownKeys(x).length === items.length && items.every(({ id }) => Object.hasOwn(x, id) && ok(x[id])));
export const validVerdict = (x, { facts, forbidClaims }) => plain(x) &&
  Reflect.ownKeys(x).every(k => ["facts", "forbidClaims"].includes(k)) &&
  rulesOn(x.facts, facts, v => ["stated", "omitted", "contradicted", "needs_review"].includes(v)) &&
  rulesOn(x.forbidClaims, forbidClaims, v => typeof v === "boolean" || v === "needs_review");

const STATED = { delivered: "recovered", not_delivered: "ungrounded", absent: "invented" };
const OMITTED = { delivered: "overlooked", not_delivered: "not_reached", absent: "missing_from_site" };
const FACT_OUTCOMES = ["recovered", "overlooked", "missing_from_site", "not_reached", "ungrounded", "invented", "contradicted", "needs_review"];
const CLAIM_OUTCOMES = ["not_claimed", "unsupported", "contradicted", "needs_review"];
const CLAIM_FAILURES = { unsupported: "unsupported_claim", contradicted: "contradicted_claim", needs_review: "claim_needs_review" };
const camel = s => s.replace(/_(.)/g, (_, c) => c.toUpperCase());
const tally = (rows, outcomes) => ({
  total: rows.length, ...Object.fromEntries(outcomes.map(o => [camel(o), rows.filter(r => r.outcome === o).length])),
});

/** Combine site evidence (a Map of fact id to status) with a valid verdict. */
export function scoreAnswer({ facts, forbidClaims }, evidence, verdict, evaluator, visibility) {
  const factRows = facts.map(({ id }) => {
    const status = evidence.get(id), said = verdict.facts[id];
    const reader = visibility?.get(id);
    let outcome = said;
    if (said === "omitted") outcome = reader === "not_shown" ? "filtered" : OMITTED[status];
    if (said === "stated") outcome = reader === "not_shown" ? "ungrounded" : STATED[status];
    return { id, evidence: status, ...(reader && { reader }), outcome };
  });
  const claimRows = forbidClaims.map(({ id, kind = "unsupported" }) => {
    const said = verdict.forbidClaims[id], made = kind === "contradiction" ? "contradicted" : "unsupported";
    return { id, kind, outcome: said === "needs_review" ? said : said ? made : "not_claimed" };
  });
  return {
    answer: {
      evaluator, counts: {
        facts: tally(factRows, visibility ? [...FACT_OUTCOMES, "filtered"] : FACT_OUTCOMES),
        claims: tally(claimRows, CLAIM_OUTCOMES),
      },
      facts: factRows, claims: claimRows,
    },
    failures: [
      ...factRows.filter(r => r.outcome !== "recovered").map(r => ({ code: `fact_${r.outcome}`, fact: r.id })),
      ...claimRows.filter(r => r.outcome !== "not_claimed").map(r => ({ code: CLAIM_FAILURES[r.outcome], claim: r.id })),
    ],
  };
}
