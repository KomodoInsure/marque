// One page through the real core, in memory: a made-up request, a made-up 200
// response, and whatever optimize() returns. Runs in a browser or in Node, and makes
// no network request.
import { analyzeHtml } from "../../cli/analyze.mjs";
import { extractActions, htmlToMarkdown, optimize, optimizeHtml, prepareActions, previewActions } from "../../core/index.mjs";
import { byteLength, describeRemoval } from "./removed.mjs";

export const CLIENTS = Object.freeze({
  browser: Object.freeze({ name: "Browser", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36", accept: "text/html,application/xhtml+xml,*/*;q=0.8", navigation: true }),
  reader: Object.freeze({ name: "Assistant", userAgent: "Claude-User/1.0", accept: "*/*" }),
  readerMarkdown: Object.freeze({ name: "Assistant that prefers Markdown", userAgent: "Claude-User/1.0", accept: "text/markdown, text/html;q=0.9, */*;q=0.1" }),
  unnamed: Object.freeze({ name: "Unnamed client that prefers Markdown", userAgent: "example-fetcher/1.0", accept: "text/markdown, */*;q=0.1" }),
  crawler: Object.freeze({ name: "GPTBot", userAgent: "GPTBot/1.2", accept: "*/*" }),
});

/** The parts of a Request that core reads. A browser may refuse to set User-Agent on a real one. */
export function requestFor(client, url) {
  const headers = new Headers({ accept: client.accept, "user-agent": client.userAgent });
  if (client.navigation) {
    headers.set("sec-fetch-mode", "navigate");
    headers.set("upgrade-insecure-requests", "1");
  }
  return { url, method: "GET", headers };
}

/** Serve `html` to `client` and report what core decided. */
export async function serve({ html, url, client, markdown = false, markdownByAccept = false, actions, cacheControl = "public, max-age=300" }) {
  const { pathname } = new URL(url);
  let decision = null;
  let actionStatus = null;
  const deliveries = [];
  const page = new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": cacheControl, etag: '"page"' } });
  const response = await optimize(requestFor(client, url), page, [pathname], {
    markdown, markdownByAccept, url, actions,
    onDecision: value => { decision = value; },
    onActions: value => { actionStatus = value; },
    onActionDelivery: value => { deliveries.push(value); },
  });
  const body = await response.text();
  return { body, bytes: byteLength(body), headers: [...response.headers], isOriginal: response === page, decision, actionStatus, deliveries };
}

/** Parse and check a list of actions with core's own rules. Never throws. */
export function readActions(text, { path, url }) {
  if (text.trim() === "") return { ok: true, prepared: prepareActions(undefined), previews: [], error: null };
  let list;
  try {
    list = JSON.parse(text);
  } catch (error) {
    return { ok: false, prepared: null, previews: [], error: `Not valid JSON. ${error.message}` };
  }
  try {
    const prepared = prepareActions(list, { paths: [path] });
    const previews = prepared.actions.length > 0 ? [previewActions(prepared, path, { url })] : [];
    const refused = previews.find(preview => !preview.ok);
    return refused
      ? { ok: false, prepared: null, previews, error: `previewActions() refused the list: ${refused.reason}` }
      : { ok: true, prepared, previews, error: null };
  } catch (error) {
    return { ok: false, prepared: null, previews: [], error: error.message };
  }
}

/**
 * What the actions box holds after an edit elsewhere on the page. `sample` is the list the page
 * put there itself. While nobody has changed it, it leaves with the sample page's HTML and follows
 * the address. A list someone wrote or changed is never touched.
 * @param {{ text: string, sample: string | null, edited: "html" | "url", pathname?: string }} options
 */
export function actionsAfterEdit({ text, sample, edited, pathname }) {
  if (sample === null || text !== sample) return text;
  if (edited === "html") return "";
  return JSON.stringify(JSON.parse(text).map(action => ({ ...action, path: pathname })), null, 2);
}

/** Everything the playground shows about one page. */
export async function inspectPage({ html, url, markdown, markdownByAccept, client = "readerMarkdown", actions }) {
  const { pathname } = new URL(url);
  const removal = describeRemoval(html);
  const list = actions?.actions.length > 0 ? actions : undefined;
  const compact = optimizeHtml(html, { url, path: pathname, actions: list });
  // Markdown as core would make it, whether or not this request would get it.
  const markdownBody = removal.compact === null ? null : htmlToMarkdown(removal.compact, { url, originalHtml: html, actions: list, path: pathname });
  const served = await serve({ html, url, client: CLIENTS[client], markdown, markdownByAccept, actions: list });
  const native = extractActions(html, { url });
  let findings = [], questions = [];
  try {
    const review = analyzeHtml({ originalHtml: html, transformedHtml: removal.compact ?? html, baseUrl: url });
    findings = review.findings;
    questions = review.questions ?? [];
  } catch {
    // The findings come from the CLI's analyzer and are advice only.
  }
  return { removal, compact, compactBytes: byteLength(compact), markdownBody, markdownBytes: markdownBody === null ? null : byteLength(markdownBody), served, native, findings, questions };
}
