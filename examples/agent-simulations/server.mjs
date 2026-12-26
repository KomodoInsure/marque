#!/usr/bin/env node
// Serves one test site in one variant on 127.0.0.1, for one trial, and logs what was
// requested. Node built-ins and Marque's own core only.
//
//   node examples/agent-simulations/server.mjs --site pricing --variant marque_markdown --log /tmp/trial.ndjson
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import http from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { optimize, prepareActions } from "../../core/index.mjs";
import { SITES, readParams } from "./sites/index.mjs";

export const HOST = "127.0.0.1";
const READER = "Claude-User/1.0";

/** What each variant serves. The two action variants differ only in format. */
export const VARIANTS = Object.freeze({
  original_html: { format: null, actions: false },
  compact_html: { format: "html", actions: false },
  marque_markdown: { format: "markdown", actions: false },
  marque_actions_html: { format: "html", actions: true },
  marque_actions_markdown: { format: "markdown", actions: true },
});

/**
 * How the configured action is worded and where its section goes. `described` and
 * `plain` are plain operator configuration. `top` and `example` edit the Markdown
 * after Marque wrote it. Marque has put the section first by itself since 9e6baab, so
 * with that core `top` is the same page as `described`.
 */
export const WORDINGS = Object.freeze({
  plain: { description: false, top: false, example: false },
  described: { description: true, top: false, example: false },
  top: { description: true, top: true, example: false },
  example: { description: true, top: true, example: true },
});

const HEADING = "\n## Actions\n";
const END_OF_SECTION = "\n<!-- End of actions -->\n"; // only when Marque put the section first

/** Move the Actions section in front of the page's first heading unless it is there already, and optionally add a filled-in URL. */
export function rearrange(markdown, { top, example }, exampleUrl) {
  if (!top) return markdown;
  const addExample = section => example ? section.replace(/^- Query template: .*$/m, line => `${line}\n- Example: \`GET ${exampleUrl}\``) : section;
  const end = markdown.indexOf(END_OF_SECTION);
  if (end !== -1) return addExample(markdown.slice(0, end)) + markdown.slice(end);
  const at = markdown.lastIndexOf(HEADING);
  if (at === -1) return markdown;
  const body = addExample(markdown.slice(at + 1).trimEnd());
  const rest = markdown.slice(0, at);
  const heading = rest.search(/^# /m);
  const insertAt = heading === -1 ? 0 : heading;
  return `${rest.slice(0, insertAt)}${body}\n\n${rest.slice(insertAt)}`;
}

/** An example query that is valid but never the task's own inputs. */
export function exampleQuery(site) {
  const params = new URLSearchParams();
  for (const field of site.action.fields) {
    const wanted = String(site.task.expectedParams[field.name]);
    params.set(field.name, field.type === "select" ? field.options.find(o => o.value !== wanted).value : String(Number(wanted) === 5 ? 6 : 5));
  }
  return params.toString();
}

const sameParams = (a, b) => Object.keys(b).every(key => a[key] === b[key]) && Object.keys(a).length === Object.keys(b).length;

/**
 * Start one trial's site.
 * @param {{ site: string, variant: string, wording?: string, clean?: boolean, seed?: string, port?: number, logPath?: string }} options
 */
export async function startSite({ site: siteId, variant, wording = "plain", clean = false, seed = "0", port = 0, logPath }) {
  const site = SITES[siteId];
  const mode = VARIANTS[variant];
  const words = WORDINGS[wording];
  if (!site || !mode || !words) throw new TypeError("unknown site, variant or wording");
  const paths = Object.keys(site.pages);
  const { description, ...plain } = site.action;
  const actions = mode.actions ? prepareActions([words.description ? { ...plain, description } : plain], { paths }) : undefined;
  const records = [];
  if (logPath) mkdirSync(dirname(logPath), { recursive: true });
  // Known paths, statuses, sizes and checked parameters only: no headers, addresses, raw queries or unknown paths.
  const log = record => {
    const line = { ts: new Date().toISOString(), ...record };
    records.push(line);
    if (logPath) appendFileSync(logPath, `${JSON.stringify(line)}\n`);
  };
  let origin;

  async function servePage(path) {
    const html = site.pages[path]({ clean });
    const original = new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
    if (mode.format === null) return { response: original, format: "html", originalBytes: Buffer.byteLength(html) };
    // Every client gets the variant, whatever it sends: Marque sees a named reader that asks for the format.
    const request = new Request(origin + path, { headers: { "user-agent": READER, accept: mode.format === "markdown" ? "text/markdown, text/html;q=0.5" : "text/html" } });
    let decision;
    let response = await optimize(request, original, paths, { markdown: true, actions, url: origin + path, onDecision: d => { decision = d; } });
    if (decision.outcome !== "optimized" || decision.format !== mode.format) throw new Error(`Marque did not serve ${mode.format} for ${path}: ${decision.reason}`);
    if (words.top && mode.format === "markdown") {
      const text = rearrange(await response.text(), words, `${origin}${site.action.endpoint}?${exampleQuery(site)}`);
      response = new Response(text, { headers: response.headers });
    }
    return { response, format: mode.format, originalBytes: Buffer.byteLength(html) };
  }

  const server = http.createServer(async (req, res) => {
    const isHead = req.method === "HEAD";
    const send = (status, headers, body) => {
      res.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
      res.end(isHead ? undefined : body);
      return isHead ? 0 : Buffer.byteLength(body);
    };
    const json = (status, value) => send(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, `${JSON.stringify(value)}\n`);
    try {
      const url = new URL(req.url, origin);
      const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
      const method = isHead ? "HEAD" : req.method === "GET" ? "GET" : "OTHER";
      if (method === "OTHER") {
        log({ event: "error", path: "<other>", method, status: 405, bytes: json(405, { error: "method_not_allowed" }) });
      } else if (Object.hasOwn(site.pages, path)) {
        const { response, format, originalBytes } = await servePage(path);
        const bytes = send(200, Object.fromEntries(response.headers), await response.text());
        log({ event: "page_view", path, method, status: 200, bytes, format, original_bytes: originalBytes });
      } else if (path === site.action.endpoint) {
        const params = readParams(site.action.fields, url.searchParams);
        if (params === null) {
          const allowed = Object.fromEntries(site.action.fields.map(f => [f.name, f.options ? f.options.map(o => o.value) : `whole number from ${f.min} to ${f.max}`]));
          log({ event: "action_call", path, method, status: 400, bytes: json(400, { error: "invalid_request", allowed }), valid: false, matched: false });
        } else {
          const bytes = json(200, site.answerAction(params, seed));
          log({ event: "action_call", path, method, status: 200, bytes, valid: method === "GET", matched: method === "GET" && sameParams(params, site.task.expectedParams), params });
        }
      } else if (/^\/_next\/static\/chunks\/[0-9a-f]{8}\.js$/.test(path)) {
        const id = path.slice(-11, -3);
        const bytes = send(200, { "content-type": "text/javascript; charset=utf-8" }, `"use strict";(self.webpackChunk_N_E=self.webpackChunk_N_E||[]).push([["${id}"],{${parseInt(id, 16) % 9000}:(e,t,n)=>{n.d(t,{Z:()=>r});var r=n(5893)}}]);\n`);
        log({ event: "asset_load", path: "<chunk>", method, status: 200, bytes });
      } else {
        const bytes = send(404, { "content-type": "text/plain; charset=utf-8" }, "Not found\n");
        log({ event: "not_found", path: "<other>", method, status: 404, bytes });
      }
    } catch {
      if (!res.headersSent) json(500, { error: "internal" });
      log({ event: "error", path: "<other>", method: "OTHER", status: 500, bytes: 0 });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, resolve);
  });
  origin = `http://${HOST}:${server.address().port}`;
  return {
    origin, records, server,
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); }),
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    site: { type: "string" }, variant: { type: "string" }, wording: { type: "string" }, clean: { type: "boolean" },
    seed: { type: "string" }, port: { type: "string" }, log: { type: "string" },
  } });
  const running = await startSite({ ...values, port: Number(values.port ?? 0), logPath: values.log });
  console.log(JSON.stringify({ event: "ready", url: `${running.origin}/` }));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => running.close().then(() => process.exit(0)));
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`${error.message}\nusage: node server.mjs --site <${Object.keys(SITES).join("|")}> --variant <${Object.keys(VARIANTS).join("|")}> [--wording <${Object.keys(WORDINGS).join("|")}>] [--clean] [--seed <text>] [--port <n>] [--log <path>]`);
    process.exit(2);
  });
}
