// CPU time of hostile pages of 2 MiB (DEFAULT_MAX_BYTES) and of hostile headers.
//
// Most cases repeat one small unit, so anything quadratic takes seconds instead of milliseconds.
import { DEFAULT_MAX_BYTES, extractActions, htmlToMarkdown, inspectRequestDelivery, optimizeHtml } from "../../core/index.mjs";
import { hasCanonicalLinkHeader } from "../../core/optimize.mjs";
import { TEXT } from "./parser.mjs";

const URL_ = "https://site.example/page";
const FORM = "<form action=/s id=f><input name=q><button>Go</button></form>";
const HEADER_BYTES = 65_536; // far more than any of the four platforms lets through

const fill = (unit, before = "", after = "", max = Infinity) =>
  before + unit.repeat(Math.min(max, Math.floor((DEFAULT_MAX_BYTES - before.length - after.length) / unit.length))) + after;
const styled = (css, body = FORM) => `${TEXT}<style>${css}</style>${body}`;
const button = attributes => `<form action=/s ${attributes}><button>Go</button></form>`;

const html = page => optimizeHtml(page);
const markdown = page => htmlToMarkdown(page, { url: URL_ });
const actions = page => extractActions(page, { url: URL_ });
const deliver = request => inspectRequestDelivery(request, ["/page"], { markdown: true, markdownByAccept: true });
const request = (name, value) => new Request(URL_, { headers: { "user-agent": "Claude-User/1.0", accept: "text/markdown", [name]: value } });

/** name -> [what to run, a function that makes its input]. */
export const CASES = {
  "plain text, HTML": [html, () => fill("lorem ipsum ", TEXT)],
  "plain text, Markdown": [markdown, () => fill("lorem ipsum ", TEXT)],
  // Nesting and unclosed elements.
  "open <div>": [html, () => fill("<div>", TEXT)],
  "open <main>": [html, () => fill("<main>", TEXT)],
  "open <p hidden>": [html, () => fill("<p hidden>", TEXT)],
  "open <template>": [html, () => fill("<template>", TEXT)],
  "open <noscript>": [html, () => fill("<noscript>", TEXT)],
  "many <noscript>": [html, () => fill("<noscript></noscript>", TEXT)],
  "deep <svg>": [html, () => fill("</x>", `${TEXT}<svg>${"<g>".repeat(250)}`)],
  "open comments": [html, () => fill("<!-- ", TEXT)],
  "stray <": [html, () => fill("<", TEXT, " ")],
  "stray &": [html, () => fill("&", TEXT)],
  "stray & before comments": [html, () => fill("&a<!---->", TEXT)],
  "script end tags": [html, () => fill("</scrip", `${TEXT}<script>`, "</script>")],
  // Inline styles.
  "one style attribute": [html, () => fill("color:red;", `${TEXT}<p style="`, '">x</p>')],
  "many style attributes": [html, () => fill('<b style="color:red">x</b>', TEXT)],
  "width @media hiding rules": [html, () => styled(fill("@media(min-width:1200px){.a1{display:none!important}}", "", "", 35_000), '<div class="a1"><p>Mobile duplicate copy.</p></div>')],
  // Style sheets, read to find hidden forms.
  "hiding rules": [actions, () => styled(fill(".a1{display:none}", "", "", 50_000))],
  "other rules": [actions, () => styled(fill(".btn .x{color:red}", "", "", 50_000))],
  "one long selector list": [actions, () => styled(fill("a,", "", "a{display:none}", 500_000))],
  "nested rules": [actions, () => styled(fill("a{", "", "", 500_000))],
  "attribute rules, unknown reference": [actions, () => styled("[data-x]{display:none}".repeat(19_000), button(`data-x='${"&amp;".repeat(100_000)}&foo;'`))],
  "id rules, long id": [actions, () => styled(":is(#a){display:none}".repeat(19_000), button(`id='${"Ab".repeat(250_000)}'`))],
  "word rules, long value": [actions, () => styled("[data-x~=zz]{display:none}".repeat(17_000), button(`data-x='${"b ".repeat(250_000)}'`))],
  // Forms.
  "many controls": [actions, () => `${TEXT}<form action=/s>${"<input name=a type=radio value=1>".repeat(4_900)}<button>Go</button></form>`],
  "controls past the limit": [actions, () => fill("<input name=a>", `${TEXT}<form action=/s>`, "<button>Go</button></form>")],
  "many forms": [actions, () => fill(FORM, TEXT)],
  "nested labels": [actions, () => `${TEXT}${FORM}${"<label>".repeat(120)}x${"<b></b>".repeat(60_000)}`],
  // Markdown.
  "gaps": [markdown, () => fill("<input>", `${TEXT}a`)],
  "rules (<hr>)": [markdown, () => fill("<hr>", "", TEXT, 190_000)],
  "nested <sup>": [markdown, () => fill("<b>1</b>", `${TEXT}${"<sup>".repeat(110)}`, "<a href=/x>1</a>", 60_000)],
  "nested <span>": [markdown, () => fill("<b>1</b>", `${TEXT}${"<span>".repeat(110)}`, "", 60_000)],
  "many <sup>": [markdown, () => fill("<sup>1'</sup>", TEXT, "", 60_000)],
  "nested footnote boxes": [markdown, () => `${TEXT}<p><a role=doc-noteref href=#n>1</a></p>${"<div class=footnotes>".repeat(120)}<p id=n role=doc-footnote>note</p>${"<p>word</p>".repeat(45_000)}`],
  "links": [markdown, () => fill("<a href=/x>y</a>", TEXT)],
  "table rows with spans": [markdown, () => fill("<tr><td>1", `${TEXT}<table><tr><th rowspan=0 colspan=32>a<th colspan=32 rowspan=0>b`, "", 95_000)],
  // Headers.
  "Accept, commas": [deliver, () => request("accept", "a/b,".repeat(HEADER_BYTES / 4))],
  "Accept, spaces": [deliver, () => request("accept", `text/markdown;${" ".repeat(HEADER_BYTES)}x`)],
  "Accept, quotes": [deliver, () => request("accept", `text/markdown;a="${'\\"'.repeat(HEADER_BYTES / 2)}`)],
  "User-Agent, spaces": [deliver, () => request("user-agent", `x${" ".repeat(HEADER_BYTES)}y`)],
  "User-Agent, names": [deliver, () => request("user-agent", "Claude-User ".repeat(HEADER_BYTES / 12))],
  "User-Agent, near names": [deliver, () => request("user-agent", "Claude-Use".repeat(HEADER_BYTES / 10))],
  "Cache-Control, quotes": [deliver, () => request("cache-control", `a="${'\\"'.repeat(HEADER_BYTES / 2)}`)],
  "Cache-Control, spaces": [deliver, () => request("cache-control", `a${" ".repeat(HEADER_BYTES)}=`)],
  "Signature-Agent": [deliver, () => request("signature-agent", `"${"https://".repeat(HEADER_BYTES / 8)}`)],
  "Link, open <": [hasCanonicalLinkHeader, () => "<".repeat(HEADER_BYTES)],
  "Link, open quotes": [hasCanonicalLinkHeader, () => `"${'\\"'.repeat(HEADER_BYTES / 2)}`],
};

/** The user CPU time of one case, in ms. */
export function measure(name) {
  const [run, make] = CASES[name];
  const input = make();
  if (input.length > DEFAULT_MAX_BYTES) throw new Error(`${name}: the input is over DEFAULT_MAX_BYTES`);
  const from = process.cpuUsage();
  run(input);
  return process.cpuUsage(from).user / 1000;
}

/** Slow machines get plenty of room: every quadratic case that this found took far longer than the limit. */
export function runPerf({ limitMs = 2_000, only = /(?:)/, log = () => {} } = {}) {
  const failures = [];
  const names = Object.keys(CASES).filter(name => only.test(name));
  for (const name of names) {
    const ms = measure(name);
    log(`${ms.toFixed(1).padStart(9)} ms  ${name}`);
    if (ms > limitMs) failures.push(`${name}: ${ms.toFixed(0)} ms of CPU, over ${limitMs}`);
  }
  return { checked: names.length, failures };
}
