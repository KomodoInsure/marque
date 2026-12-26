import compliance from "./compliance.mjs";
import hidden from "./hidden.mjs";
import inventory from "./inventory.mjs";
import pricing from "./pricing.mjs";

export const SITES = Object.freeze({ pricing, inventory, compliance, hidden });

/** The query's values when every field is given exactly once with an allowed value and nothing else is, or null. */
export function readParams(fields, searchParams) {
  if (searchParams.size !== fields.length) return null;
  const params = {};
  for (const field of fields) {
    const raw = searchParams.get(field.name);
    if (raw === null) return null;
    if (field.type === "select") {
      if (!field.options.some(option => option.value === raw)) return null;
      params[field.name] = raw;
    } else {
      if (!/^\d{1,6}$/.test(raw) || Number(raw) < field.min || Number(raw) > field.max) return null;
      params[field.name] = Number(raw);
    }
  }
  return params;
}
