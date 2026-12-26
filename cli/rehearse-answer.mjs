import { types } from "node:util";

// Use the same small, flat format on both sides of the worker boundary.
// Reject accessors and non-JSON keys before structured cloning can invoke
// them or drop them, turning an extra or invalid field into a passing grade.
export function validAnswer(value) {
  if (!value || typeof value !== "object" || types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length > 0 && keys.length <= 32 && keys.every(key => {
    if (typeof key !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(key)) return false;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field.enumerable || !Object.hasOwn(field, "value")) return false;
    const item = field.value;
    return item === null || typeof item === "boolean" || Number.isSafeInteger(item) ||
      (typeof item === "string" && item.length <= 2000);
  });
}

// Only the parent has the expected values. Return a verdict, never a diff.
export function gradeAnswer(expected, actual) {
  if (actual === undefined) return "missing";
  const keys = Object.keys(expected);
  const matches = validAnswer(actual) && Object.keys(actual).length === keys.length &&
    keys.every(key => Object.hasOwn(actual, key) && actual[key] === expected[key]);
  return matches ? "correct" : "incorrect";
}
