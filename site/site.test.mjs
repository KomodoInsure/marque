// Offline checks of the site: node --test site/site.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { parseMarkdownActions } from "../core/actions.mjs";
import { extractActions, prepareActions } from "../core/index.mjs";
import { ENROLLED_PATHS, isPublicAsset } from "./app.mjs";
import { buildSite } from "./build.mjs";
import { listAssets } from "./files.mjs";
import { planEstimate } from "./lib/plan-estimate.mjs";
import { PRESETS } from "./lib/presets.mjs";
import { describeRemoval } from "./lib/removed.mjs";
import { PAGES } from "./lib/render.mjs";
import { FORMATS, HOSTS, SINKS, buildPlan, isOrigin, isPath, normalize, planAsText, unavailable } from "./lib/setup-plan.mjs";
import { CLIENTS, inspectPage, readActions } from "./lib/simulate.mjs";
import { startServer } from "./server.mjs";
import worker from "./worker.mjs";

const run = promisify(execFile);
const REPO = fileURLToPath(new URL("..", import.meta.url));
const ESTIMATE = "/api/plan-estimate";

const BROWSER = { "user-agent": CLIENTS.browser.userAgent, accept: CLIENTS.browser.accept, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const READER = { "user-agent": "Claude-User/1.0", accept: "*/*" };
const READER_MARKDOWN = { "user-agent": "Claude-User/1.0", accept: "text/markdown, text/html;q=0.9" };

let site;
let temp;
/** A request with exactly these headers: fetch() would add some of its own. */
const get = (path, headers = {}, method = "GET") => new Promise((resolve, reject) => {
  const request = http.request(`${site.url}${path}`, { method, headers }, response => {
    const chunks = [];
    response.on("data", chunk => chunks.push(chunk));
    response.on("end", () => { const bytes = Buffer.concat(chunks); resolve({ status: response.statusCode, headers: response.headers, bytes: bytes.length, body: bytes.toString("utf8") }); });
  });
  request.on("error", reject);
  request.end();
});

before(async () => {
  site = await startServer();
  temp = await mkdtemp(join(tmpdir(), "marque-site-"));
});
after(async () => {
  await site.close();
  await rm(temp, { recursive: true, force: true });
});

describe("what each client gets", () => {
  test("a browser gets the whole page with ordinary headers", async () => {
    for (const path of Object.keys(PAGES)) {
      const page = await get(path, BROWSER);
      assert.equal(page.status, 200, path);
      assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(page.headers["cache-control"], "public, max-age=0, must-revalidate");
      assert.equal(page.headers["x-content-type-options"], "nosniff");
      assert.match(page.body, /<style>/, path);
      assert.match(page.body, /<script type="module"/, path);
      assert.match(page.body, /<\/html>\s*$/, path);
      assert.doesNotMatch(page.body, /\{\{/, path);
      assert.equal(extractActions(page.body, { url: `${site.url}${path}` }).actions.length, 0, `${path} shows a browser no action form`);
    }
  });

  for (const path of ENROLLED_PATHS) {
    test(`Claude-User gets a strictly smaller ${path}, with the action`, async () => {
      const original = await get(path, BROWSER);

      const compact = await get(path, READER);
      assert.equal(compact.status, 200);
      assert.equal(compact.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(compact.headers["cache-control"], "private, no-store");
      assert.match(compact.headers.vary, /user-agent/i);
      assert.ok(compact.bytes < original.bytes, `${compact.bytes} < ${original.bytes}`);
      assert.doesNotMatch(compact.body, /<style|<script(?! type="application\/ld)/);
      assert.deepEqual(extractActions(compact.body, { url: `${site.url}${path}` }).actions.map(({ endpoint, method }) => [method, endpoint]), [["GET", `${site.url}${ESTIMATE}`]]);

      const markdown = await get(path, READER_MARKDOWN);
      assert.equal(markdown.status, 200);
      assert.equal(markdown.headers["content-type"], "text/markdown; charset=utf-8");
      assert.equal(markdown.headers["cache-control"], "private, no-store");
      assert.ok(markdown.bytes < compact.bytes, `${markdown.bytes} < ${compact.bytes}`);
      const actions = parseMarkdownActions(markdown.body);
      assert.equal(actions.length, 1);
      assert.equal(actions[0].title, "Estimate a Kestrel plan");
      assert.equal(actions[0].endpoint, `${site.url}${ESTIMATE}`);
    });
  }

  test("markdownByAccept gives an unnamed client Markdown, and listed crawlers and browsers the original", async () => {
    const original = await get("/", BROWSER);
    const unnamed = await get("/", { "user-agent": "example-fetcher/1.0", accept: "text/markdown" });
    assert.equal(unnamed.headers["content-type"], "text/markdown; charset=utf-8");
    for (const headers of [
      { "user-agent": "GPTBot/1.2", accept: "text/markdown" },
      { "user-agent": "example-fetcher/1.0", accept: "*/*" },
      { ...BROWSER, accept: "text/markdown" },
      { ...READER, cookie: "session=1" },
    ]) assert.equal((await get("/", headers)).body, original.body, JSON.stringify(headers));
    assert.equal((await get("/?utm=1", READER)).body, original.body, "a query means the original");
  });

  test("a page that isn't enrolled is never rewritten", async () => {
    assert.equal((await get("/playground", READER_MARKDOWN)).body, (await get("/playground", BROWSER)).body);
  });

  test("the home page states the sizes it is really served at", async () => {
    const original = await get("/", BROWSER);
    const stated = name => Number(original.body.match(new RegExp(`data-${name}="([\\d,]+)"`))[1].replaceAll(",", ""));
    assert.equal(stated("original"), original.bytes);
    assert.equal(stated("compact"), (await get("/", READER)).bytes);
    assert.equal(stated("markdown"), (await get("/", READER_MARKDOWN)).bytes);
    const demo = await Promise.all([BROWSER, READER, READER_MARKDOWN].map(headers => get("/pricing-demo", headers)));
    for (const { bytes } of demo) assert.ok(original.body.includes(bytes.toLocaleString("en-US")), `the page names ${bytes}`);
  });
});

describe("GET /api/plan-estimate", () => {
  const ask = async (query, method) => { const answer = await get(`${ESTIMATE}?${query}`, READER, method); return { ...answer, json: answer.body ? JSON.parse(answer.body) : null }; };

  test("prices a plan from the query alone", async () => {
    const answer = await ask("plan=team&seats=10");
    assert.equal(answer.status, 200);
    assert.equal(answer.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(answer.headers["cache-control"], "no-store");
    assert.equal(answer.headers["set-cookie"], undefined);
    assert.deepEqual([answer.json.available, answer.json.dueEachPeriod, answer.json.totalPerYear], [true, 490, 5880]);
    assert.deepEqual((await ask("plan=team&seats=10")).json, answer.json, "the same question has the same answer");
    assert.equal((await ask("plan=team&seats=10&billing=annual")).json.dueEachPeriod, 4900);
    const tooMany = (await ask("plan=starter&seats=26")).json;
    assert.deepEqual([tooMany.available, tooMany.totalPerYear], [false, null]);
  });

  test("refuses anything else", async () => {
    for (const query of ["", "plan=team", "plan=gold&seats=1", "plan=team&seats=0", "plan=team&seats=501", "plan=team&seats=1e2", "plan=team&seats=1&seats=2", "plan=team&seats=1&x=1", "plan=__proto__&seats=1", "plan=team&seats=1&billing=constructor"]) {
      const answer = await ask(query);
      assert.equal(answer.status, 400, query);
      assert.equal(answer.json.error, "invalid_query");
    }
    const post = await ask("plan=team&seats=10", "POST");
    assert.deepEqual([post.status, post.headers.allow], [405, "GET, HEAD"]);
    assert.equal((await get(`${ESTIMATE}?plan=team&seats=10`, READER, "HEAD")).bytes, 0);
  });

  test("accepts what the configured action offers", async () => {
    const [{ endpoint, fields }] = JSON.parse(await readFile(new URL("./actions.json", import.meta.url), "utf8"));
    assert.equal(endpoint, ESTIMATE);
    const { options } = fields.find(({ name }) => name === "plan");
    for (const { value } of options) for (const billing of fields.find(({ name }) => name === "billing").options) {
      assert.equal(planEstimate(new URLSearchParams({ plan: value, seats: "1", billing: billing.value })).status, 200);
    }
    const seats = fields.find(({ name }) => name === "seats");
    for (const value of [seats.min, seats.max]) assert.equal(planEstimate(new URLSearchParams({ plan: "team", seats: String(value) })).status, 200);
  });
});

describe("files over HTTP", () => {
  const referencesIn = (path, body) => {
    const found = path.endsWith(".mjs")
      ? [...body.matchAll(/^\s*(?:import|export)\b[^"'`;]*?from\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|^\s*import\s*["']([^"']+)["']/gm)].map(match => match[1] ?? match[2] ?? match[3])
      : [
          ...[...body.matchAll(/<(?:script|img|iframe)\b[^>]*?\ssrc="([^"]+)"/g), ...body.matchAll(/<(?:link|a)\b[^>]*?\shref="([^"]+)"/g), ...body.matchAll(/url\("?([^")]+)"?\)/g)].map(match => match[1]),
        ];
    return found.map(name => new URL(name.replaceAll("&amp;", "&"), `${site.url}${path}`)).filter(url => url.origin === site.url).map(url => url.pathname + url.search);
  };

  test("every module, icon, font and link a page needs resolves", async () => {
    const seen = new Set();
    const queue = Object.keys(PAGES);
    while (queue.length > 0) {
      const path = queue.shift();
      if (seen.has(path)) continue;
      seen.add(path);
      const answer = await get(path, { ...BROWSER, "sec-fetch-mode": "cors" });
      assert.equal(answer.status, 200, path);
      if (path.endsWith(".mjs")) assert.equal(answer.headers["content-type"], "text/javascript; charset=utf-8", path);
      if (path.endsWith(".mjs")) assert.doesNotMatch(answer.body, /from\s*["']node:/, `${path} runs in a browser`);
      if (path.endsWith(".mjs") || Object.hasOwn(PAGES, path)) queue.push(...referencesIn(path, answer.body));
    }
    for (const path of ["/js/home.mjs", "/js/playground.mjs", "/js/setup.mjs", "/js/demo.mjs", "/core/index.mjs", "/core/html.mjs", "/core/actions.mjs", "/cli/analyze.mjs", "/lib/simulate.mjs"]) assert.ok(seen.has(path), `${path} is reached from a page`);
    assert.equal([...seen].filter(path => path.startsWith("/assets/hosts/")).length, 7);
  });

  test("the modules served are core's own files", async () => {
    assert.equal((await get("/core/index.mjs")).body, await readFile(join(REPO, "core/index.mjs"), "utf8"));
  });

  test("nothing else in the repository is public", async () => {
    for (const path of ["/server.mjs", "/app.mjs", "/site.test.mjs", "/index.html", "/styles/site.css", "/package.json", "/core/core.test.mjs", "/core/README.md", "/cli/check.mjs", "/lib/../server.mjs", "/lib/%2e%2e/server.mjs", "/core/..%2fpackage.json", "//example.com/", "/.git/config", "/nope"]) {
      assert.equal((await get(path)).status, 404, path);
    }
    assert.equal((await get("/setup/")).headers.location, "/setup");
    assert.equal((await get("/", BROWSER, "POST")).status, 405);
    assert.ok((await listAssets()).every(isPublicAsset));
  });
});

describe("the playground", () => {
  test("core does with each sample what the sample says", async () => {
    assert.ok(PRESETS.length >= 5);
    for (const { id, html, url, path, actions, expect } of PRESETS) {
      const list = actions.length > 0 ? readActions(JSON.stringify(actions), { path, url }) : { ok: true, prepared: undefined };
      assert.ok(list.ok, id);
      const result = await inspectPage({ html, url, markdown: true, markdownByAccept: false, client: "reader", actions: list.prepared });
      assert.equal(result.removal.reason, expect.reason, id);
      assert.equal(result.served.decision.outcome, expect.outcome, id);
      assert.equal(result.removal.exact, true, id);
      if (expect.finding) assert.ok(result.findings.some(({ code }) => code === expect.finding), `${id}: ${result.findings.map(({ code }) => code)}`);
      if (expect.nativeActions) assert.equal(result.native.actions.length, expect.nativeActions, id);
      if (expect.outcome === "optimized") assert.ok(result.compactBytes < result.removal.bytesBefore && result.markdownBytes < result.removal.bytesBefore, id);
      else assert.equal(result.served.isOriginal, true, id);
    }
  });

  test("the marked source adds up: kept parts are the compact page, all parts are the original", () => {
    for (const { id, html } of PRESETS) {
      const { segments, compact, bytesBefore, bytesAfter, removed } = describeRemoval(html);
      assert.equal(segments.map(({ text }) => text).join(""), html, id);
      if (compact !== null) assert.equal(segments.filter(({ kind }) => kind === null).map(({ text }) => text).join(""), compact, id);
      assert.equal(Object.values(removed).reduce((sum, { bytes }) => sum + bytes, 0), bytesBefore - bytesAfter, id);
    }
  });

  test("a bad action list is explained, not thrown", () => {
    const at = { path: "/pricing", url: "https://kestrel.example/pricing" };
    assert.match(readActions("{oops", at).error, /^Not valid JSON/);
    assert.match(readActions('[{"path":"/pricing"}]', at).error, /actions/);
    assert.deepEqual([readActions("", at).ok, readActions("", at).error], [true, null]);
  });
});

describe("the setup configurator", () => {
  const plans = [];
  for (const host of HOSTS) for (const format of FORMATS) for (const sink of SINKS) for (const actions of [false, true]) {
    if (unavailable(host.id, "format", format.id) || unavailable(host.id, "sink", sink.id)) continue;
    plans.push(buildPlan({ host: host.id, format: format.id, sink: sink.id, actions, path: "/pricing", origin: "https://www.example.com" }));
  }
  const label = ({ choices }) => [choices.host, choices.format, choices.sink, choices.actions ? "actions" : ""].join(" ");
  const js = plans.flatMap(plan => plan.files.filter(({ lang }) => lang === "js").map(file => ({ plan, file })));
  const read = path => readFile(join(REPO, path), "utf8");

  test("covers every host and sink, and keeps unavailable choices out", () => {
    assert.equal(new Set(plans.map(({ choices }) => choices.host)).size, 8);
    assert.equal(new Set(plans.map(({ choices }) => choices.sink)).size, 7);
    assert.deepEqual([normalize({ host: "nginx", format: "accept", sink: "posthog" }).format, normalize({ host: "nginx", format: "accept", sink: "posthog" }).sink], ["html", "jsonl"]);
    assert.equal(normalize({ host: "aws", sink: "http" }).sink, "aws");
    for (const plan of plans) assert.ok(plan.caveats.length > 0 && plan.rollback && planAsText(plan).includes(plan.guide.url), label(plan));
  });

  test("odd input never reaches a snippet", () => {
    for (const path of ["pricing", "/a b", "/a*", "/a?b", "/'; rm -rf /", "/../x", "/a/../b", "/api/x", "//x", "/$(id)", '/"', "/`x`", 5]) assert.equal(isPath(path), false, String(path));
    for (const origin of ["example.com", "http://example.com", "https://example.com/", "https://a@example.com", "https://x.invalid", "https://exa'mple.com", "https://localhost"]) assert.equal(isOrigin(origin), false, origin);
    assert.ok(isPath("/") && isPath("/guides/migration.html") && isOrigin("https://www.example.com"));
    assert.equal(normalize({ path: "/$(id)" }).path, "/pricing");
  });

  test("every import names a real export", async () => {
    const { exports: published } = JSON.parse(await read("package.json"));
    const external = new Set(["next/server", "redis", "pg", "cloudflare:workers"]);
    const resolved = name => {
      if (name === "marque" || name.startsWith("marque/")) return published[name.replace(/^marque/, ".")];
      if (name.includes("lib/marque/")) return name.split("lib/marque/")[1];
      if (name.startsWith("./marque/")) return name.slice("./marque/".length);
      return name.startsWith("../../analytics/") ? name.slice("../../".length) : undefined;
    };
    const checked = new Set();
    for (const { plan, file } of js) for (const [, names, from] of file.code.matchAll(/^import (.+?) from "([^"]+)"/gm)) {
      if (external.has(from) || /^\.\/(?:sink|actions)\.mjs$/.test(from) || from.endsWith("/marque-config.mjs")) continue;
      const target = resolved(from);
      assert.ok(target, `${label(plan)}: ${from}`);
      const module = await import(pathToFileURL(join(REPO, target)));
      for (const name of names.replace(/[{}]/g, "").split(",").map(part => part.trim()).filter(Boolean)) assert.ok(name in module, `${label(plan)}: ${name} from ${from}`);
      checked.add(from);
    }
    assert.ok(checked.size >= 10, [...checked].join(", "));
  });

  test("every JavaScript file parses", async () => {
    const dir = join(temp, "syntax");
    await mkdir(dir);
    const unique = [...new Set(js.map(({ file }) => file.code))];
    await Promise.all(unique.map(async (code, i) => {
      const file = join(dir, `${i}.mjs`);
      await writeFile(file, code);
      await run(process.execPath, ["--check", file]);
    }));
  });

  test("every actions list is one core accepts, and every file a command names exists", async () => {
    for (const plan of plans) {
      for (const { lang, code } of plan.files) {
        const inline = lang === "json" ? code : code.match(/^MARQUE_ACTIONS = '(.+)'$/m)?.[1];
        if (inline) assert.equal(prepareActions(JSON.parse(inline), { paths: ["/pricing"] }).actions.length, 1, label(plan));
      }
      for (const { code } of [...plan.run, ...plan.verify]) for (const [, path] of code.matchAll(/(?:^|[\s/])((?:adapters|cli|examples|analytics|integration)\/[\w./-]+\.(?:mjs|md|conf))/g)) {
        assert.ok(existsSync(join(REPO, path)), `${label(plan)}: ${path}`);
      }
      assert.ok(existsSync(join(REPO, plan.guide.path)));
    }
  });

  test("every flag, variable and parameter exists where it is used", async () => {
    const help = async file => (await run(process.execPath, [join(REPO, file), "--help"])).stdout;
    const known = {
      check: await help("cli/check.mjs"), vercel: await help("adapters/vercel/overlay.mjs"), static: await read("adapters/static/build.mjs"),
      cloudflare: await read("adapters/cloudflare/index.mjs"), aws: await read("adapters/aws/template.yaml"),
      awsBuild: (await Promise.all((await readdir(join(REPO, "adapters/aws/scripts"))).filter(name => name.endsWith(".mjs")).map(name => read(`adapters/aws/scripts/${name}`)))).join("\n"),
    };
    const flags = text => [...text.matchAll(/(?<=\s)--([a-z][a-z-]+)/g)].map(match => match[1]);
    const measure = (await run(process.execPath, [join(REPO, "cli/check.mjs"), "measure", "--help"])).stdout;
    for (const plan of plans) {
      const { host } = plan.choices;
      const [check, live] = plan.verify;
      for (const flag of flags(check.code)) assert.ok(known.check.includes(`--${flag}`), `check --${flag}`);
      for (const flag of flags(live.code)) assert.ok(measure.includes(`--${flag}`), `measure --${flag}`);
      const code = plan.run.map(step => step.code).join("\n");
      if (host === "vercel") for (const flag of flags(code.match(/overlay\.mjs[^\n]*(?:\\\n[^\n]*)*/)[0])) assert.ok(known.vercel.includes(`--${flag}`), `overlay --${flag}`);
      if (["nginx", "caddy", "node"].includes(host)) for (const flag of flags(code.match(/static\/build\.mjs[^\n]*(?:\\\n[^\n]*)*/)[0])) assert.ok(known.static.includes(flag), `static --${flag}`);
      if (host === "cloudflare") for (const [, name] of plan.files[0].code.matchAll(/^(MARQUE_\w+) = /gm)) assert.ok(known.cloudflare.includes(name.replace("MARQUE_", "")), name);
      if (host === "aws") {
        for (const [, name] of code.matchAll(/^ {4}['"](\w+)=/gm)) assert.match(known.aws, new RegExp(`^  ${name}:`, "m"), name);
        for (const flag of flags(code.match(/npm run build -- [^\n]*/)[0].replace("build --", "build"))) assert.ok(known.awsBuild.includes(flag), `aws build --${flag}`);
      }
    }
    const lastLine = known.cloudflare.trimEnd().split("\n").at(-1);
    assert.match(lastLine, /^export default createWorker\(/, "the Worker's last line is the one the snippet replaces");
  });

  test("the custom, Node.js and Next.js files run", async () => {
    // Real files in a project that has Marque where each plan says it is.
    const page = `<!doctype html><html><head><title>Kestrel pricing</title><style>${".a{color:red}".repeat(200)}</style></head><body><main><h1>Pricing</h1><p>Team costs $49 per seat, per month, with SSO and audit logs for everyone.</p></main></body></html>`;
    const ask = headers => new Request("https://www.example.com/pricing", { headers });
    const builds = new Map(); // a static build depends on the format and the actions, not on the sink
    let tried = 0;
    for (const plan of plans) {
      const { host, format, sink, actions } = plan.choices;
      if (!["custom", "node", "nextjs"].includes(host) || (["redis", "postgres", "aws"].includes(sink) && host !== "nextjs")) continue;
      const dir = join(temp, `run-${tried++}`);
      const put = async (name, text) => { const file = join(dir, name); await mkdir(dirname(file), { recursive: true }); await writeFile(file, text); };
      await put("package.json", '{"type":"module"}');
      await mkdir(join(dir, "node_modules/next"), { recursive: true });
      await writeFile(join(dir, "node_modules/next/package.json"), '{"name":"next","type":"module","exports":{"./server":"./server.js"}}');
      await writeFile(join(dir, "node_modules/next/server.js"), "export const after = () => {};");
      await symlink(REPO, join(dir, "node_modules/marque"));
      for (const { name, code } of plan.files) await put(name, code);

      let handle;
      if (host === "custom") {
        const { createHandler } = await import(pathToFileURL(join(dir, "handler.mjs")));
        handle = createHandler(async () => new Response(page, { headers: { "content-type": "text/html", "cache-control": "public, max-age=60" } }));
      } else if (host === "node") {
        await symlink(REPO, join(dir, "marque"));
        await put("dist/pricing.html", page);
        const command = plan.run[0].code;
        if (builds.has(command)) await cp(builds.get(command), join(dir, "dist"), { recursive: true });
        else {
          const [, ...args] = command.replaceAll("\\\n", " ").split(/\s+/);
          await run(process.execPath, args, { cwd: dir });
          builds.set(command, join(dir, "dist"));
        }
        const cwd = process.cwd();
        process.chdir(dir);
        try { ({ handle } = await import(pathToFileURL(join(dir, "handle.mjs")))); } finally { process.chdir(cwd); }
      } else {
        await symlink(REPO, join(dir, "lib/marque"));
        const config = (await import(pathToFileURL(join(dir, "next.config.mjs")))).default;
        assert.ok((await config.rewrites()).beforeFiles.length > 0);
        const route = await import(pathToFileURL(join(dir, "app/api/marque/[...path]/route.js")));
        assert.equal(typeof route.GET, "function", label(plan));
        continue; // its request needs a running site to fetch from
      }
      if (sink !== "off") continue; // a request would log or send an event
      const compact = await (await handle(ask(READER))).text();
      assert.ok(compact.includes("$49") && !compact.includes("<style"), label(plan));
      assert.equal(compact.includes("/api/availability"), actions, label(plan));
      const markdown = await handle(ask(READER_MARKDOWN));
      assert.equal(markdown.headers.get("content-type").startsWith("text/markdown"), format !== "html", label(plan));
      const unnamed = await handle(ask({ "user-agent": "example-fetcher/1.0", accept: "text/markdown" }));
      assert.equal(unnamed.headers.get("content-type").startsWith("text/markdown"), format === "accept", label(plan));
      assert.ok((await (await handle(ask(BROWSER))).text()).includes("<style"), label(plan));
    }
    assert.ok(tried >= 40, String(tried));
  });
});

describe("the static build", () => {
  let built;
  before(async () => { built = await buildSite({ siteOrigin: "https://marque.example", outDir: join(temp, "build"), vercel: true }); });
  const fromDisk = path => readFile(join(built.publicDir, path)).catch(() => null);

  test("holds every page and every file the pages load", async () => {
    for (const file of ["index.html", "playground.html", "setup.html", "pricing-demo.html", "core/index.mjs", "js/playground.mjs", "cli/analyze.mjs", "assets/hosts/aws.svg", "assets/fonts/OFL.txt"]) assert.ok(await fromDisk(file), file);
    for (const path of await listAssets()) assert.ok(await fromDisk(path), path);
    const home = (await fromDisk("index.html")).toString("utf8");
    assert.match(home, /<link rel="canonical" href="https:\/\/marque\.example\/">/);
    assert.doesNotMatch(home, /127\.0\.0\.1/);
    assert.ok(!built.files.some(file => /test|server|build/.test(file)));
  });

  test("the Worker serves it as the Node server does", async () => {
    const asked = [];
    const env = { ASSETS: { fetch: async request => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      const body = await fromDisk(pathname);
      return body === null ? new Response(null, { status: 404 }) : new Response(body);
    } } };
    const ask = (path, headers) => worker.fetch(new Request(`https://marque.example${path}`, { headers }), env);
    const original = await (await ask("/", { "user-agent": BROWSER["user-agent"], accept: BROWSER.accept })).text();
    assert.equal(original, (await fromDisk("index.html")).toString("utf8"));
    const compact = await (await ask("/", READER)).text();
    assert.ok(compact.length < original.length && compact.includes(ESTIMATE));
    const markdown = await ask("/pricing-demo", READER_MARKDOWN);
    assert.equal(markdown.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.match(await markdown.text(), /https:\/\/marque\.example\/api\/plan-estimate/);
    assert.equal((await (await ask(`${ESTIMATE}?plan=free&seats=1`, READER)).json()).available, true);
    assert.equal((await ask("/core/index.mjs", {})).headers.get("content-type"), "text/javascript; charset=utf-8");
    for (const path of ["/site.json", "/index.html", "/nope"]) assert.equal((await ask(path, {})).status, 404, path);
    assert.ok(asked.includes("/pricing-demo.html"));
    await assert.rejects(async () => {
      const fresh = await import("./worker.mjs?empty");
      await fresh.default.fetch(new Request("https://marque.example/"), { ASSETS: { fetch: async () => new Response(null, { status: 404 }) } });
    }, /Run node site\/build\.mjs first/);
  });

  test("the Vercel output has Marque, the action's function and clean paths", async () => {
    assert.deepEqual(built.overlay.paths, [...ENROLLED_PATHS]);
    assert.ok(built.overlay.markdown && built.overlay.markdownByAccept);
    assert.deepEqual(built.overlay.actions.map(({ endpointStatus }) => endpointStatus), ["function", "function", "function"]);
    for (const { path, rawBytes, compactBytes, markdownBytes } of built.overlay.enrolledSummary) assert.ok(markdownBytes < compactBytes && compactBytes < rawBytes, path);
    const output = join(built.vercelDir, ".vercel/output");
    const config = JSON.parse(await readFile(join(output, "config.json"), "utf8"));
    assert.equal(config.overrides["pricing-demo.html"].path, "pricing-demo");
    const { default: estimate } = await import(pathToFileURL(join(output, "functions/api/plan-estimate.func/index.js")));
    assert.equal((await (estimate(new Request(`https://marque.example${ESTIMATE}?plan=team&seats=10`))).json()).dueEachPeriod, 490);
  });

  test("replaces only its own folder, and needs an exact origin", async () => {
    await buildSite({ siteOrigin: "https://marque.example", outDir: join(temp, "build") });
    assert.equal(existsSync(built.vercelDir), false, "a build without --vercel leaves no old Vercel output");
    const foreign = join(temp, "foreign");
    await mkdir(join(foreign, "public"), { recursive: true });
    await assert.rejects(buildSite({ siteOrigin: "https://marque.example", outDir: foreign }), /holds files this build didn't write/);
    for (const siteOrigin of ["https://marque.example/", "marque.example", "ftp://marque.example"]) await assert.rejects(buildSite({ siteOrigin, outDir: join(temp, "x") }), /exact origin/);
  });
});
