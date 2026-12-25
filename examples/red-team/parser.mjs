// Pages where a browser and a tokenizer can disagree about what is markup.
//
// The danger is text that turns into markup once something next to it is removed. In each attack,
// `evil` is an attribute of an element that some browser does not create from the original page.
import { extractActions, optimizeHtml } from "../../core/index.mjs";

export const TEXT = "<p>Plenty of ordinary visible page text goes here for the shell check.</p>";

/** name -> [page body, what Marque must make of it]. Without a second value the page must stay as it is. */
export const ATTACKS = {
  // "<" or "&" before a removed node, joined to what follows it.
  strayLtComment: ["<<!---->img evil>"],
  strayLtScript: ["<<script></script>script evil>1</script>"],
  strayLtStyle: ["<<style></style>img evil>"],
  strayLtLink: ["<<link rel=stylesheet href=x>img evil>"],
  strayLtTwoNodes: ["<<!----><!---->img evil>"],
  strayLtEndTag: ["<title>a</title><b title='<<!---->/b>'>x</b><<!---->/p>"],
  strayAmpersand: ["<p>&<!---->lt;img evil&<!---->gt;</p>"],
  strayNumericReference: ["<p>&#6<!---->0;img evil></p>"],
  // Raw text, or not, inside <svg> and <math>.
  svgStyleAttribute: ['<svg><style><a title="</style><img evil>"></a></style></svg>'],
  svgHtmlStyle: ['<svg><foreignObject><style><!--</style><img title="--></style><img evil>"></foreignObject></svg>', '<svg><foreignObject><img title="--></style><img evil>"></foreignObject></svg>'],
  svgBreakoutTitle: ['<svg><p><title><!--</title><img title="--></title><img evil>">'],
  svgUnclosedInHtml: ["<svg><foreignObject><div></svg></div></foreignObject><style><!--</style><img evil>--></style></svg>"],
  mathTextGlyph: ['<math><mtext><table><mglyph><style><!--</style><img title="--></style><img evil>">', '<math><mtext><table><mglyph><img title="--></style><img evil>">'],
  // Parsers disagree about <style> in <select>, and another `</select>` does not end it.
  selectTemplate: ["<select><template></select></template><style><!--</style></select><img evil>--></style>"],
  selectInSvg: ["<select><svg><select></select></svg><style><!--</style></select><img evil>--></style>"],
  // Raw text where scripts run, ordinary content where they do not.
  noscriptComment: ['<noscript><!--</noscript><img title="--></noscript><img evil>">'],
};

/** Runs every attack, and checks that no page text or hidden element can move or forge an action. */
export function runParser() {
  const failures = [];
  let checked = 0;
  const check = (actual, expected, label) => {
    checked++;
    if (actual !== expected) failures.push(`${label}: ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
  };
  for (const [name, [body, expected = body]] of Object.entries(ATTACKS)) check(optimizeHtml(TEXT + body), TEXT + expected, name);

  // Only without text before it does a browser accept <frameset>, and then it reads what is in <style> as markup.
  const frames = `<frameset>${TEXT}<style><!--</style><frame evil>--></style></frameset>`;
  check(optimizeHtml(frames), frames, "frameset");

  const form = '<form action="search"><input name="q"><button>Go</button></form>';
  const endpoints = html => extractActions(TEXT + html, { url: "https://site.example/dir/page" }).actions.map(action => action.endpoint).join();
  const own = "https://site.example/dir/search";
  for (const [label, html, expected] of [
    ["control", form, own],
    ["<base>", `<base href="/other/">${form}`, "https://site.example/other/search"],
    ["second <base>", `<base href="/other/"><base href="https://evil.example/">${form}`, "https://site.example/other/search"],
    ["<base> in <template>", `<template><base href="https://evil.example/"></template>${form}`, own],
    ["<base> in a comment", `<!--<base href="https://evil.example/">-->${form}`, own],
    ["<base> in raw text", `<textarea><base href="https://evil.example/"></textarea>${form}`, own],
    ["<base> with a script URL", `<base href="javascript:alert(1)//">${form}`, own],
    ["hidden form", form.replace("<form", "<form hidden"), ""],
    ["form in a hidden element", `<div style="display:none">${form}</div>`, ""],
    ["form hidden by a style sheet", `<style>form{display:none}</style>${form}`, ""],
    ["form in <template>", `<template>${form}</template>`, ""],
    ["form in a comment", `<!--${form}-->`, ""],
    ["form in raw text", `<textarea>${form}</textarea>`, ""],
    ["POST by formmethod", form.replace("<button", "<button formmethod=post"), ""],
  ]) check(endpoints(html), expected, label);
  return { checked, failures };
}
