#!/usr/bin/env node
// Usage: node examples/red-team/run.mjs [--seed <n>] [--browser <path>]
import { parseArgs } from "node:util";
import { runBrowser } from "./browser.mjs";
import { runParser } from "./parser.mjs";
import { runPerf } from "./perf.mjs";
import { runRouting } from "./routing.mjs";

const { values } = parseArgs({ options: { seed: { type: "string", default: "1" }, browser: { type: "string" } } });
const seed = Number(values.seed);
if (!Number.isSafeInteger(seed)) throw new TypeError("--seed must be an integer");

const parts = {
  parser: () => runParser(),
  routing: () => runRouting({ seed }),
  perf: () => runPerf({ log: line => console.log(line) }),
  ...(values.browser === undefined ? {} : { browser: () => runBrowser({ browser: values.browser, seed }) }),
};
for (const [name, run] of Object.entries(parts)) {
  const { checked, failures, differences = [] } = await run();
  console.log(`${failures.length === 0 ? "ok  " : "FAIL"} ${name}: ${checked} checked, ${failures.length} failed${differences.length > 0 ? `, ${differences.length} to look at` : ""}`);
  for (const line of failures.slice(0, 20)) console.log(`     ${line}`);
  for (const line of differences.slice(0, 5)) console.log(`     differs: ${line}`);
  if (failures.length > 0) process.exitCode = 1;
}
if (values.browser === undefined) console.log("skip browser: give a Chrome program with --browser");
