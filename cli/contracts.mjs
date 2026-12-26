// Assertions about what the site promises. Keep expected text and any matched
// excerpts out of reports: only the location in the operator's file is public.
import { normalizeText } from "./analyze.mjs";
import { loadTextFile, TransportError } from "./transport.mjs";

function invalid(reason) {
  throw new TransportError("invalid_contracts", `--contracts ${reason}`);
}

const record = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));

function phrase(value, where) {
  if (typeof value !== "string" || value.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(value) || !normalizeText(value)) {
    invalid(`${where} must be nonempty text up to 256 characters, without control characters`);
  }
  return normalizeText(value);
}

/** Bounded, strict JSON. A typo or repeated path must not silently skip a rule. */
export async function loadContracts(file) {
  const text = await loadTextFile(file, { prefix: "contracts_file", label: "--contracts", maxBytes: 65536 });
  let entries;
  try {
    entries = JSON.parse(text);
  } catch {
    invalid("must contain valid JSON");
  }
  if (!Array.isArray(entries) || !entries.length || entries.length > 200) invalid("needs an array of 1 to 200 pages");
  const byPath = new Map();
  for (const [index, page] of entries.entries()) {
    const at = `[${index}]`;
    if (!record(page, ["path", "facts", "forbidden"])) invalid(`${at} allows only path, facts and forbidden`);
    const { path, facts = [], forbidden = [] } = page;
    if (typeof path !== "string" || !path.startsWith("/") || path.length > 1024 || /\/\/|[\\*?#\s]|%(?![\da-f]{2})/i.test(path) ||
        new URL(path, "https://example.invalid").pathname !== path || byPath.has(path)) {
      invalid(`${at}.path must be a unique exact URL path`);
    }
    if (!Array.isArray(facts) || !Array.isArray(forbidden) || facts.length + forbidden.length < 1 || facts.length + forbidden.length > 32) {
      invalid(`${at} needs 1 to 32 rules in the facts and forbidden arrays together`);
    }
    const required = facts.map((fact, i) => {
      const key = `${at}.facts[${i}]`;
      if (!record(fact, ["text", "context"])) invalid(`${key} allows only text and context`);
      const text = phrase(fact.text, `${key}.text`);
      const context = fact.context === undefined ? null : phrase(fact.context, `${key}.context`);
      return { text, context };
    });
    const rules = { index, facts: required, forbidden: forbidden.map((s, i) => phrase(s, `${at}.forbidden[${i}]`)) };
    byPath.set(path, { index, check: (format, current, visible) => checkContract(rules, format, current, visible) });
  }
  return byPath;
}

// Literal words, including Unicode letters. "$49" must not pass for "$499"
// or "$49.95". Never interpolate an operator-supplied regex.
function literal(text) {
  const quoted = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = /^[\p{N}\p{Sc}]/u.test(text) ? "(?<!\\p{N}[,.]|[-+−])" : "";
  // normalizeText also turns narrow and nonbreaking spaces into ordinary
  // spaces. A grouped price or a percent must not become a smaller number.
  const after = /\p{N}$/u.test(text) ? "(?![,.]\\p{N}| ?%|[ '’]\\p{N}{3}(?!\\p{N}))" : "";
  return `(?<![\\p{L}\\p{N}\\p{M}_])${before}${quoted}${after}(?![\\p{L}\\p{N}\\p{M}_])`;
}

// Keep one block per line. A plan heading in one card can't rescue a price
// in another. Any words linking the two must be part of the contract.
const JOIN = "[ :–—]{1,8}";
function checkContract(contract, format, current, visible = current) {
  const blocks = current.split("\n").map(normalizeText).join("\n");
  const label = `${format} [${contract.index}]`;
  const results = contract.facts.map(({ text, context }, i) => {
    const value = literal(text);
    const other = context && literal(context);
    const pattern = other ? `${other}${JOIN}${value}` : value;
    const ok = new RegExp(pattern, "u").test(blocks);
    const reason = ok ? "fact_found" : other && new RegExp(value, "u").test(blocks) ? "context_missing" : "fact_missing";
    return { kind: "contract-fact", target: `${label}.facts[${i}]`, ok, reason };
  });
  // A withdrawn claim can still mislead readers. Check both readings.
  const all = normalizeText(visible);
  const active = normalizeText(current);
  for (const [i, phrase] of contract.forbidden.entries()) {
    const pattern = new RegExp(literal(phrase), "u");
    const ok = !pattern.test(all) && (active === all || !pattern.test(active));
    results.push({ kind: "contract-forbidden", target: `${label}.forbidden[${i}]`, ok, reason: ok ? "absent" : "forbidden_text_found" });
  }
  return results;
}
