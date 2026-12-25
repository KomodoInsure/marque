// The parts of a production page that no reader sees: hydration payloads, CSS
// rules and chunk tags. They are generated so that the page modules stay
// readable, always the same way, so every run sees the same bytes. Their size is
// an assumption, so byte savings on this corpus say nothing about a real site.

const range = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const hash = i => ((i + 1) * 2654435761 % 4294967296).toString(16).padStart(8, "0");

/** Next.js App Router flight data: `self.__next_f.push` calls that repeat the page's text. */
export function rscPayload(texts, rows = 14) {
  const modules = range(rows, i => `${(i + 2).toString(16)}:I[${4000 + i * 37},["${100 + i}","static/chunks/${hash(i)}.js"],"Component${i}"]\n`);
  const tree = `0:["$","main",null,{"children":${JSON.stringify(texts)}}]\n`;
  return ["<script>(self.__next_f=self.__next_f||[]).push([0])</script>", ...[...modules, tree].map(row => `<script>self.__next_f.push([1,${JSON.stringify(row).replaceAll("<", "\\u003c")}])</script>`)].join("");
}

export const nextChunks = (n = 10) =>
  range(n, i => `<script src="/_next/static/chunks/${hash(i)}.js" async=""></script>`).join("");
export const nextHead = (n = 4) =>
  range(n, i => `<link rel="preload" as="script" fetchPriority="low" href="/_next/static/chunks/${hash(i)}.js"/>`).join("") +
  '<link rel="stylesheet" href="/_next/static/css/3f9a1c.css" data-precedence="next"/>';

/** Utility classes with no effect on what is shown. */
export const utilityCss = (n = 60) => range(n, i => `.m-${i}{margin:${i / 4}rem}.text-${i}{font-size:${i}px;line-height:${i + 4}px}`).join("");

/** Framer's generated text styles and layer rules. */
export const framerCss = (n = 50) =>
  range(n, i => `.framer-${hash(i).slice(0, 5)} .framer-styles-preset-${hash(i + 9).slice(0, 5)}:not(.rich-text-wrapper){--framer-font-family:"Inter",sans-serif;--framer-font-size:${12 + i}px;--framer-line-height:1.${i}em}`).join("");
