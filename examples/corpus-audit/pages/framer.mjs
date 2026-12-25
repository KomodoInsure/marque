import { framerCss } from "./weight.mjs";

const TEXT = "--font-selector:SW50ZXI=;--framer-font-size:18px;--framer-letter-spacing:-0.02em;--framer-text-alignment:left;--framer-text-color:rgb(17, 17, 17)";
const rich = (tag, text, cls = "framer-text") =>
  `<div class="framer-1x2y3z" data-framer-component-type="RichTextContainer" style="outline:none;display:flex;flex-direction:column;justify-content:flex-start;flex-shrink:0;transform:none"><${tag} style="${TEXT}" class="${cls}">${text}</${tag}></div>`;
const variant = (hidden, body) => `<div class="ssr-variant ${hidden}">${body}</div>`;
const BREAKPOINTS =
  "@media (min-width:1200px){.hidden-72rtr7{display:none!important}}@media (min-width:810px) and (max-width:1199px){.hidden-1kmq2y{display:none!important}}@media (max-width:809px){.hidden-uy4p1b{display:none!important}}";
const head = (title, url) =>
  `<head><meta charset="utf-8"><meta name="generator" content="Framer 6f1e2d"><title>${title}</title><link rel="canonical" href="${url}"><style data-framer-font-css>@font-face{font-family:Inter;src:url(https://fonts.example/i.woff2)}</style><style data-framer-breakpoint-css>${BREAKPOINTS}</style><style data-framer-css-ssr-minified data-framer-components="framer-lib-cursors-host framer-1x2y3z">${framerCss()}</style><script type="module" async src="https://framerusercontent.example/sites/a/script_main.mjs"></script><link rel="modulepreload" href="https://framerusercontent.example/sites/a/chunk-1.mjs"></head>`;
const icon = '<div data-framer-component-type="SVG" style="image-rendering:pixelated;flex-shrink:0" aria-hidden="true"><div style="width:100%;height:100%;aspect-ratio:inherit"><svg viewBox="0 0 16 16"><use href="#svg-check"></use></svg></div></div>';

const counter = (zero, label) =>
  `<div class="framer-stat" style="opacity:0.001;transform:translateY(24px);will-change:transform"><div style="display:flex"><span style="font-variant-numeric:tabular-nums">${zero}</span></div>${rich("p", label)}</div>`;

const home = {
  id: "framer-home",
  stack: "Framer",
  url: "https://pellworth.example/",
  html: `<!doctype html><html lang="en-US">${head("Pellworth", "https://pellworth.example/")}<body><div id="main" data-framer-hydrate-v2="{}" data-framer-ssr-released-at="2026-01-05"><div class="framer-Abc12" style="min-height:100vh;width:auto"><div class="framer-nav" data-framer-name="Nav"><a class="framer-logo" href="./" aria-label="Pellworth"><svg viewBox="0 0 80 20" aria-hidden="true"><path d="M0 0h80v20H0z"/></svg></a>${rich("p", '<a class="framer-text framer-styles-preset-9k" href="./pricing">Pricing</a>')}</div>${rich("h1", "Payroll for distributed teams", "framer-text framer-styles-preset-1a")}${rich("p", "Pay contractors in 94 countries from one account.<br class=\"framer-text\">No setup fee.")}<section data-framer-name="Stats">${counter("0K", "companies paid every month and counting")}${counter("0", "countries active")}</section><section data-framer-name="Quote">${rich("p", "“We closed payroll in <strong class=\"framer-text\">two hours</strong> instead of two days.”")}${rich("p", "Ines Marlow, Finance lead")}</section></div></div><div id="svg-templates" style="position:absolute;overflow:hidden;bottom:0;left:0;width:0;height:0;z-index:0;contain:strict" aria-hidden="true"><div id="svg-check"><svg viewBox="0 0 16 16"><path d="M2 8l4 4 8-8"/></svg></div></div><script type="framer/appear" id="__framer__appearAnimationsContent">{"a1":{"default":{"initial":{"opacity":0.001}}}}</script><script data-framer-appear-animation="no-preference">(()=>{function animate(){}})()</script><script type="module" src="https://framerusercontent.example/sites/a/react.mjs"></script></body></html>`,
  facts: ["Payroll for distributed teams", "Pay contractors in 94 countries from one account.", "No setup fee.", "companies paid every month and counting", "two hours"],
  links: ["/pricing"],
  findings: ["possible_counter_placeholder"],
  gaps: [{ text: "12K companies paid", why: "The real count exists only in script. The check reports possible_counter_placeholder." }],
};

const tier = (name, price, was, items) =>
  `<div class="framer-tier" data-border="true" style="--border-bottom-width:1px;--border-color:rgb(230, 230, 230);background-color:rgb(255, 255, 255);border-radius:16px">${rich("h3", name)}<div style="display:flex;gap:8px">${rich("p", `${price}<sup class="framer-text">1</sup>`)}${rich("p", `<s class="framer-text">${was}</s>`)}</div>${items.map(x => `<div class="framer-row" style="display:flex;gap:8px">${icon}${rich("p", x)}</div>`).join("")}<a class="framer-btn" href="./signup" data-highlight="true" style="--shadow:0px 1px 2px 0px rgba(0, 0, 0, 0.1);opacity:1">${rich("p", `Start with ${name}`)}</a></div>`;
const tiers = tier("Solo", "$29", "$39", ["1 entity", "10 contractors"]) + tier("Studio", "$79", "$99", ["3 entities", "Unlimited contractors"]);
const pricing = {
  id: "framer-pricing",
  stack: "Framer",
  url: "https://pellworth.example/pricing",
  html: `<!doctype html><html lang="en-US">${head("Pellworth pricing", "https://pellworth.example/pricing")}<body><div id="main" data-framer-hydrate-v2="{}"><div class="framer-Abc12" style="min-height:100vh;width:auto">${rich("h1", "Simple monthly pricing")}${variant("hidden-72rtr7 hidden-1kmq2y", `<section>${rich("h2", "Plans for every studio")}${tiers}</section>`)}${variant("hidden-uy4p1b", `<section>${rich("h2", "Plans for every studio")}${tiers}</section>`)}${rich("p", '<sup class="framer-text">1</sup> Per month, billed annually. Local taxes may apply.')}</div></div><script type="module" src="https://framerusercontent.example/sites/a/react.mjs"></script></body></html>`,
  facts: ["Simple monthly pricing", "10 contractors", "Unlimited contractors", "Per month, billed annually. Local taxes may apply."],
  lines: ["$29[1]", "~~$39~~", "$79[1]", "~~$99~~"],
  links: ["/signup"],
  findings: ["responsive_duplicate_content", "unparsed_inline_hiding_css"],
};

export default [home, pricing];
