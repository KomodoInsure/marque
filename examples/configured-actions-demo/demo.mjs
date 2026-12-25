#!/usr/bin/env node
// The whole path of one configured action, in one command:
//
//   node examples/configured-actions-demo/demo.mjs
//
// It checks the page with `marque check`, serves it on 127.0.0.1, visits it as a
// browser and as two assistants, looks up stock, and gives the recorded events to
// `marque report`. Nothing leaves this machine, and its temporary files are removed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractActions } from "../../core/index.mjs";
import { ACTIONS_FILE, ENDPOINT, PAGE_PATH, renderProductsPage, startServer } from "./server.mjs";

const CLI = fileURLToPath(new URL("../../cli/check.mjs", import.meta.url));
const CLAUDE = { "user-agent": "Claude-User/1.0", accept: "text/html" };
const CHATGPT = { "user-agent": "ChatGPT-User/1.0", accept: "text/markdown, text/html;q=0.9" };
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const PAGE_LOAD = {
  "user-agent": BROWSER_UA,
  accept: "text/html,application/xhtml+xml,*/*;q=0.8",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "upgrade-insecure-requests": "1",
};
const PAGE_SCRIPT = { "user-agent": BROWSER_UA, accept: "*/*", "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" };

/** Runs the real CLI, as an operator would. */
function marque(args, input) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", input });
  assert.equal(status, 0, `marque ${args[0]} failed (exit ${status})\n${stdout}${stderr}`);
  return stdout;
}

/** One GET. fetch() would replace a browser's navigation headers with its own. */
const get = (url, headers) => new Promise((resolve, reject) => {
  httpRequest(url, { headers }, response => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", chunk => { body += chunk; });
    response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
    response.on("error", reject);
  }).on("error", reject).end();
});

const describeCheck = (format, { verdict, decision, assertions }) =>
  `  ${format.padEnd(12)} ${verdict}: ${decision.bytesBefore} -> ${decision.bytesAfter} bytes, ` +
  `${assertions.map(({ ok }) => (ok ? "action kept" : "action lost")).join()}`;

/**
 * Runs every step, and throws if one does not go as described.
 * @param {(line: string) => void} [print]
 * @returns {Promise<{ ndjson: string, report: string }>} the recorded events and what `marque report` said
 */
export async function runDemo(print = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "marque-actions-demo-"));
  let server;
  try {
    print("1. Check the page before enrolling it (marque check)");
    const page = join(dir, "products.html");
    writeFileSync(page, renderProductsPage());
    const check = [
      "check", "--file", page, "--public", "--url", `https://shop.example${PAGE_PATH}`,
      "--actions", ACTIONS_FILE, "--expect-action", `GET:${ENDPOINT}`, "--json",
    ];
    print(describeCheck("Compact HTML", JSON.parse(marque(check))));
    print(describeCheck("Markdown", JSON.parse(marque([...check, "--markdown"]))));

    const eventsFile = join(dir, "events.ndjson");
    server = await startServer({ port: 0, eventsFile });
    print(`\n2. Serve the site on ${server.url}`);

    print(`\n3. Visit ${PAGE_PATH}`);
    const visit = async (who, headers, contentType) => {
      const response = await get(server.url + PAGE_PATH, headers);
      assert.equal(response.status, 200);
      assert.equal(response.headers["content-type"], contentType);
      print(`  ${who.padEnd(24)} ${contentType.split(";")[0].padEnd(13)} ${String(Buffer.byteLength(response.body)).padStart(5)} bytes`);
      return response.body;
    };
    const original = await visit("Browser", PAGE_LOAD, "text/html; charset=utf-8");
    assert.equal(original, renderProductsPage(), "a browser gets the page unchanged");
    const html = await visit("Claude-User", CLAUDE, "text/html; charset=utf-8");
    const markdown = await visit("ChatGPT-User", CHATGPT, "text/markdown; charset=utf-8");

    print("\n4. Look up stock, with the endpoint each page describes");
    // The original page has no form to submit. The compact one has the configured action.
    assert.equal(extractActions(original, { url: server.url + PAGE_PATH }).actions.length, 0);
    const [form] = extractActions(html, { url: server.url + PAGE_PATH }).actions;
    const template = /^- Query template: `GET (\S+)`$/m.exec(markdown)[1];
    const fill = (sku, store) => template.replace("{sku}", sku).replace("{store}", store);
    const lookup = async (who, headers, url, status, expected) => {
      const response = await get(url, headers);
      assert.equal(response.status, status);
      const answer = JSON.parse(response.body);
      assert.deepEqual({ ...answer, ...expected }, answer);
      print(`  ${who.padEnd(24)} ${new URL(url).search.padEnd(23)} ${status} ${JSON.stringify(expected)}`);
    };
    await lookup("Claude-User", CLAUDE, `${form.endpoint}?sku=desk&store=north`, 200, { available: true });
    await lookup("ChatGPT-User", CHATGPT, fill("desk", "south"), 200, { available: false });
    await lookup("ChatGPT-User", CHATGPT, fill("sofa", "south"), 400, { error: "invalid_request" });
    await lookup("Browser, page's script", PAGE_SCRIPT, `${server.url}${ENDPOINT}?sku=chair&store=south`, 200, { available: true });

    print("\n5. Record a conversion from the publisher's own order system");
    assert.notEqual(server.recordConversion(), null);
    print("  It names the action, and no visitor, order or earlier event.");

    await server.close();
    const ndjson = readFileSync(eventsFile, "utf8");
    const lines = ndjson.trimEnd().split("\n");
    const pageEvents = lines.map(line => JSON.parse(line)).filter(({ schema, stage }) => schema === "marque.response.v1" || stage === "exposure");
    assert.deepEqual(pageEvents.map(({ reader }) => reader).sort(), ["ChatGPT-User", "ChatGPT-User", "Claude-User", "Claude-User"], "the browser's visit left no event");
    print(`\n6. Recorded ${lines.length} events, such as`);
    print(`  ${lines.find(line => line.includes('"exposure"'))}`);
    print(`  ${lines.find(line => line.includes('"outcome":"success"'))}`);

    print("\n7. Summarize them (marque report --environment test)\n");
    const report = marque(["report", "--environment", "test"], ndjson);
    print(report.trimEnd());
    print("\nEach count stands alone. The 4 calls include one from the page's own script, and the");
    print("conversion could be anyone's, so no count here is a share of another.");
    return { ndjson, report };
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.stdout.on("error", () => {}); // a closed pipe, as in `demo.mjs | head`: finish and clean up
  try {
    await runDemo(line => process.stdout.write(`${line}\n`));
  } catch (error) {
    console.error(`\nThe demo stopped: ${error.message}`);
    process.exitCode = 1;
  }
}
