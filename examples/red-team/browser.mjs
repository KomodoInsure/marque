// Compares a page with its optimized version in a real browser: random markup, with scripts on and off.
//
// Apart from what Marque removes on purpose, both must give the same document.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { optimizeHtml } from "../../core/index.mjs";
import { ATTACKS, TEXT } from "./parser.mjs";
import { createRandom } from "./random.mjs";

const ELEMENTS = ["svg", "math", "foreignObject", "desc", "title", "mi", "mtext", "annotation-xml", "mglyph", "style", "script", "textarea", "xmp", "iframe",
  "noembed", "noframes", "noscript", "select", "option", "template", "p", "div", "span", "table", "tr", "td", "b", "a", "g", "path", "button", "form"];
const PIECES = ["<!--", "-->", "--!>", "<!-- c -->", "<!---->", "<![CDATA[", "]]>", "<", "&", "&lt", "lt;", "amp;", "img evil>", "<img evil>", '<img title="', '">',
  "<a title='", "'>", "<?x>", "<!x>", "</>", "</ x>", "<style>", "</style>", "<script>", "</script>", "<script/>", "<style/>", "<svg/>", "<link rel=stylesheet>",
  '<annotation-xml encoding="text/html">', "<br>", "</p>", "</br>", "<font color=x>", "<meta>", "x", " ", ">", '"', "=", "<input>", "<path/>", "<svg>", "</svg>",
  "<math>", "</math>", "<foreignObject>", "</foreignObject>", "<!--<script>", '<b style="color:red">', "<b style=color:red", "</path>", "</g>", "</select>", "</template>",
  "<frameset>", "<frame evil>"];

function randomPage({ below, pick }) {
  let html = below(8) === 0 ? "" : TEXT; // <frameset> counts only before any text
  const open = [];
  for (let n = 3 + below(12); n > 0; n--) {
    const kind = below(10);
    if (kind < 4) {
      open.push(pick(ELEMENTS));
      html += `<${open[open.length - 1]}>`;
    } else if (kind < 6 && open.length > 0) html += `</${open.splice(open.length - 1 - below(Math.min(2, open.length)), 1)[0]}>`;
    else html += pick(PIECES);
  }
  return html.startsWith(TEXT) ? html : html + TEXT;
}

/** Runs in the browser. Returns [index, new live elements, whether the documents differ] of each bad pair. */
function comparePairs(pairs) {
  const normalize = (root, isScripted) => {
    for (const e of [...root.querySelectorAll("*")]) {
      if (e.localName === "script" || e.localName === "style") e.remove();
      else if (e.localName === "link" && e.getAttribute("rel") === "stylesheet") e.replaceWith(...e.childNodes); // in <svg> it can have children
      else {
        e.removeAttribute("style");
        if (isScripted && e.localName === "noscript") e.textContent = "";
        if (e.localName === "template" && e.content) normalize(e.content, isScripted);
      }
    }
    const comments = document.createNodeIterator(root, NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_PROCESSING_INSTRUCTION); // "<?x>" is either
    const found = [];
    for (let c; (c = comments.nextNode()); ) found.push(c);
    for (const c of found) c.remove();
    root.normalize();
    return root;
  };
  const frame = document.body.appendChild(document.createElement("iframe"));
  const parsers = [
    [false, html => new DOMParser().parseFromString(html, "text/html")],
    [true, html => {
      const page = frame.contentDocument;
      page.open();
      page.write(html);
      page.close();
      return page;
    }],
  ];
  const bad = [];
  pairs.forEach(([before, after], i) => {
    for (const [isScripted, parse] of parsers) {
      const read = html => {
        const page = parse(html);
        const evil = page.querySelectorAll("[evil]").length;
        return [evil, normalize(page, isScripted).documentElement.outerHTML];
      };
      const [[evilBefore, domBefore], [evilAfter, domAfter]] = [read(before), read(after)];
      if (evilAfter > evilBefore || domBefore !== domAfter) bad.push([i, evilAfter - evilBefore, domBefore !== domAfter]);
    }
  });
  frame.remove();
  return bad;
}

/**
 * @param {{ browser: string, seed?: number, pages?: number }} options `browser` is a Chrome or chrome-headless-shell program.
 * @returns {{ checked: number, failures: string[], differences: string[] }} `failures` are pages that gained a live element.
 */
export function runBrowser({ browser, seed = 1, pages = 5_000 }) {
  const random = createRandom(seed);
  const pairs = new Map();
  for (const [body] of Object.values(ATTACKS)) pairs.set(TEXT + body, optimizeHtml(TEXT + body));
  while (pairs.size < pages) {
    const html = randomPage(random);
    const out = optimizeHtml(html);
    if (out !== html) pairs.set(html, out);
  }
  const list = [...pairs];
  const dir = mkdtempSync(path.join(tmpdir(), "marque-red-team-"));
  try {
    const file = path.join(dir, "compare.html");
    const data = JSON.stringify(list).replaceAll("<", "\\u003c");
    writeFileSync(file, `<!DOCTYPE html><meta charset="utf-8"><body><script>
const bad = (${comparePairs})(${data});
document.body.textContent = "";
const result = document.body.appendChild(document.createElement("pre"));
result.textContent = "@@" + JSON.stringify(bad) + "@@";
</script>`);
    const args = ["--headless", "--no-sandbox", `--user-data-dir=${path.join(dir, "profile")}`, "--virtual-time-budget=100000", "--dump-dom", pathToFileURL(file).href];
    const { stdout, error } = spawnSync(browser, args, { encoding: "utf8", maxBuffer: 2 ** 29, timeout: 300_000 });
    const match = /<pre>@@(.*)@@<\/pre>/s.exec(stdout ?? "");
    if (!match) throw new Error(`the browser gave no result${error ? `: ${error.message}` : ""}`);
    const show = i => list[i].map(html => JSON.stringify(html.replace(TEXT, "[text]"))).join(" became ");
    const bad = JSON.parse(match[1]);
    return {
      checked: list.length,
      failures: [...new Set(bad.filter(([, evil]) => evil > 0).map(([i]) => show(i)))],
      differences: [...new Set(bad.filter(([, evil]) => evil <= 0).map(([i]) => show(i)))],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
