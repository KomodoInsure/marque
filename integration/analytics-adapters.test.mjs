// One analytics config across all four adapters: responses never change, each reader
// request is counted once, and one `marque report` reads every adapter's events. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createHandler as createAws } from "../adapters/aws/handler.mjs";
import { createOacSignedEvent } from "../adapters/aws/lambda-url-v2.fixtures.mjs";
import { createHandleRequest as createCloudflare } from "../adapters/cloudflare/index.mjs";
import { createHandleRequest as createStatic } from "../adapters/static/index.mjs";
import { createHandleRequest as createVercel } from "../adapters/vercel/index.mjs";
import { READER_FAMILIES } from "../analytics/schema.mjs";
import { aggregateStream } from "../cli/report.mjs";
import { BROWSER_UA } from "./demo.mjs";
import { ENROLLED_PATHS, fetchOrigin, ORIGIN_URL } from "./site/origin.mjs";

const web = handle => async userAgent => {
  const response = await handle(new Request(`${ORIGIN_URL}/pricing`, { headers: { "user-agent": userAgent } }));
  return { status: response.status, headers: [...response.headers].sort(), body: await response.text() };
};

// Each entry sends one /pricing visit and resolves to the complete response, ready to compare.
async function buildAdapters(analytics) {
  const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics };
  const aws = createAws({
    originBaseUrl: ORIGIN_URL,
    paths: ENROLLED_PATHS,
    fetch: (url, init) => fetchOrigin(new Request(url, init)),
    analytics,
  });
  return {
    static: web(await createStatic({ ...options, origin: ORIGIN_URL })),
    vercel: web(createVercel(options)),
    cloudflare: web(createCloudflare(options)),
    aws: userAgent => aws(createOacSignedEvent({ rawPath: "/pricing", userAgent })),
  };
}

test("one analytics config: identical responses, one event per reader visit, one report", async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const lines = [];
  const sinkCalls = { sync: 0, async: 0 };
  const disabled = await buildAdapters();
  const enabled = await buildAdapters({
    pageAliases: { "/pricing": "pricing" },
    jsonLog: line => lines.push(line),
    sinks: [
      () => { sinkCalls.sync++; throw new Error("sync sink failure"); },
      async () => { sinkCalls.async++; throw new Error("async sink failure"); },
    ],
  });
  assert.equal(lines.length, 0, "build-time reads are not visits");

  for (const adapter of Object.keys(enabled)) {
    for (const userAgent of [...READER_FAMILIES.map(family => `${family}/1.0`), BROWSER_UA]) {
      const expected = await disabled[adapter](userAgent);
      assert.equal(expected.status ?? expected.statusCode, 200, `${adapter} ${userAgent}`);
      assert.deepEqual(await enabled[adapter](userAgent), expected, `${adapter} ${userAgent}`);
    }
  }
  await settle();
  await settle();
  assert.deepEqual(unhandled, []);
  assert.deepEqual(sinkCalls, { sync: 12, async: 12 }, "both failing sinks really ran");

  // 3 readers x 4 adapters: nothing from browsers, self-fetches or origin fetches.
  assert.equal(lines.length, 12);
  const counts = { static: 0, vercel: 0, cloudflare: 0, aws: 0 };
  for (const { adapter, htmlBytesBefore: before, htmlBytesAfter: after } of lines.map(line => JSON.parse(line))) {
    counts[adapter]++;
    if (adapter === "static") assert.deepEqual([before, after], [null, null], "prebuilt pages are not measured");
    else assert.ok(Number.isInteger(before) && Number.isInteger(after) && after > 0 && after < before, adapter);
  }
  assert.deepEqual(counts, { static: 3, vercel: 3, cloudflare: 3, aws: 3 });

  const { input, totals, byPage, byFamily } = await aggregateStream([lines.map(line => `${line}\n`).join("")]);
  assert.deepEqual([input.validEvents, input.invalidLines], [12, 0]);
  const { requests, compact, original, errors, compactShare, bytes } = totals;
  assert.deepEqual({ requests, compact, original, errors, compactShare }, { requests: 12, compact: 12, original: 0, errors: 0, compactShare: 1 });
  assert.deepEqual(byPage.map(row => [row.page, row.compact]), [["pricing", 12]]);
  assert.deepEqual(byFamily.map(row => [row.family, row.compact]).sort(), [["ChatGPT-User", 4], ["Claude-User", 4], ["Perplexity-User", 4]]);
  assert.deepEqual([bytes.measured, bytes.unmeasured], [9, 3]);
  assert.ok(bytes.after < bytes.before && bytes.saved > 0);
});
