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
import { exactOrigin, isLoopback } from "./origin.mjs";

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
 * The Node request listener for a Web handler. Only a request that can't be read is a 400.
 * Anything that fails after that is the site's own fault: a 500, and it goes to `onError`.
 * @param {{ origin: string, handle: (request: Request) => Promise<Response>, onError?: (error: unknown) => void }} options
 */
export function createListener({ origin, handle, onError = error => console.error("site:", error) }) {
  const answer = (outgoing, status, message) => {
    outgoing.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    outgoing.end(`${message}\n`);
  };
  return async function listener(incoming, outgoing) {
    let request;
    try {
      request = toRequest(incoming, origin);
    } catch {
      return answer(outgoing, 400, "Bad request");
    }
    try {
      const response = await handle(request);
      outgoing.writeHead(response.status, [...response.headers].flat());
      if (response.body === null) outgoing.end();
      else await pipeline(Readable.fromWeb(response.body), outgoing);
    } catch (error) {
      if (error?.code === "ERR_STREAM_PREMATURE_CLOSE") return; // the client left
      onError(error);
      if (outgoing.headersSent) outgoing.destroy();
      else answer(outgoing, 500, "Something went wrong");
    }
  };
}

/**
 * Renders the site, and only then listens. The one exception is `port: 0` without an `origin`,
 * for tests: the address is part of the pages, so the port has to be known first.
 * @param {{ host?: string, port?: number, origin?: string, onDecision?: (decision: object, path: string) => void }} [options]
 *   `origin` is required unless `host` is a loopback address
 * @returns {Promise<{ url: string, origin: string, close: () => Promise<void> }>}
 */
export async function startServer({ host = "127.0.0.1", port = 0, origin, onDecision } = {}) {
  if (origin !== undefined) exactOrigin(origin, "SITE_ORIGIN");
  else if (!isLoopback(host)) throw new TypeError(`site: SITE_ORIGIN is required when HOST is ${host}. It goes into canonical links and into the action's address`);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError("site: PORT must be a whole number from 0 to 65535");

  const server = createServer();
  const listen = () => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const urlOf = (name, number) => `http://${name.includes(":") ? `[${name}]` : name}:${number}`;
  const serveAt = async siteOrigin => {
    const { pages, actions } = await renderSite(siteOrigin);
    return createSiteHandler({ origin: siteOrigin, actions, loadPage: async path => pages[path] ?? null, loadAsset, onDecision });
  };

  let siteOrigin = origin ?? (port === 0 ? null : new URL(urlOf(host, port)).origin);
  if (siteOrigin !== null) {
    server.on("request", createListener({ origin: siteOrigin, handle: await serveAt(siteOrigin) }));
    await listen();
  } else {
    await listen();
    siteOrigin = urlOf(server.address().address, server.address().port);
    // Added before the first connection can be read, so an early request waits for the pages.
    const ready = serveAt(siteOrigin);
    server.on("request", createListener({ origin: siteOrigin, handle: async request => (await ready)(request) }));
    try {
      await ready;
    } catch (error) {
      server.close();
      throw error;
    }
  }
  const { address, port: actual } = server.address();
  return {
    url: urlOf(address, actual),
    origin: siteOrigin,
    close: () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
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
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
