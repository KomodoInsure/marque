#!/usr/bin/env node
// Serves the Marque site with Node's own http module and no dependencies.
//
//   node site/server.mjs                 http://127.0.0.1:4173, for local use
//   SITE_ORIGIN=https://marque.example HOST=0.0.0.0 PORT=8080 node site/server.mjs
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createSiteHandler } from "./app.mjs";
import { loadAsset, renderSite } from "./files.mjs";

/** A Node request as a Web Request. The host is ours, not the client's: nothing here depends on it. */
function toRequest(incoming, origin) {
  const headers = new Headers();
  for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
    const name = incoming.rawHeaders[i];
    if (!name.startsWith(":")) headers.append(name, incoming.rawHeaders[i + 1]);
  }
  const target = incoming.url.startsWith("/") ? incoming.url : "/";
  return new Request(new URL(`${origin}${target}`), { method: incoming.method, headers });
}

/**
 * @param {{ host?: string, port?: number, origin?: string, onDecision?: (decision: object, path: string) => void }} [options]
 * @returns {Promise<{ url: string, origin: string, close: () => Promise<void> }>}
 */
export async function startServer({ host = "127.0.0.1", port = 0, origin, onDecision } = {}) {
  let handle = null;
  const server = createServer(async (incoming, outgoing) => {
    try {
      const response = await handle(toRequest(incoming, siteOrigin));
      outgoing.writeHead(response.status, [...response.headers].flat());
      if (response.body === null) outgoing.end();
      else await pipeline(Readable.fromWeb(response.body), outgoing);
    } catch (error) {
      if (error?.code === "ERR_STREAM_PREMATURE_CLOSE") return; // the client left
      if (!outgoing.headersSent) outgoing.writeHead(error instanceof TypeError ? 400 : 500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      outgoing.end(error instanceof TypeError ? "Bad request\n" : "Something went wrong\n");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const url = `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`;
  const siteOrigin = origin ?? url;
  const { pages, actions } = await renderSite(siteOrigin);
  handle = createSiteHandler({ origin: siteOrigin, actions, loadPage: async path => pages[path] ?? null, loadAsset, onDecision });
  return {
    url,
    origin: siteOrigin,
    close: () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { url } = await startServer({
    host: process.env.HOST || "127.0.0.1",
    port: Number(process.env.PORT || 4173),
    origin: process.env.SITE_ORIGIN || undefined,
    onDecision: ({ outcome, reason, bytesBefore, bytesAfter, format }, path) => {
      if (outcome === "optimized") console.log(`${path} ${format} ${bytesBefore} -> ${bytesAfter} bytes`);
      else if (process.env.VERBOSE) console.log(`${path} original (${reason})`);
    },
  });
  console.log(`Marque site: ${url}`);
}
