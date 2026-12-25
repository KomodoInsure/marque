// Actions a site's operator declares: prepareActions(), previewActions(), and the `actions` option.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  admitDeclaredActions, compareActionContracts, isPreparedActions, parseMarkdownActions, projectHtmlActions, renderActions,
  renderDeclaredActionsHtml, toDeclaredActionContracts,
} from "./actions.mjs";
import { inspectHtml, optimizeHtml as compact } from "./html.mjs";
import { extractActions, htmlToMarkdown, optimize, optimizeHtml, prepareActions, previewActions } from "./index.mjs";
import { inspectMarkdown } from "./markdown.mjs";
import { renderPlanFitForm } from "../examples/agent-discovery/pages.mjs";

const option = (value, label = value) => ({ value, label });
const select = (name, values, rest = {}) => ({ name, label: name, type: "select", options: values.map(v => option(v)), ...rest });

const AVAILABILITY = {
  path: "/products",
  title: "Check availability",
  endpoint: "/api/availability",
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [option("desk", "Desk"), option("chair", "Chair")] },
    { name: "store", label: "Store", type: "select", required: true, options: [option("north", "North"), option("south", "South")] },
  ],
};
const LINDEN = {
  path: "/plan-fit",
  title: "Check plan fit",
  description: "Find the lowest plan that fits.",
  endpoint: "/plan-fit/result",
  submit: "Check plan fit",
  fields: [
    { name: "employees", label: "Employees", type: "number", required: true, min: 1, max: 100000, step: 1 },
    { name: "guests", label: "Guests", type: "number", required: true, min: 0, max: 100000, step: 1, default: 0 },
    { name: "identity", label: "Sign-in", type: "select", options: [option("email", "Email"), option("google", "Google"), option("okta_saml", "Okta")], default: "email" },
    { name: "require_guest_idp", label: "Guests use the identity provider", type: "checkbox" },
    { name: "scim", label: "SCIM", type: "checkbox" },
    { name: "guest_provisioning", label: "Guest provisioning", type: "select", options: [option("any", "Any"), option("scim", "SCIM"), option("direct_invite", "Direct invite")], default: "any" },
  ],
};
const URL_ = "https://site.example/products";
const PATH = "/products";
const ENDPOINT = "https://site.example/api/availability";
const MARK = "<section data-marque-actions>";

const bytes = s => new TextEncoder().encode(s).byteLength;
const PROSE = "<h1>Products</h1><p>Every desk and chair is on show at the north and south stores today.</p>";
const page = (body, head = "") => `<!doctype html><html lang="en"><head><title>Products</title>${head}</head>${body}</html>`;
const BLOAT = `<style>${".card{margin:0;padding:24px}".repeat(100)}</style><script src="/app.js"></script>`;
const MAIN = `<body><main>${PROSE}</main><footer>Terms</footer></body>`;
const CLEAN = page(MAIN);
const ORIGINAL = page(MAIN, BLOAT);

const project = (html, options = {}) => projectHtmlActions(html, { actions: [AVAILABILITY], url: URL_, ...options });
const contracts = (actions, url = URL_) => toDeclaredActionContracts(prepareActions(actions), new URL(url).pathname, url);
const SECTION = renderDeclaredActionsHtml(prepareActions([AVAILABILITY]).actions);

/** Projected once, right before `before`, with nothing else changed. */
function assertProjected(html, before, options) {
  const { html: out, changed, diagnostic } = project(html, options);
  assert.equal(changed, true, `${diagnostic.reason}: ${html}`);
  const at = out.indexOf(MARK);
  const end = out.indexOf("</section>", at) + "</section>".length;
  assert.equal(out.slice(0, at) + out.slice(end), html);
  assert.ok(out.slice(end).startsWith(before), out.slice(end, end + 40));
  assert.equal(diagnostic.bytesAdded, bytes(out) - bytes(html));
  return out;
}
function assertRefused(html, reason, options) {
  const result = project(html, options);
  assert.equal(result.html, html);
  assert.deepEqual([result.changed, result.appliedActions, result.diagnostic.reason, result.diagnostic.applied, result.diagnostic.format], [false, [], reason, 0, null], html);
  return result;
}

// ---------------------------------------------------------------------------
// Configuration

test("prepareActions normalizes, freezes and is idempotent", () => {
  const prepared = prepareActions([{ ...AVAILABILITY, title: "  Check \u00a0 product  availability " }, LINDEN]);
  assert.deepEqual(Object.keys(prepared), ["version", "actions", "paths"]);
  assert.equal(prepared.version, 1);
  assert.deepEqual(prepared.paths, ["/plan-fit", "/products"], "sorted");
  assert.equal(prepared.actions[0].title, "Check product availability");
  assert.equal(prepared.actions[0].submit, "Submit");
  for (const value of [prepared, prepared.actions, prepared.paths, prepared.actions[0], prepared.actions[0].fields, prepared.actions[0].fields[0].options[0]]) {
    assert.ok(Object.isFrozen(value));
  }
  assert.equal(prepareActions(prepared), prepared);

  const reversed = Object.fromEntries(Object.entries(AVAILABILITY).reverse());
  assert.equal(JSON.stringify(prepareActions([reversed]).actions), JSON.stringify(prepareActions([AVAILABILITY]).actions), "key order does not matter");
  const json = JSON.stringify(prepared.actions);
  assert.equal(JSON.stringify(prepareActions(JSON.parse(json)).actions), json, "an embedded configuration is accepted again");
});

test("undefined and [] are an empty configuration; null is an error", () => {
  for (const config of [undefined, []]) assert.deepEqual(prepareActions(config), { version: 1, actions: [], paths: [] });
  assert.throws(() => prepareActions(null), TypeError);
});

test("only prepareActions() makes a prepared configuration", () => {
  const prepared = prepareActions([AVAILABILITY]);
  assert.equal(isPreparedActions(prepared), true);
  const forged = { ...prepared, [Symbol.for("marque.declaredActions.v1")]: true };
  for (const value of [forged, structuredClone(prepared), Object.create(prepared), [AVAILABILITY], null, undefined, "x"]) {
    assert.equal(isPreparedActions(value), false);
  }
  for (const value of [forged, Object.create(prepared)]) assert.throws(() => prepareActions(value), TypeError);
});

test("enrolled paths are checked for lists and for prepared configurations", () => {
  const prepared = prepareActions([AVAILABILITY]);
  for (const config of [[AVAILABILITY], prepared]) {
    assert.deepEqual(prepareActions(config, { paths: [PATH, "/pricing"] }).paths, [PATH]);
    assert.throws(() => prepareActions(config, { paths: ["/pricing"] }), /^TypeError: Invalid actions: actions\[0\]\.path is not an enrolled path$/);
    assert.throws(() => prepareActions(config, { paths: [PATH, AVAILABILITY.endpoint] }), /actions\[0\]\.endpoint must not be an enrolled page/);
    for (const paths of [null, PATH, [1], ["pricing"], {}]) assert.throws(() => prepareActions(config, { paths }), /options\.paths/);
  }
});

test("an action never leads to a page that has actions", () => {
  assert.throws(() => prepareActions([{ ...AVAILABILITY, endpoint: PATH }]), /endpoint/);
  assert.throws(() => prepareActions([AVAILABILITY, { ...LINDEN, endpoint: PATH }]), /actions\[1\]\.endpoint/);
  assert.throws(() => prepareActions([{ ...AVAILABILITY, endpoint: LINDEN.path }, LINDEN]), /actions\[0\]\.endpoint/);
});

const withField = field => [{ ...AVAILABILITY, fields: [{ ...select("sku", ["desk"]), ...field }] }];
const numeric = rest => [{ ...AVAILABILITY, fields: [{ name: "n", label: "N", type: "number", ...rest }] }];
const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const values = (n, prefix = "v") => many(n, i => prefix + i);

test("invalid configurations are refused", () => {
  const getter = { ...AVAILABILITY };
  Object.defineProperty(getter, "title", { enumerable: true, get: () => assert.fail("a getter ran") });
  const hidden = { ...AVAILABILITY };
  Object.defineProperty(hidden, "title", { enumerable: false, value: "x" });
  const listGetter = [AVAILABILITY];
  Object.defineProperty(listGetter, "0", { enumerable: true, get: () => assert.fail("a getter ran") });
  class Action { constructor() { Object.assign(this, AVAILABILITY); } }
  const trap = new Proxy({}, { getPrototypeOf() { throw new Error("SECRET-VALUE"); } });
  const action = rest => [{ ...AVAILABILITY, ...rest }];
  const cases = {
    "not a list": [{ actions: [AVAILABILITY] }, "x", 1, true, () => {}, new Map(), JSON.stringify([AVAILABILITY])],
    entries: [[null], [1], [[]], ["x"], [undefined], new Array(1), Object.assign([AVAILABILITY], { extra: 1 })],
    "not plain data": [[getter], [hidden], listGetter, [new Action()], [Object.create(AVAILABILITY)], [{ ...AVAILABILITY, [Symbol("x")]: 1 }], [trap], [new Date()]],
    "unknown keys": [
      action({ method: "POST" }), [JSON.parse(`{"__proto__":{"path":"/x"},${JSON.stringify(AVAILABILITY).slice(1)}`)], action({ constructor: 1 }),
      withField({ placeholder: "x" }), withField({ min: 1 }), numeric({ options: [option("a")] }), numeric({ checked: true }),
      withField({ options: [{ ...option("a"), selected: true }] }),
    ],
    path: [undefined, null, 1, "", "find", "//x", "/a//b", "/a?b", "/a#b", "/a\\b", "/a%20b", "/a b", "/a\nb", "/a\u202eb", "/a/../b", "/a/.", "/..", "/é", "/a\"b", `/${"a".repeat(255)}`].map(path => action({ path })),
    endpoint: [
      undefined, null, 1, "", "find", "//evil.example/x", "/\\evil.example", "https://evil.example/x", "https://site.example/x", "javascript:alert(1)", "/x?a=1", "/x#a",
      "/a/../b", "/./b", "/a/..", "/a%2fb", "/a b", "/a//b", "/a\n", "/é", "/{x}", `/${"a".repeat(255)}`,
    ].map(endpoint => action({ endpoint })),
    text: [
      ...[undefined, null, 1, "", " \u00a0 ", "a\u0000b", "a\nb", "a\u0085b", "a\u202eb", "a\u2066b", "a\ud800b", "a".repeat(121)].flatMap(text => [action({ title: text }), withField({ label: text })]),
      ...[null, 1, "", " ", "a\tb", "a".repeat(301)].map(description => action({ description })),
      ...[null, 1, "", " ", "a\tb", "a".repeat(81)].map(submit => action({ submit })),
    ],
    fields: [
      ...[undefined, null, {}, [], [null]].map(fields => action({ fields })), action({ fields: many(21, i => select(`f${i}`, ["a"])) }),
      action({ fields: [select("a", ["x"]), select("a", ["y"])] }),
    ],
    name: [undefined, null, 1, "", "1a", "_a", "a b", "a[]", "a.b", "é", "a".repeat(65), "__proto__"].map(name => withField({ name })),
    sensitive: ["password", "csrf_token", "sessionId", "apiKey", "otp", "auth", "cardNumber".replace("card", "creditCard"), "ssn"].map(name => withField({ name })),
    type: [undefined, null, 1, "", "Select", "hidden", "password", "file", "text", "email", "tel", "url", "search", "textarea", "radio", "date", "submit", "constructor", "__proto__", ["select"]].map(type => withField({ type })),
    required: [null, 1, "true"].map(required => withField({ required })),
    options: [
      ...[undefined, null, [], {}, [null], ["a"], [{ value: "a" }], [{ label: "a" }], [option("a"), option("a", "b")], [option(1, "a")], [option("", "a")], [option("a\nb", "a")], [option("a", " ")], [option("a".repeat(121), "a")]]
        .map(options => withField({ options })),
      withField({ options: values(51).map(v => option(v)) }),
      action({ fields: [select("a", values(50)), select("b", values(50)), select("c", ["x"])] }),
      withField({ default: "nope" }), withField({ default: null }), withField({ default: 1 }),
    ],
    number: [
      ...["min", "max", "step", "default"].flatMap(key => [null, "1", NaN, Infinity, -Infinity, 1n].map(value => numeric({ [key]: value }))),
      numeric({ min: 2, max: 1 }), numeric({ step: 0 }), numeric({ step: -1 }), numeric({ min: 1, default: 0 }), numeric({ max: 1, default: 2 }),
    ],
    checkbox: [{ value: "" }, { value: 1 }, { value: null }, { value: "a\nb" }, { value: "a".repeat(65) }, { checked: 1 }, { checked: null }, { options: [] }].map(rest => [{ ...AVAILABILITY, fields: [{ name: "c", label: "C", type: "checkbox", ...rest }] }]),
    duplicates: [[AVAILABILITY, { ...AVAILABILITY, title: "Another" }]],
    caps: [
      many(65, i => ({ ...AVAILABILITY, path: `/p${i}` })), many(9, i => ({ ...AVAILABILITY, endpoint: `/e${i}` })),
      many(40, i => ({ ...AVAILABILITY, path: `/p${i}`, fields: [select("a", values(20, "v".repeat(100)))] })), // over 64 KiB
    ],
  };
  for (const [what, configs] of Object.entries(cases)) {
    configs.forEach((config, i) => {
      assert.throws(() => prepareActions(config), error => {
        assert.equal(Object.getPrototypeOf(error), TypeError.prototype, `${what} ${i}`);
        assert.match(error.message, /^Invalid actions: /);
        assert.ok(error.message.length < 160);
        return true;
      }, `${what} ${i}`);
    });
  }
});

test("no declared text may have a bidirectional control", () => {
  const codes = [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];
  const MESSAGE = "must not have control, bidirectional or malformed characters";
  const spots = {
    "title": text => [{ ...AVAILABILITY, title: text }],
    "description": text => [{ ...AVAILABILITY, description: text }],
    "submit": text => [{ ...AVAILABILITY, submit: text }],
    "path": text => [{ ...AVAILABILITY, path: `/${text}` }],
    "fields[0].label": text => withField({ label: text }),
    "fields[0].options[0].value": text => withField({ options: [option(text, "A")] }),
    "fields[0].options[0].label": text => withField({ options: [option("a", text)] }),
    "fields[0].value": text => [{ ...AVAILABILITY, fields: [{ name: "c", label: "C", type: "checkbox", value: text }] }],
  };
  for (const [where, configure] of Object.entries(spots)) {
    assert.doesNotThrow(() => prepareActions(configure("ab")), where);
    for (const code of codes) {
      const c = String.fromCodePoint(code);
      // Also at either end, where normalization must not hide it.
      for (const text of [`a${c}b`, `${c}ab`, `ab${c}`]) {
        assert.throws(() => prepareActions(configure(text)), { name: "TypeError", message: `Invalid actions: actions[0].${where} ${MESSAGE}` }, `${where} U+${code.toString(16)}`);
      }
    }
  }
  for (const code of codes) {
    const { reason, path } = previewActions([AVAILABILITY], `${PATH}${String.fromCodePoint(code)}`, { url: URL_ });
    assert.deepEqual([reason, path], ["invalid_path", null], `U+${code.toString(16)}`);
  }
});

test("a declared field may not ask for contact details by name", () => {
  const refused = [
    "email", "e_mail", "e-mail", "eMail", "EMAIL", "ownerEmail", "owner-email", "work_email", "contactEmailAddress", "phone", "workPhone", "phoneNumber", "phone_num",
    "telephone", "cellPhone", "mobile", "mobileNumber", "mobile_phone", "tel", "contactTel",
  ];
  const fieldsOf = name => [
    { ...select(name, ["private-value"]), label: "private-label" },
    { name, label: "private-label", type: "number", default: 5550100 },
    { name, label: "private-label", type: "checkbox", value: "private-value" },
  ];
  for (const name of refused) {
    for (const field of fieldsOf(name)) {
      // The exact message: neither the name nor anything else that was configured.
      assert.throws(() => prepareActions([{ ...AVAILABILITY, fields: [field] }]), { name: "TypeError", message: "Invalid actions: actions[0].fields[0].name suggests personal contact details" }, `${name} ${field.type}`);
    }
  }
  for (const name of ["emailSeats", "phoneLines", "mobileUsers", "hotel", "total", "employees", "guests", "identity", "scim"]) {
    for (const field of fieldsOf(name)) assert.equal(prepareActions([{ ...AVAILABILITY, fields: [field] }]).actions[0].fields[0].name, name);
  }
  const identity = prepareActions([LINDEN]).actions[0].fields.find(field => field.name === "identity");
  assert.deepEqual([identity.options[0], identity.default], [{ value: "email", label: "Email" }, "email"], "an option's value is not a name");
});

test("the page's own forms may still ask for contact details", () => {
  const page = extractActions('<form action="/x"><input name="phone"><button>Go</button></form>', { url: "https://site.example/" });
  const field = { name: "phone", label: null, type: "text", required: false, multiple: false, defaultValue: null };
  assert.deepEqual(page, {
    actions: [{
      title: "Go", toolname: null, description: null, method: "GET",
      endpoint: "https://site.example/x", uriTemplate: "https://site.example/x?phone={phone}", fields: [field],
    }],
    rejected: [],
    reason: "ok",
  });
});

test("a number's default is a value the form would accept", () => {
  const aligned = [
    { min: 0, step: 2, default: 4 }, { min: 0.5, default: 1.5 }, { min: 0.1, step: 0.2, default: 0.3 }, { min: -1.5, step: 0.5, default: -0.5 },
    { min: 0, step: 1e-7, default: 3e-7 }, { min: 1e20, step: 1e19, default: 1.5e20 }, { min: 0, step: 5e-324, default: Number.MAX_VALUE }, { min: 3, step: 2, default: 3 },
    { step: 2, default: 1 }, { default: 1.5 }, { max: 3, step: 2, default: 1 }, { min: 1, step: 2 }, // without min or default there is nothing to align
  ];
  for (const rest of aligned) assert.doesNotThrow(() => prepareActions(numeric(rest)), JSON.stringify(rest));
  const misaligned = [
    { min: 0, step: 2, default: 1 }, { min: 0, default: 1.5 }, { min: 0.5, default: 1 }, { min: 0.1, step: 0.2, default: 0.4 }, { min: -1.5, step: 0.5, default: -0.25 },
    { min: 0, step: 1e-7, default: 1.5e-7 }, { min: 1e20, step: 2e19, default: 1.5e20 },
  ];
  for (const rest of misaligned) {
    assert.throws(() => prepareActions(numeric(rest)), { name: "TypeError", message: "Invalid actions: actions[0].fields[0].default must align with min and step" }, JSON.stringify(rest));
  }
});

test("everything at its limit is accepted", () => {
  const text = "a".repeat(120);
  const full = {
    ...AVAILABILITY, title: text, description: "d".repeat(300), submit: "s".repeat(80), path: `/${"p".repeat(254)}`, endpoint: `/${"e".repeat(254)}`,
    fields: [select("a", values(50)), select("b", values(50)), ...many(18, i => ({ name: `n${i}`, label: text, type: "number" }))],
  };
  assert.equal(prepareActions([full]).actions[0].fields.length, 20);
  assert.equal(prepareActions(many(8, i => ({ ...AVAILABILITY, endpoint: `/e${i}` }))).actions.length, 8);
  assert.equal(prepareActions(many(64, i => ({ ...AVAILABILITY, path: `/p${i}` }))).paths.length, 64);
  for (const endpoint of ["/", "/a/", "/a.b/c_d~e-f"]) assert.equal(prepareActions([{ ...AVAILABILITY, endpoint }]).actions[0].endpoint, endpoint);
  assert.equal(Object.is(prepareActions(numeric({ min: -0 })).actions[0].fields[0].min, 0), true);
  assert.ok(prepareActions([Object.assign(Object.create(null), AVAILABILITY)]), "no prototype");
});

test("error messages never repeat what was configured", () => {
  const SECRET = "sk-SECRET<b>https://evil.example/";
  const spots = [
    [SECRET], [{ ...AVAILABILITY, [SECRET]: 1 }], [{ ...AVAILABILITY, path: SECRET }], [{ ...AVAILABILITY, endpoint: SECRET }], [{ ...AVAILABILITY, title: `${SECRET}\n` }],
    withField({ name: SECRET }), withField({ type: SECRET }), withField({ default: SECRET }), withField({ [SECRET]: 1 }), withField({ options: [option(SECRET), option(SECRET)] }),
    [new Proxy({}, { ownKeys() { throw new Error(SECRET); } })],
  ];
  for (const config of spots) assert.throws(() => prepareActions(config), error => !/SECRET|evil|<b>/.test(error.message + error.stack.split("\n")[0]) && error.cause === undefined);
  assert.throws(() => prepareActions([AVAILABILITY], { paths: [SECRET] }), error => !error.message.includes("SECRET"));
});

// ---------------------------------------------------------------------------
// The two formats

const NASTY = {
  path: PATH,
  title: "A & B < \"C\" 'D' | `e` [f](g) \u{1f600} *h* &amp; (`x`)",
  description: "# Prices | 5 < 6 & \\ é \u{1f600}",
  endpoint: "/api/x",
  submit: "Go \u2192 <now>",
  fields: [
    { name: "pick", label: "Pick | é", type: "select", required: true, options: [option(" a ", "A & <b>"), option("`|\\", "tick"), option('"q"', "&quot;"), option("&copy=1", "&copy"), option("\u{1f600}\u00a0", "\u{1f600}")] },
    { name: "Chosen", label: "Chosen", type: "select", options: [option("a", "b"), option("b", "a")], default: "b" },
    { name: "open", label: "Open", type: "select", required: false, options: [option("any", "Any"), option("one", "One")] }, // optional, without a default
    { name: "n", label: "N", type: "number", required: true, min: -1.5, max: 1e21, step: 1e-7, default: 0 },
    { name: "plain", label: "Plain", type: "number" },
    { name: "c", label: "C <é>", type: "checkbox", required: true, value: "é&\"'", checked: true },
    { name: "d", label: "D", type: "checkbox" },
  ],
};

test("both formats are read back as exactly the declared contract", () => {
  for (const action of [AVAILABILITY, LINDEN, NASTY]) {
    const url = `https://site.example${action.path}`;
    const { actions } = prepareActions([action]);
    const [expected] = contracts([action], url);
    for (const asciiOnly of [false, true]) {
      const html = renderDeclaredActionsHtml(actions, { asciiOnly });
      if (asciiOnly) assert.doesNotMatch(html, /[^\u0000-\u007f]/);
      assert.doesNotMatch(html, /\s(?:id|for|style|class)=/, "nothing that could clash with the page");
      const extracted = extractActions(html, { url });
      assert.deepEqual([extracted.reason, extracted.rejected], ["ok", []]);
      assert.deepEqual(extracted.actions, [{ ...expected, description: null }], "the same shape, value by value");
      assert.equal(compareActionContracts(expected, extracted.actions[0]), null);
    }
    const [fromMarkdown] = parseMarkdownActions(renderActions([expected]));
    assert.equal(compareActionContracts(expected, fromMarkdown), null);
    assert.deepEqual(fromMarkdown, JSON.parse(JSON.stringify(expected)));
    assert.equal(renderDeclaredActionsHtml([expected]), renderDeclaredActionsHtml(actions.map(({ submit, ...rest }) => rest)), "contracts render like their actions");
  }
  assert.equal(renderDeclaredActionsHtml([]), "");
});

test("a declared action has the contract of the form a site would write", () => {
  const url = "https://linden.example/plan-fit";
  const [native] = extractActions(renderPlanFitForm({ agentHead: true, origin: "https://linden.example" }), { url }).actions;
  const [declared] = contracts([LINDEN], url);
  assert.equal(compareActionContracts(native, declared), null);
  assert.deepEqual(declared.fields.map(f => [f.name, f.type, f.required, f.defaultValue]), native.fields.map(f => [f.name, f.type, f.required, f.defaultValue]));
  assert.equal(declared.uriTemplate, native.uriTemplate);
});

test("the HTML is small, relative and exact", () => {
  assert.equal(
    renderDeclaredActionsHtml(prepareActions([{ ...AVAILABILITY, description: "Compare", fields: [select("sku", ["desk"], { required: true }), select("by", ["a", "b"], { default: "b" }), numeric({ min: 0, default: 2 })[0].fields[0], { name: "c", label: "C", type: "checkbox", checked: true }] }]).actions),
    '<section data-marque-actions><h2>Actions</h2><form method="get" action="/api/availability"><h3>Check availability</h3><p>Compare</p>' +
      '<p><label>sku <select name="sku" required><option value="" disabled selected>Select</option><option value="desk">desk</option></select></label></p>' +
      '<p><label>by <select name="by"><option value="a">a</option><option value="b" selected>b</option></select></label></p>' +
      '<p><label>N <input type="number" name="n" min="0" value="2"></label></p>' +
      '<p><label><input type="checkbox" name="c" value="true" checked> C</label></p>' +
      '<p><button type="submit">Submit</button></p></form></section>',
  );
});

test("previewActions", () => {
  for (const config of [[AVAILABILITY, LINDEN], prepareActions([AVAILABILITY, LINDEN])]) {
    const preview = previewActions(config, PATH, { url: URL_ });
    assert.ok(Object.isFrozen(preview) && Object.isFrozen(preview.actions));
    assert.deepEqual([preview.ok, preview.reason, preview.path, preview.url], [true, "ok", PATH, URL_]);
    assert.deepEqual(preview.actions, contracts([AVAILABILITY]));
    assert.equal(preview.html, SECTION);
    assert.equal(preview.markdown, renderActions(preview.actions));
    assert.deepEqual([preview.htmlBytes, preview.markdownBytes], [bytes(preview.html), bytes(preview.markdown)]);
  }
  const reasonOf = (path, url, ...config) => {
    const { ok, reason, actions, html, markdown, htmlBytes, markdownBytes } = previewActions(config.length > 0 ? config[0] : [AVAILABILITY], path, url === undefined ? undefined : { url });
    if (reason !== "ok") assert.deepEqual([actions, html, markdown, htmlBytes, markdownBytes], [[], "", "", 0, 0]);
    assert.equal(ok, reason === "ok" || reason === "no_actions_for_path");
    return reason;
  };
  for (const url of ["http://localhost:3000/products", "http://127.0.0.1/products", "http://[::1]:8080/products", "http://app.localhost/products", new URL(URL_)]) {
    assert.equal(reasonOf(PATH, url), "ok", String(url));
  }
  assert.equal(reasonOf("/pricing", URL_), "no_actions_for_path");
  for (const config of [undefined, []]) assert.equal(reasonOf(PATH, undefined, config), "no_actions_for_path");
  for (const config of [null, "x", [null], { actions: [AVAILABILITY] }]) assert.equal(reasonOf(PATH, URL_, config), "invalid_actions");
  for (const path of [undefined, null, 1, "", "products", "/a?b", "/a#b", "/a\u001b[31mb", "/a\u202eb", "/a\\b", "/a%20b", "//a", "/a//b", "/a/../b", "/.", `/${"a".repeat(255)}`]) {
    assert.equal(reasonOf(path, URL_), "invalid_path");
    assert.equal(previewActions([AVAILABILITY], path, { url: URL_ }).path, null, "never repeated");
  }
  for (const url of [undefined, null]) assert.equal(reasonOf(PATH, url), "missing_public_url");
  for (const url of ["", "x", PATH, "http://site.example/products", "ftp://site.example/products", "https://u:p@site.example/products", "https://u@site.example/products",
    "https://origin.invalid/products", "https://INVALID./products", "javascript:1", {}, { toString() { throw new Error("x"); } }]) {
    assert.equal(reasonOf(PATH, url), "invalid_public_url");
  }
  for (const url of ["https://site.example/", "https://site.example/products/", "https://site.example/Products"]) assert.equal(reasonOf(PATH, url), "url_path_mismatch");
});

// ---------------------------------------------------------------------------
// onSpan

test("onSpan places every tag and leaves onToken as it was", () => {
  const html = `<!doctype html><!-- <main> --><title>a</b></title><main a=">"><svg/><script>"</main>"</script><style>x{}</style><link rel=icon><textarea></main></textarea>${PROSE}</main><plaintext>`;
  const spans = [];
  const tokens = [];
  const both = inspectHtml(html, { onSpan: s => spans.push(s), onToken: t => tokens.push(t) });
  const alone = [];
  assert.deepEqual(inspectHtml(html, { onToken: t => alone.push(t) }), both);
  assert.deepEqual(tokens, alone);
  assert.deepEqual(spans.filter(s => s.kind === "tag").map(({ start, next, ...tag }) => tag), tokens.filter(t => t.kind === "tag"));
  assert.deepEqual(Object.keys(spans[0]), ["kind", "name", "end", "selfClosing", "attrs", "inert", "hidden", "start", "next"]);
  assert.deepEqual(spans.slice(0, 9).map(s => html.slice(s.start, s.next)), [
    "<title>", "</title>", '<main a=">">', "<svg/>", '<script>"</main>"</script>', "<style>x{}</style>", "<link rel=icon>", "<textarea>", "</textarea>",
  ]);
  assert.doesNotThrow(() => inspectHtml(html, { onSpan() { throw new Error("x"); } }));
  assert.equal(optimizeHtml(ORIGINAL, { onSpan: () => assert.fail("forwarded") }), CLEAN);
});

// ---------------------------------------------------------------------------
// Where the section goes

test("the section goes at the end of the main content", () => {
  const cases = [
    [CLEAN, "</main><footer>"],
    [page(`<body>${PROSE}</body>`), "</body>"],
    [`<title>x</title>${PROSE}`, ""],
    [`${PROSE}1 <`, ""],
    [`<html><title>x</title>${PROSE}</html>`, "</html>"],
    [page(`<body><main hidden>${PROSE}</main>${PROSE}</body>`), "</body>"],
    [page(`<body><main>${PROSE}</main><main style="display:none">x</main></body>`), "</main><main "],
    [page(`<body><main>${PROSE}<div><p>open</main></body>`), "</main>"],
    [page(`<body><a href="/x"><main>${PROSE}</main></a></body>`), "</body>"],
    [page(`<body><table><tr><td><main>${PROSE}</main></table></body>`), "</body>"],
    [page(`<body><main>${PROSE}<form action="/x"><button>Go</button></main></form></body>`), "</body>"],
    [page(`<body>${PROSE}<main><div style="visibility:var(--v)">x</main></body>`), "</body>"],
    // "</body>" and "</main>" that are not tags
    [page(`<body>${PROSE}<script type="application/ld+json">{"a":"</body></main>"}</script></body>`), "</body>"],
    [page(`<body><main>${PROSE}<textarea></main></body></textarea></main></body>`), "</main></body>"],
    [page(`<body><main title="</main>">${PROSE}<template></main></body></template></main></body>`), "</main></body>"],
    [page(`<body><main>${PROSE}</main><plaintext></body>`).replace("</html>", ""), "</main>"],
    [page(`<body>${PROSE}<template shadowrootmode="open"><main>x</main></template></body>`), "</body>"],
    [page(`<body>${PROSE}<noscript><main>x</main></noscript><svg><main></main></svg></body>`), "</body>"],
  ];
  for (const [html, before] of cases) assertProjected(html, before);
});

test("without a safe place the page stays as it is", () => {
  const bodies = [
    `<body hidden>${PROSE}`, `<body inert>${PROSE}`, `<body aria-hidden="true">${PROSE}`, `<body style="display:none">${PROSE}`, `<body style="display:var(--x)">${PROSE}`,
    `<body>${PROSE}<div hidden>`, `<body>${PROSE}<div aria-hidden=true>`, `<body>${PROSE}<div style="display:none">`, `<body>${PROSE}<dialog>`, `<body>${PROSE}<fieldset disabled>`,
    `<body>${PROSE}<form action="/x">`, `<body>${PROSE}<div><form action="/x"></div>`, `<body>${PROSE}<noscript><form action="/x"></noscript>`, `<body>${PROSE}<details>`,
    `<body>${PROSE}<a href="/x">`, `<body>${PROSE}<ul><li>x`, `<body>${PROSE}<table><tr><td>x`, `<body>${PROSE}<select><option>x`, `<body>${PROSE}<button>`, `<body>${PROSE}<svg><g>`,
    `<body>${PROSE}<plaintext>`, `<body>${PROSE}<template shadowrootmode=open>`, `<body><main>${PROSE}</main>${"<div>".repeat(130)}`, `<body>${PROSE}${"<div>".repeat(130)}`,
    `<body><main>${PROSE}</main><body hidden>`,
  ];
  for (const body of bodies) for (const end of ["</body>", ""]) assertRefused(page(body + end), "unsafe_document_structure");
  for (const html of ["", "<p", `${PROSE}<!--`, `${PROSE}<template>`, `${PROSE}</`, "<title>x</title>"]) assertRefused(html, "unsafe_document_structure");
  for (const html of [undefined, null, 1]) assert.equal(project(html).html, html);
});

test("<base href> must keep every endpoint where it is", () => {
  const based = base => page(MAIN, base);
  for (const base of ['<base href="/docs/">', '<base href=" https://site.example/a/b ">', "<base target=_blank>", '<base href=""><base href="https://evil.example/">',
    '<template><base href="https://evil.example/"></template>', '<svg><base href="https://evil.example/"></base></svg>', '<base href="&#47;docs/">']) assertProjected(based(base), "</main>");
  for (const base of ["https://evil.example/", "//evil.example/", "http://site.example/", "https://site.example:444/", "data:text/html,x", "javascript:1", "https://[", "/x&unknownref;y", "h&#116;tps://evil.example/"]) {
    const html = based(`<base href="${base}">`);
    assertRefused(html, "unsafe_document_base");
    const md = inspectMarkdown(html, { url: URL_, actions: [AVAILABILITY] });
    assert.equal(md.declaredActions.reason, "unsafe_document_base");
    assert.equal(md.markdown, htmlToMarkdown(html, { url: URL_ }));
  }
});

/** Whether each way to add declared actions does so, and the reason it reports. */
async function outcomes(base) {
  const html = page(`<body>${base}<main>${PROSE}</main><footer>Terms</footer>${"<p>".repeat(400)}</body>`, BLOAT);
  const reports = [];
  const out = optimizeHtml(html, { actions: [AVAILABILITY], url: URL_, onActions: r => reports.push(r) });
  assert.equal(out.includes(MARK), reports[0].applied > 0);
  const md = inspectMarkdown(html, { url: URL_, actions: [AVAILABILITY] });
  assert.equal(md.markdown.includes(ENDPOINT), md.declaredActions.applied > 0);
  const served = [await serve(html), await serve(html, MD), await serve(html, OTHER)];
  assert.deepEqual(served.map(({ text }) => text.includes(AVAILABILITY.endpoint)), served.map(({ report }) => report.applied > 0));
  assert.deepEqual(served.map(({ decision }) => decision.format), [undefined, "markdown", "markdown"]);
  return [project(html).diagnostic, ...reports, md.declaredActions, ...served.map(({ report }) => report)].map(({ reason }) => reason);
}
const everywhere = reason => Array(6).fill(reason);

test("<base href> in fallback content counts in both formats", async () => {
  for (const wrap of ["canvas", "object", "audio", "video", "map"]) {
    const based = href => `<${wrap}><base href="${href}"></${wrap}>`;
    for (const href of ["https://evil.example/", "http://site.example/", "/&UnderBar;/"]) {
      assert.deepEqual(await outcomes(based(href)), everywhere("unsafe_document_base"), based(href));
    }
    assert.deepEqual(await outcomes(based("/sub/")), everywhere("applied"), wrap);
  }
  assert.deepEqual(await outcomes('<div hidden><canvas><base href="https://evil.example/"></canvas></div>'), everywhere("unsafe_document_base"));
});

test("<base href> in a template, <noscript>, <svg> or <math> is ignored in both formats", async () => {
  const evil = '<base href="https://evil.example/">';
  for (const ignored of [
    `<template>${evil}</template>`, `<template shadowrootmode="open">${evil}</template>`, `<noscript>${evil}</noscript>`,
    `<svg>${evil}</svg>`, `<math>${evil}</math>`, `<noscript><canvas>${evil}</canvas></noscript>`,
  ]) {
    assert.deepEqual(await outcomes(ignored), everywhere("applied"), ignored);
  }
});

test("a first <base href> that parsers disagree on refuses declared actions in both formats", async () => {
  const evil = '<base href="https://evil.example/">';
  const safe = '<base href="/safe/">';
  const foreign = content => `<svg><foreignObject>${content}</foreignObject></svg>`;
  for (const base of [
    `<select>${evil}</select>`, `<select>${safe}</select>`, `<select>${safe}</select>${evil}`,
    `<select><option>${evil}</option></select>`, `<base target="_blank"><select>${evil}</select>`,
    foreign(evil), foreign(safe), foreign(safe) + evil, foreign(`<div>${evil}</div>`), `<div hidden>${foreign(evil)}</div>`,
    `<svg><desc>${evil}</desc></svg>`, `<svg><title>${evil}</title></svg>`,
    `<svg><template><foreignObject>${evil}</foreignObject></template></svg>`, `<svg><noscript><foreignObject>${evil}</foreignObject></noscript></svg>`,
    `<math><annotation-xml encoding="text/html">${evil}</annotation-xml></math>`,
    ...["mi", "mo", "mn", "ms", "mtext"].map(name => `<math><${name}>${evil}</${name}></math>`),
  ]) {
    assert.deepEqual(await outcomes(base), everywhere("unsafe_document_base"), base);
  }
  for (const base of [
    `${safe}<select>${evil}</select>`, safe + foreign(evil), `<canvas>${safe}</canvas><select>${evil}</select>`,
    `<svg>${evil}</svg>`, `<svg><g>${evil}</g></svg>`, `<svg><foreignObject/>${evil}</svg>`, foreign(`<svg>${evil}</svg>`),
    `<math><mrow>${evil}</mrow></math>`,
    `<svg><template>${evil}</template></svg>`, `<svg><noscript>${evil}</noscript></svg>`,
    ...[`<select>${evil}</select>`, foreign(evil)].flatMap(content => [
      `<template>${content}</template>`, `<template shadowrootmode="open">${content}</template>`, `<noscript>${content}</noscript>`,
    ]),
  ]) {
    assert.deepEqual(await outcomes(base), everywhere("applied"), base);
  }
});

test("such a <base href> changes neither ordinary Markdown nor the page's own forms", () => {
  const body = '<p><a href="more">More</a></p><form action="search"><label>Query <input name="q"></label><button>Go</button></form>';
  const read = (base, rest = "") => {
    const html = page(`<body>${base}${rest}<main>${PROSE}${body}</main></body>`);
    return { markdown: htmlToMarkdown(html, { url: URL_ }), native: extractActions(html, { url: URL_ }) };
  };
  const ignored = read("<svg></svg>");
  assert.match(ignored.markdown, /\]\((?:https:\/\/site\.example)?\/more\)/);
  assert.equal(ignored.native.actions[0].endpoint, "https://site.example/search");
  assert.deepEqual(read('<svg><foreignObject><base href="https://evil.example/"></foreignObject></svg>'), ignored);
  // In <select> it has always counted.
  const counted = read('<select><base href="/safe/"></select>');
  assert.deepEqual(counted, read("<select></select>", '<base href="/safe/">'));
  assert.equal(counted.native.actions[0].endpoint, "https://site.example/safe/search");
});

test("the page's encoding is respected", () => {
  const action = { ...AVAILABILITY, title: "Prüfen \u{1f600}" };
  const utf8 = project(CLEAN, { actions: [action] }).html;
  assert.ok(utf8.includes("Prüfen \u{1f600}"));
  const ascii = page(MAIN, '<meta charset="us-ascii">');
  const results = [
    project(ascii, { actions: [action] }), project(CLEAN, { actions: [action], charset: "us-ascii" }),
    project(CLEAN, { actions: [action], originalHtml: ascii }),
  ];
  for (const { html, changed } of results) {
    assert.ok(changed && html.includes("Pr&#xfc;fen &#x1f600;"));
    assert.doesNotMatch(html, /[^\u0000-\u007f]/);
    assert.equal(extractActions(html, { url: URL_ }).actions[0].title, action.title);
  }
  assert.ok(project(ascii, { actions: [action], charset: "utf-8" }).html.includes("Prüfen"), "a header wins over <meta>");
  assert.ok(results[0].html.indexOf("<meta charset") < 1024);
});

test("projectHtmlActions reports configuration errors", () => {
  const cases = [
    [{ actions: null }, "invalid_actions"], [{ actions: [null] }, "invalid_actions"], [{ actions: undefined }, "no_actions_for_path"], [{ path: "/pricing" }, "no_actions_for_path"],
    [{ path: 1 }, "invalid_path"], [{ url: undefined }, "missing_public_url"], [{ url: undefined, path: PATH }, "missing_public_url"], [{ url: "http://site.example/products" }, "invalid_public_url"],
    [{ url: "https://site.example/x", path: PATH }, "url_path_mismatch"], [{ maxBytes: bytes(CLEAN) + 10 }, "over_budget"],
  ];
  for (const [options, reason] of cases) {
    assert.equal(assertRefused(CLEAN, reason, options).diagnostic.status, reason === "no_actions_for_path" ? "none" : "skipped");
  }
  assert.equal(projectHtmlActions(CLEAN).changed, false);
});

// ---------------------------------------------------------------------------
// The page's own forms

const FORM = (rest = "", attrs = 'action="/api/availability"') => `<form ${attrs}><input name="q">${rest}<button>Go</button></form>`;
const SECOND = { ...AVAILABILITY, title: "Second", endpoint: "/api/second" };

test("a form the page has already is left alone", () => {
  const taken = [
    FORM(), FORM("", 'action="/api/availability" method="post"'), FORM("", `action="${ENDPOINT}?x=1"`), FORM('<input type="password" name="p">'),
    FORM("", 'action="/api/availability" class="maybe"') + "<style>@media (max-width:1px){.maybe{display:none}}</style>",
  ];
  for (const form of taken) {
    const original = page(`<body><main>${PROSE}${form}</main></body>`);
    const html = compact(original);
    const { diagnostic } = assertRefused(html, "duplicate_native_action", { originalHtml: original });
    assert.deepEqual([diagnostic.configured, diagnostic.skippedDuplicate], [1, 1]);
    const md = inspectMarkdown(html, { url: URL_, originalHtml: original, actions: [AVAILABILITY] });
    assert.equal(md.declaredActions.reason, "duplicate_native_action");
    assert.equal(md.markdown, htmlToMarkdown(html, { url: URL_, originalHtml: original }));

    const both = project(html, { originalHtml: original, actions: [AVAILABILITY, SECOND] });
    assert.deepEqual([both.changed, both.skippedDuplicates, both.appliedActions.map(a => a.title)], [true, 1, ["Second"]]);
    assert.deepEqual(both.diagnostic, {
      status: "applied", reason: "applied_partial", format: "html", configured: 2, applied: 1, skippedDuplicate: 1, bytesAdded: bytes(both.html) - bytes(html),
    });
    const { bytesAdded, ...partial } = inspectMarkdown(html, { url: URL_, originalHtml: original, actions: [AVAILABILITY, SECOND] }).declaredActions;
    assert.deepEqual(partial, { status: "applied", reason: "applied_partial", configured: 2, applied: 1, skippedDuplicate: 1 });
  }
});

test("a form without its own address, or that nobody sees, is no obstacle", () => {
  for (const form of [FORM("", ""), FORM("", 'action=""'), FORM("", 'action="#"'), `<div hidden>${FORM()}</div>`, FORM("", 'action="/api/availability" class="gone"'), `<template>${FORM()}</template>`]) {
    const original = page(`<body><main>${PROSE}${form}</main></body>`, "<style>.gone{display:none}</style>");
    assertProjected(compact(original), "</main>", { originalHtml: original });
  }
});

test("CSS that compaction removes never blocks a declared action, and still decides about the page's forms", () => {
  const original = page(`<body><main>${PROSE}${FORM("", 'action="/trap"')}</main></body>`, "<style>form, section, main{display:none}</style>");
  assertProjected(compact(original), "</main>", { originalHtml: original });
  const md = inspectMarkdown(compact(original), { url: URL_, originalHtml: original, actions: [AVAILABILITY] });
  assert.deepEqual(md.actions.map(a => a.endpoint), [ENDPOINT], "the trap is still rejected");
  assert.deepEqual(md.rejectedActions.map(r => r.reason), ["form_hidden"]);
});

test("the page's actions and the declared ones share one limit", () => {
  const native = n => page(`<body><main>${PROSE}${many(n, i => FORM("", `action="/f${i}"`)).join("")}</main></body>`);
  assertProjected(native(31), "</main>");
  assertRefused(native(32), "action_limit_exceeded");
  assert.equal(inspectMarkdown(native(32), { url: URL_, actions: [AVAILABILITY] }).declaredActions.reason, "action_limit_exceeded");
  assertRefused(page(`<body><main>${PROSE}${"<form></form>".repeat(201)}</main></body>`), "unsafe_document_structure");
  assert.equal(admitDeclaredActions({ declared: [], url: new URL(URL_) }, { reason: "too_deep", actions: [], rejected: [] }).reason, "unsafe_document_structure");
});

// ---------------------------------------------------------------------------
// Markdown

test("without actions, Markdown and its report are what they were", () => {
  for (const actions of [undefined, null]) {
    const report = inspectMarkdown(CLEAN, { url: URL_, actions });
    assert.deepEqual(report, inspectMarkdown(CLEAN, { url: URL_ }));
    assert.ok(!("declaredActions" in report));
  }
});

test("Markdown is the same from the page before and after projection", () => {
  const native = page(`<body><main>${PROSE}${FORM()}<p>After the form</p></main></body>`, BLOAT);
  for (const [original, actions] of [[ORIGINAL, [AVAILABILITY]], [ORIGINAL, [NASTY]], [native, [AVAILABILITY, SECOND, { ...NASTY, endpoint: "/api/third" }]]]) {
    const before = compact(original);
    const options = { url: URL_, originalHtml: original, actions };
    const plain = inspectMarkdown(before, { url: URL_, originalHtml: original });
    const pre = inspectMarkdown(before, options);
    assert.ok(pre.markdown.startsWith(plain.markdown.split("\n## Actions")[0]));
    assert.deepEqual(pre.stats, plain.stats);
    assert.equal(pre.declaredActions.bytesAdded, bytes(pre.markdown) - bytes(plain.markdown));
    for (const charset of ["utf-8", "us-ascii"]) {
      const { html, changed, appliedActions } = projectHtmlActions(before, { ...options, charset });
      assert.ok(changed);
      assert.deepEqual(inspectMarkdown(html, options), pre);
      assert.deepEqual(inspectMarkdown(html, { ...options, originalHtml: undefined }), pre, "also without the original");
      const fromHtml = extractActions(html, { url: URL_ }).actions;
      const fromMarkdown = parseMarkdownActions(pre.markdown);
      for (const expected of appliedActions) {
        const [a, b] = [fromHtml, fromMarkdown].map(list => list.find(action => action.endpoint === expected.endpoint));
        assert.equal(compareActionContracts(a, b), null);
      }
      assert.equal(fromMarkdown.length, fromHtml.length);
    }
  }
});

test("a section is removed only when Marque wrote it", () => {
  const read = (html, options) => inspectMarkdown(html, { url: URL_, actions: [AVAILABILITY], ...options }).markdown;
  // A page's own section with the marker, and one that differs from ours by a byte.
  for (const own of [`${MARK}<h2>Actions</h2><p>Own words stay</p></section>`, SECTION.replace("</form>", "<p>Own words stay</p></form>"), `${MARK}<p>Own words stay</p></section>`]) {
    const html = page(`<body><main>${PROSE}${own}</main></body>`);
    for (const options of [{}, { originalHtml: html }]) assert.match(read(html, options), /Own words stay/);
  }
  // Exactly our section, but the page's own: nothing was added, so nothing is removed.
  const own = page(`<body><main>${PROSE}${SECTION.replace("<h2>", "<!-- own --><h2>")}</main></body>`);
  const html = compact(own);
  assert.ok(html.includes(SECTION));
  assert.equal(read(html, { originalHtml: own }), htmlToMarkdown(html, { url: URL_, originalHtml: own }));
  assert.match(read(html, { originalHtml: own }), /^Actions$|^#+ Actions$/m);
  // A copy of it elsewhere in the page, where Marque would not write one.
  const aside = page(`<body><main>${PROSE}</main><aside>${SECTION}</aside></body>`);
  assert.ok(read(aside).startsWith(htmlToMarkdown(aside, { url: URL_ }).split("\n## Actions\n\n### Check")[0]));
  // The page's hidden copy stays, and the added one goes, whichever comes last.
  const hidden = page(`<body><main>${PROSE}</main><div hidden>${SECTION}</div></body>`);
  const projected = project(hidden, { originalHtml: hidden });
  assert.ok(projected.changed);
  assert.equal(read(projected.html, { originalHtml: hidden }), read(hidden, { originalHtml: hidden }));
  // Another page's configuration does not remove it.
  assert.match(read(project(CLEAN).html, { originalHtml: CLEAN, actions: [SECOND] }), /Check availability/);
});

test("Markdown without room for the actions is served without them", () => {
  const plain = htmlToMarkdown(CLEAN, { url: URL_ });
  const full = inspectMarkdown(CLEAN, { url: URL_, actions: [AVAILABILITY] });
  assert.deepEqual(full.declaredActions, { status: "applied", reason: "applied", configured: 1, applied: 1, skippedDuplicate: 0, bytesAdded: bytes(full.markdown) - bytes(plain) });
  assert.equal(full.actions.length, 1);
  const tight = inspectMarkdown(CLEAN, { url: URL_, actions: [AVAILABILITY], maxBytes: bytes(full.markdown) - 1 });
  assert.equal(tight.markdown, plain);
  assert.deepEqual(tight.declaredActions, { status: "skipped", reason: "over_budget", configured: 1, applied: 0, skippedDuplicate: 0, bytesAdded: null });
  for (const [options, reason] of [[{ actions: "x" }, "invalid_actions"], [{ url: undefined, path: PATH }, "missing_public_url"], [{ path: "/x" }, "no_actions_for_path"], [{ url: "https://site.example/x", path: PATH }, "url_path_mismatch"]]) {
    const report = inspectMarkdown(CLEAN, { url: URL_, actions: [AVAILABILITY], ...options });
    assert.equal(report.declaredActions.reason, reason);
    assert.equal(report.markdown, htmlToMarkdown(CLEAN, { url: "url" in options ? options.url : URL_ }));
  }
  assert.equal(inspectMarkdown("<p", { url: URL_, actions: [AVAILABILITY] }).declaredActions.reason, "page_fallback");
  // Actions the page's own forms have on another approved site stay.
  const partner = page(`<body><main>${PROSE}${FORM("", 'action="https://api.example/x"')}</main></body>`);
  assert.equal(inspectMarkdown(partner, { url: URL_, actions: [AVAILABILITY], allowedOrigins: ["https://api.example"] }).actions.length, 2);
});

// ---------------------------------------------------------------------------
// optimizeHtml()

test("optimizeHtml adds actions only while the page gets smaller", () => {
  const run = (html, options) => {
    const reports = [];
    const out = optimizeHtml(html, { actions: [AVAILABILITY], url: URL_, ...options, onActions: r => reports.push(r) });
    assert.equal(reports.length, 1);
    assert.deepEqual(Object.keys(reports[0]).sort(), ["applied", "bytesAdded", "configured", "format", "reason", "skippedDuplicate", "status"]);
    return [out, reports[0].reason, reports[0].status];
  };
  assert.deepEqual(run(ORIGINAL), [project(CLEAN).html, "applied", "applied"]);
  assert.deepEqual(run(ORIGINAL, { actions: prepareActions([AVAILABILITY]), path: PATH }), [project(CLEAN).html, "applied", "applied"]);
  assert.deepEqual(run(ORIGINAL, { actions: undefined }), [CLEAN, "not_configured", "none"]);
  assert.deepEqual(run(ORIGINAL, { actions: null }), [CLEAN, "not_configured", "none"]);
  assert.deepEqual(run(ORIGINAL, { actions: [LINDEN] }), [CLEAN, "no_actions_for_path", "none"]);
  assert.deepEqual(run(ORIGINAL, { url: undefined }), [CLEAN, "missing_public_url", "skipped"]);
  assert.deepEqual(run(CLEAN), [CLEAN, "no_change", "skipped"]);
  assert.deepEqual(run("<p"), ["<p", "page_fallback", "skipped"]);
  assert.deepEqual(run(null), [null, "page_fallback", "skipped"]);

  const room = n => page(MAIN, `<!--${"x".repeat(n - 7)}-->`);
  assert.deepEqual(run(room(bytes(SECTION))), [CLEAN, "over_budget", "skipped"], "the same size is not smaller");
  assert.deepEqual(run(room(bytes(SECTION) + 1))[1], "applied");
  assert.equal(optimizeHtml(ORIGINAL, { actions: [AVAILABILITY], url: URL_, onActions() { throw new Error("x"); } }), project(CLEAN).html);
});

// ---------------------------------------------------------------------------
// optimize()

const READER = "ChatGPT-User/1.0";
async function serve(html, { ua = READER, accept = "text/html", path = PATH, method = "GET", requestHeaders = {}, responseHeaders = {}, paths = [PATH, "/pricing"], origin = "https://internal.example", ...options } = {}) {
  const request = new Request(origin + path, { method, headers: { "user-agent": ua, accept, ...requestHeaders } });
  const response = new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", ...responseHeaders } });
  const seen = { actions: [], decisions: [] };
  const result = await optimize(request, response, paths, {
    actions: [AVAILABILITY], url: URL_, ...options, onDecision: d => seen.decisions.push(d), onActions: a => seen.actions.push(a),
  });
  assert.deepEqual([seen.actions.length, seen.decisions.length], [1, 1]);
  const [decision] = seen.decisions;
  assert.deepEqual(Object.keys(decision), ["outcome", "reason", "bytesBefore", "bytesAfter", ...(options.markdown ? ["format"] : [])]);
  const [report] = seen.actions;
  assert.deepEqual(Object.keys(report).sort(), ["applied", "bytesAdded", "configured", "format", "reason", "skippedDuplicate", "status"]);
  const untouched = result === response;
  assert.equal(untouched, decision.outcome !== "optimized");
  if (untouched) assert.equal(result.bodyUsed, false);
  const text = await result.text();
  if (!untouched) assert.equal(decision.bytesAfter, bytes(text));
  return { untouched, text, report, decision, type: result.headers.get("content-type") };
}
const facts = ({ report }) => [report.status, report.reason, report.format];
const MD = { markdown: true, accept: "text/markdown" };
const OTHER = { ...MD, markdownByAccept: true, ua: "CustomAgent/1.0" };

test("optimize adds actions to compact HTML and to Markdown", async () => {
  const html = await serve(ORIGINAL);
  assert.equal(html.text, project(CLEAN).html);
  assert.deepEqual(html.report, { status: "applied", reason: "applied", format: "html", configured: 1, applied: 1, skippedDuplicate: 0, bytesAdded: bytes(SECTION) });
  for (const options of [MD, OTHER]) {
    const md = await serve(page(MAIN + "<p>".repeat(400), BLOAT), options);
    assert.match(md.type, /markdown/);
    assert.deepEqual(facts(md), ["applied", "applied", "markdown"]);
    const [action] = parseMarkdownActions(md.text);
    assert.equal(compareActionContracts(contracts([AVAILABILITY])[0], action), null);
    assert.ok(!md.text.includes("internal.example"), "the request's host is never used");
  }
  const own = page(`<body><main>${PROSE}${FORM()}</main>${"<p class='some-long-class-name'>Text</p>".repeat(60)}</body>`, BLOAT);
  for (const [options, format] of [[{}, "html"], [MD, "markdown"], [OTHER, "markdown"]]) {
    const { report } = await serve(own, { ...options, actions: [AVAILABILITY, SECOND] });
    assert.deepEqual([report.status, report.reason, report.format, report.configured, report.applied, report.skippedDuplicate], ["applied", "applied_partial", format, 2, 1, 1]);
  }
  let given;
  await serve(ORIGINAL, { onOriginalHtml: h => (given = h) });
  assert.equal(given, ORIGINAL);
});

test("optimize without actions is what it was", async () => {
  for (const options of [{}, MD, OTHER]) {
    const request = () => new Request(URL_, { headers: { "user-agent": options.ua ?? READER, accept: options.accept ?? "text/html" } });
    const response = () => new Response(ORIGINAL, { headers: { "content-type": "text/html", "cache-control": "public" } });
    const { ua, accept, ...own } = options;
    const expected = await (await optimize(request(), response(), [PATH], own)).text();
    for (const actions of [undefined, null, []]) {
      const got = await serve(ORIGINAL, { ...options, actions, responseHeaders: { "content-type": "text/html" } });
      assert.equal(got.text, expected);
      assert.deepEqual(facts(got), ["none", actions ? "no_actions_for_path" : "not_configured", null]);
    }
  }
});

test("a problem with the configuration costs only the actions", async () => {
  for (const [options, reason] of [
    [{ actions: "x" }, "invalid_actions"], [{ actions: [null] }, "invalid_actions"], [{ url: undefined }, "missing_public_url"], [{ url: null }, "missing_public_url"],
    [{ url: "http://site.example/products" }, "invalid_public_url"], [{ url: "https://site.example/pricing" }, "url_path_mismatch"],
    [{ paths: [PATH, AVAILABILITY.endpoint] }, "invalid_actions"],
  ]) {
    const html = await serve(ORIGINAL, options);
    assert.equal(html.text, CLEAN);
    assert.deepEqual(facts(html), ["skipped", reason, null]);
    const { paths, ...rest } = options;
    const md = await serve(ORIGINAL, { ...options, ...MD });
    assert.equal(md.text, (await serve(ORIGINAL, { ...rest, ...MD, actions: undefined })).text);
    assert.deepEqual([md.decision.format, ...facts(md)], ["markdown", "skipped", reason, null]);
  }
});

test("everyone who gets the original page gets it untouched", async () => {
  const cases = [
    [{ ua: "Mozilla/5.0 Chrome/140.0" }, "request_bypass"], [{ ua: "GPTBot/1.0" }, "request_bypass"], [{ ua: "Googlebot/2.1", ...{ accept: "text/markdown", markdown: true, markdownByAccept: true } }, "request_bypass"],
    [{ ...OTHER, accept: "text/html" }, "request_bypass"], [{ requestHeaders: { cookie: "a=b" } }, "request_bypass"], [{ requestHeaders: { authorization: "x" } }, "request_bypass"],
    [{ path: "/products?a=1" }, "request_bypass"], [{ path: "/other" }, "request_bypass"], [{ method: "POST" }, "request_bypass"],
    [{ responseHeaders: { "cache-control": "private" } }, "response_bypass"], [{ responseHeaders: { "set-cookie": "a=b" } }, "response_bypass"],
    [{ maxBytes: 100 }, "page_fallback"],
  ];
  for (const [options, reason] of cases) {
    const result = await serve(ORIGINAL, options);
    assert.equal(result.untouched, true);
    assert.deepEqual(facts(result), ["skipped", reason, null], JSON.stringify(options));
  }
  for (const html of ["<p", '<div id="root"></div><script src="/a.js"></script>', ""]) assert.deepEqual(facts(await serve(html)), ["skipped", "page_fallback", null]);
  const clean = await serve(CLEAN);
  assert.deepEqual([clean.untouched, clean.decision.reason, ...facts(clean)], [true, "no_change", "skipped", "no_change", null]);
});

test("compact HTML without room for the actions is served without them", async () => {
  const small = page(MAIN, "<!-- build 41 -->");
  const result = await serve(small);
  assert.equal(result.text, CLEAN);
  assert.deepEqual(result.report, { status: "skipped", reason: "over_budget", format: null, configured: 1, applied: 0, skippedDuplicate: 0, bytesAdded: null });
});

test("a reader's Markdown never lacks actions that the HTML has", async () => {
  // As Markdown the action names a long endpoint twice, in a form only once.
  const long = [{ ...numeric({})[0], endpoint: `/api/${"product-options-".repeat(15)}x` }];
  const reader = await serve(ORIGINAL, { ...MD, actions: long });
  assert.match(reader.type, /html/);
  assert.deepEqual([reader.decision.format, ...facts(reader)], ["html", "applied", "applied", "html"]);
  assert.ok(bytes(htmlToMarkdown(CLEAN, { url: URL_ })) < bytes(reader.text), "although plain Markdown is smaller");

  // Clients that may not have HTML get plain Markdown when the actions make it larger than the original.
  const lean = page(MAIN, "<!-- build 41 -->");
  const other = await serve(lean, { ...OTHER, actions: long });
  assert.equal(other.text, htmlToMarkdown(CLEAN, { url: URL_ }));
  assert.deepEqual([other.decision.format, ...facts(other)], ["markdown", "skipped", "over_budget", null]);
  // So does a reader when the HTML could not carry them either.
  const neither = await serve(lean, { ...MD, actions: long });
  assert.equal(neither.text, other.text);
  assert.deepEqual(facts(neither), ["skipped", "over_budget", null]);

  // Room for the action in Markdown but, for want of a place, not in HTML.
  const noPlace = page(`<body>${PROSE}${"<p class='some-long-class-name'>Text</p>".repeat(60)}<form>`, BLOAT);
  assert.deepEqual(facts(await serve(noPlace)), ["skipped", "unsafe_document_structure", null]);
  assert.deepEqual(facts(await serve(noPlace, MD)), ["applied", "applied", "markdown"]);
});

// As Markdown the action names this endpoint twice, in a form only once.
const LONG = [{ ...numeric({})[0], endpoint: `/api/${"product-options-".repeat(15)}x` }];
const plainMarkdown = html => htmlToMarkdown(compact(html), { url: URL_, originalHtml: html });
const fullMarkdown = (html, actions) => inspectMarkdown(compact(html), { url: URL_, originalHtml: html, actions }).markdown;

test("Markdown with the actions wins over smaller compact HTML that cannot carry them", async () => {
  // A long list of options is much smaller as Markdown than as a form.
  const many = withField({ options: values(50).map(v => option(v)) });
  const form = bytes(renderDeclaredActionsHtml(prepareActions(many).actions));
  const tight = page(MAIN, `<!--${"x".repeat(form - 7)}-->`);
  const noPlace = body => page(`<body>${PROSE}${body}`, BLOAT);
  for (const [html, actions, reason] of [
    [tight, many, "over_budget"],
    [noPlace('<form action="/x">'), [AVAILABILITY], "unsafe_document_structure"],
    [noPlace("<details>"), [AVAILABILITY], "unsafe_document_structure"],
  ]) {
    const expected = fullMarkdown(html, actions);
    assert.ok(bytes(expected) < bytes(html) && bytes(expected) >= bytes(compact(html)), `${bytes(html)} > ${bytes(expected)} >= ${bytes(compact(html))}`);
    for (const options of [MD, OTHER]) {
      const md = await serve(html, { ...options, actions });
      assert.equal(md.text, expected);
      assert.equal(parseMarkdownActions(md.text).length, 1);
      assert.deepEqual([md.decision.format, ...facts(md)], ["markdown", "applied", "applied", "markdown"]);
    }
    const plain = await serve(html, { actions });
    assert.equal(plain.text, compact(html));
    assert.deepEqual(facts(plain), ["skipped", reason, null]);
  }
});

test("when neither format can carry the actions, the smaller one is served without them", async () => {
  const lean = page(MAIN, "<!-- build 41 -->");
  assert.ok(bytes(fullMarkdown(lean, LONG)) >= bytes(lean) && bytes(plainMarkdown(lean)) < bytes(compact(lean)));
  const md = await serve(lean, { ...MD, actions: LONG });
  assert.equal(md.text, plainMarkdown(lean));
  assert.deepEqual([md.decision.format, ...facts(md)], ["markdown", "skipped", "over_budget", null]);

  // Plain Markdown gets no exception: links make it larger than this compact HTML.
  const links = page(`<body><main>${PROSE}${values(9, "/").map(href => `<a href=${href}>x</a> `).join("")}</main></body>`, "<!-- build 41 -->");
  assert.ok(bytes(plainMarkdown(links)) >= bytes(compact(links)) && bytes(fullMarkdown(links, LONG)) >= bytes(links));
  const html = await serve(links, { ...MD, actions: LONG });
  assert.equal(html.text, compact(links));
  assert.deepEqual([html.decision.format, ...facts(html)], ["html", "skipped", "over_budget", null]);
});

test("with equal action coverage, or no actions, a reader still gets the smaller format", async () => {
  const actions = [LONG[0], { ...LONG[0], title: "Second", endpoint: `${LONG[0].endpoint}2` }];
  const withActions = project(CLEAN, { actions }).html;
  const markdown = fullMarkdown(ORIGINAL, actions);
  assert.ok(bytes(markdown) < bytes(ORIGINAL) && bytes(markdown) >= bytes(withActions));
  const both = await serve(ORIGINAL, { ...MD, actions });
  assert.equal(both.text, withActions);
  assert.deepEqual([both.decision.format, both.report.applied, ...facts(both)], ["html", 2, "applied", "applied", "html"]);

  const links = page(`<body><main>${PROSE}${values(9, "/").map(href => `<a href=${href}>x</a> `).join("")}</main></body>`, BLOAT);
  assert.ok(bytes(plainMarkdown(links)) < bytes(links) && bytes(plainMarkdown(links)) >= bytes(compact(links)));
  for (const unconfigured of [undefined, [LINDEN]]) {
    const none = await serve(links, { ...MD, actions: unconfigured });
    assert.equal(none.text, compact(links));
    assert.deepEqual([none.decision.format, none.report.status], ["html", "none"]);
  }
});

test("reading the page's own forms once changes nothing", async () => {
  const text = "<p class='some-long-class-name'>Text</p>".repeat(60);
  const pages = [
    `${FORM("", 'action="/search"')}${FORM("", 'action="/trap" class="gone"')}`, // CSS that only the original has hides the second
    `${FORM()}${FORM("", 'action="/post" method="post"')}`,
    FORM("", ""),
  ].map(forms => page(`<body><main>${PROSE}${forms}</main>${text}</body>`, `<base href="/docs/"><style>.gone{display:none}</style>${BLOAT}`));
  for (const html of pages) {
    const actions = [AVAILABILITY, SECOND];
    const expected = inspectMarkdown(compact(html), { url: URL_, originalHtml: html, actions });
    assert.ok(expected.declaredActions.applied > 0);
    for (const options of [MD, OTHER]) {
      const { text: markdown, report } = await serve(html, { ...options, actions, url: `${URL_}#top` });
      assert.equal(markdown, expected.markdown);
      assert.deepEqual(report, { ...expected.declaredActions, format: "markdown" });
      assert.ok(!markdown.includes("/trap"));
    }
  }
  // A plain Markdown fallback still lists the page's own actions, and only those that are shown.
  const long = [{ ...numeric({})[0], endpoint: `/api/${"product-options-".repeat(15)}x` }];
  const lean = page(`<body><main>${PROSE}${FORM("", 'action="/q"')}${FORM("", 'action="/t" class="gone"')}</main><!-- ${"x".repeat(220)} --></body>`, "<style>.gone{display:none}</style>");
  const fallback = await serve(lean, { ...OTHER, actions: long });
  assert.deepEqual(facts(fallback), ["skipped", "over_budget", null]);
  assert.equal(fallback.text, htmlToMarkdown(compact(lean), { url: URL_, originalHtml: lean }));
  assert.deepEqual(parseMarkdownActions(fallback.text).map(a => a.endpoint), ["https://site.example/q"]);

  // No caller can supply that reading.
  const spoof = () => assert.fail("a caller's reading was used");
  const [html] = pages;
  const spoofed = { native: spoof, readNative: spoof, getNative: spoof };
  const own = { url: URL_, originalHtml: html, actions: [AVAILABILITY] };
  assert.equal(htmlToMarkdown(compact(html), { ...own, ...spoofed }, spoof), htmlToMarkdown(compact(html), own));
  assert.deepEqual(inspectMarkdown(compact(html), { ...own, ...spoofed }, spoof), inspectMarkdown(compact(html), own));
  assert.equal(optimizeHtml(html, { ...own, ...spoofed }, spoof), optimizeHtml(html, own));
  assert.equal((await serve(html, { ...MD, ...spoofed })).text, (await serve(html, MD)).text);
});

test("an ASCII response stays ASCII", async () => {
  const actions = [{ ...AVAILABILITY, title: "Prüfen" }];
  for (const [html, contentType] of [[ORIGINAL, "text/html; charset=us-ascii"], [page(MAIN, `<meta charset="us-ascii">${BLOAT}`), "text/html"]]) {
    const { text, report } = await serve(html, { actions, responseHeaders: { "content-type": contentType } });
    assert.equal(report.reason, "applied");
    assert.ok(text.includes("Pr&#xfc;fen"));
  }
});

test("onActions errors never affect serving", async () => {
  for (const onActions of [() => { throw new Error("x"); }, () => Promise.reject(new Error("x")), "x", null]) {
    const response = new Response(ORIGINAL, { headers: { "content-type": "text/html", "cache-control": "public" } });
    const result = await optimize(new Request(URL_, { headers: { "user-agent": READER } }), response, [PATH], { actions: [AVAILABILITY], url: URL_, onActions });
    assert.equal(await result.text(), project(CLEAN).html);
  }
});

// ---------------------------------------------------------------------------
// onActionDelivery

const LEAN = page(MAIN, "<!-- build 41 -->"); // no room for a form, nor for LONG as Markdown
const ROOMY = page(MAIN + "<p>".repeat(400), BLOAT); // Markdown with the actions is smaller than HTML with them
const PARTIAL = page(`<body><main>${PROSE}${FORM()}</main>${"<p class='some-long-class-name'>Text</p>".repeat(60)}</body>`, BLOAT);
const TWO = [AVAILABILITY, SECOND];
const delivery = (format, ...endpoints) => endpoints.map(endpoint => ({ endpoint, format }));

/** serve(), with what onActionDelivery was given. */
async function deliver(html, options = {}) {
  const delivered = [];
  const result = await serve(html, { ...options, onActionDelivery: (...args) => { assert.equal(args.length, 1); delivered.push(args[0]); } });
  assert.equal(delivered.length, result.report.applied, "one call for each applied action");
  return { ...result, delivered };
}
/** The same for optimizeHtml(). */
function deliverHtml(html, options = {}) {
  const delivered = [];
  const reports = [];
  const out = optimizeHtml(html, { actions: [AVAILABILITY], url: URL_, ...options, onActions: r => reports.push(r), onActionDelivery: d => delivered.push(d) });
  assert.equal(out, optimizeHtml(html, { actions: [AVAILABILITY], url: URL_, ...options }), "observing changes nothing");
  assert.equal(reports.length, 1);
  return { out, delivered, reason: reports[0].reason };
}
/** optimize() with only the options given. */
const bare = (html, options, accept = "text/html") => optimize(
  new Request(URL_, { headers: { "user-agent": READER, accept } }),
  new Response(html, { headers: { "content-type": "text/html", "cache-control": "public" } }),
  [PATH], { actions: TWO, url: URL_, ...options },
);

test("onActionDelivery names each added action once, in configured order", async () => {
  for (const actions of [TWO, prepareActions(TWO), [...TWO].reverse()]) {
    const endpoints = (actions.actions ?? actions).map(action => action.endpoint);
    assert.deepEqual((await deliver(ROOMY, { actions })).delivered, delivery("html", ...endpoints));
    for (const options of [MD, OTHER]) {
      const md = await deliver(ROOMY, { ...options, actions });
      assert.deepEqual(md.delivered, delivery("markdown", ...endpoints));
      assert.deepEqual(parseMarkdownActions(md.text).map(a => a.endpoint), endpoints.map(e => new URL(e, URL_).href));
    }
    assert.deepEqual(deliverHtml(ROOMY, { actions }).delivered, delivery("html", ...endpoints));
  }
});

test("onActionDelivery gives the endpoint exactly as configured", async () => {
  const endpoint = "/api/availability/";
  const options = { actions: [{ ...AVAILABILITY, endpoint }], url: `${URL_}#details` };
  const all = [await deliver(ROOMY, options), await deliver(ROOMY, { ...options, ...MD }), deliverHtml(ROOMY, options)];
  assert.deepEqual(all.map(({ delivered }) => delivered), [delivery("html", endpoint), delivery("markdown", endpoint), delivery("html", endpoint)]);
  for (const { delivered: [value] } of all) {
    assert.deepEqual(Object.keys(value), ["endpoint", "format"]);
    assert.equal(Object.getPrototypeOf(value), Object.prototype);
  }
});

test("onActionDelivery gets a new object each time", async () => {
  const prepared = prepareActions(TWO);
  const expected = project(CLEAN, { actions: TWO }).html;
  const seen = [];
  const onActionDelivery = value => {
    seen.push({ ...value });
    value.endpoint = value.format = "changed";
  };
  for (let run = 0; run < 2; run++) {
    assert.equal(await (await bare(ORIGINAL, { actions: prepared, onActionDelivery })).text(), expected);
    assert.equal(optimizeHtml(ORIGINAL, { actions: prepared, url: URL_, onActionDelivery }), expected);
  }
  assert.deepEqual(seen, Array(4).fill(delivery("html", AVAILABILITY.endpoint, SECOND.endpoint)).flat());
});

test("onActionDelivery needs no other callback, and comes after them", async () => {
  for (const [accept, options, format] of [["text/html", {}, "html"], ["text/html", { markdown: true }, "html"], ["text/markdown", { markdown: true }, "markdown"]]) {
    const alone = [];
    await bare(ROOMY, { ...options, onActionDelivery: d => alone.push(d) }, accept);
    assert.deepEqual(alone, delivery(format, AVAILABILITY.endpoint, SECOND.endpoint));

    const record = calls => ({ onDecision: d => calls.push(["decision", d]), onActions: a => calls.push(["actions", a]) });
    const without = [];
    const together = [];
    await bare(ROOMY, { ...options, ...record(without) }, accept);
    await bare(ROOMY, { ...options, ...record(together), onActionDelivery: d => together.push(["delivery", d]) }, accept);
    assert.deepEqual(together.map(([name]) => name), ["decision", "actions", "delivery", "delivery"]);
    assert.deepEqual(together.slice(0, 2), without, "the other two snapshots are what they were");
  }
  const alone = [];
  optimizeHtml(ORIGINAL, { actions: TWO, url: URL_, onActionDelivery: d => alone.push(d) });
  assert.deepEqual(alone, delivery("html", AVAILABILITY.endpoint, SECOND.endpoint));
  const order = [];
  optimizeHtml(ORIGINAL, { actions: [AVAILABILITY], url: URL_, onActionDelivery: () => order.push("delivery"), onActions: () => order.push("actions") });
  assert.deepEqual(order, ["actions", "delivery"]);
});

test("onActionDelivery is never called for the page's own forms", async () => {
  for (const [options, format] of [[{}, "html"], [MD, "markdown"], [OTHER, "markdown"]]) {
    const partial = await deliver(PARTIAL, { ...options, actions: TWO });
    assert.deepEqual(facts(partial), ["applied", "applied_partial", format]);
    assert.deepEqual(partial.delivered, delivery(format, SECOND.endpoint));

    const covered = await deliver(PARTIAL, options);
    assert.equal(covered.report.reason, "duplicate_native_action");
    for (const actions of [undefined, null, [], prepareActions([]), [LINDEN]]) {
      const own = await deliver(PARTIAL, { ...options, actions });
      assert.equal(own.report.status, "none");
      assert.equal(own.decision.outcome, "optimized");
      assert.ok(own.text.includes(AVAILABILITY.endpoint), "the page's own form is there");
      assert.deepEqual(own.delivered, []);
    }
  }
  assert.deepEqual(deliverHtml(PARTIAL, { actions: TWO }).delivered, delivery("html", SECOND.endpoint));
  for (const actions of [[AVAILABILITY], undefined, null, [], prepareActions([]), [LINDEN]]) assert.deepEqual(deliverHtml(PARTIAL, { actions }).delivered, []);
});

test("onActionDelivery is not called when the configuration adds nothing", async () => {
  const cases = [
    [{ actions: "x" }, "invalid_actions"], [{ actions: [null] }, "invalid_actions"], [{ url: undefined }, "missing_public_url"],
    [{ url: "http://site.example/products" }, "invalid_public_url"], [{ url: "https://site.example/pricing", path: PATH }, "url_path_mismatch"],
  ];
  for (const [options, reason] of [...cases, [{ path: 1 }, "invalid_path"]]) {
    const { delivered, ...result } = deliverHtml(ORIGINAL, options);
    assert.deepEqual([result.out, result.reason, delivered], [CLEAN, reason, []]);
  }
  for (const [options, reason] of [...cases, [{ paths: [PATH, AVAILABILITY.endpoint] }, "invalid_actions"]]) {
    for (const format of [{}, MD, OTHER]) {
      const result = await deliver(ORIGINAL, { ...options, ...format });
      assert.deepEqual([result.decision.outcome, result.report.reason, result.delivered], ["optimized", reason, []]);
    }
  }
});

test("onActionDelivery is not called when the original page is returned", async () => {
  const unconvertible = page(`<body><p aria-hidden="true">${PROSE.replace(/<[^>]*>/g, "")}</p></body>`, BLOAT);
  for (const [html, options, reason] of [
    [ORIGINAL, { ua: "GPTBot/1.0" }, "not_reader"], [ORIGINAL, { method: "POST" }, "method_not_get"], [ORIGINAL, { path: "/products?a=1" }, "query_string"],
    [ORIGINAL, { responseHeaders: { "set-cookie": "a=b" } }, "response_set_cookie"], [ORIGINAL, { maxBytes: 100 }, "too_large"],
    ["", {}, "empty_body"], [new Uint8Array([0x3c, 0x70, 0x3e, 0xff]), {}, "invalid_utf8"],
    [ORIGINAL.replace("Every", "Évery"), { responseHeaders: { "content-type": "text/html; charset=us-ascii" } }, "unsupported_charset"],
    ["<p", {}, "malformed_html"], ['<div id="root"></div><script src="/a.js"></script>', {}, "html_shell"],
    [page(`<body><main>${PROSE}<!--$?--><template id="B:0"></template>Loading<!--/$--></main><div hidden id="S:0"><p>Late</p></div><script>$RC("B:0","S:0")</script></body>`, BLOAT), {}, "streamed_suspense"],
    [unconvertible, OTHER, "markdown_unavailable"], [CLEAN, {}, "no_change"],
  ]) {
    const result = await deliver(html, options);
    assert.deepEqual([result.untouched, result.decision.reason, result.delivered], [true, reason, []]);
  }
  for (const [html, reason] of [[CLEAN, "no_change"], ["<p", "page_fallback"], [null, "page_fallback"], ["", "page_fallback"]]) {
    const result = deliverHtml(html);
    assert.deepEqual([result.out, result.reason, result.delivered], [html, reason, []]);
  }
});

test("onActionDelivery is not called when the page cannot take the actions", async () => {
  const own = many(32, i => FORM("", `action="/f${i}"`)).join("");
  for (const [html, reason] of [
    [page(MAIN, `<base href="https://evil.example/">${BLOAT}`), "unsafe_document_base"],
    [page(`<body><main>${PROSE}${"<form></form>".repeat(201)}</main></body>`, BLOAT), "unsafe_document_structure"],
    [page(`<body><main>${PROSE}${own}</main></body>`, BLOAT.repeat(3)), "action_limit_exceeded"],
  ]) {
    for (const options of [{}, MD, OTHER]) {
      const result = await deliver(html, options);
      assert.deepEqual([result.decision.outcome, result.report.reason, result.delivered], ["optimized", reason, []]);
    }
    const result = deliverHtml(html);
    assert.deepEqual([result.reason, result.delivered], [reason, []]);
  }
});

test("onActionDelivery names only the format that was served", async () => {
  // Both formats have room for the action: the smaller one is served.
  assert.deepEqual((await deliver(ROOMY, MD)).delivered, delivery("markdown", AVAILABILITY.endpoint));
  const larger = await deliver(ORIGINAL, { ...MD, actions: LONG });
  assert.equal(larger.decision.format, "html");
  assert.deepEqual(larger.delivered, delivery("html", LONG[0].endpoint));

  // HTML has the action, and the page has no usable Markdown.
  const priced = page(`<body><main>${PROSE}<p>Costs $19<sup>99</sup> today.</p></main></body>`, BLOAT);
  assert.equal(inspectMarkdown(compact(priced), { url: URL_ }).markdown, null);
  const unavailable = await deliver(priced, MD);
  assert.equal(unavailable.decision.format, "html");
  assert.deepEqual(unavailable.delivered, delivery("html", AVAILABILITY.endpoint));

  // Only Markdown has room, or a place, for the action.
  const options50 = withField({ options: values(50).map(v => option(v)) });
  const form = bytes(renderDeclaredActionsHtml(prepareActions(options50).actions));
  for (const [html, actions, reason] of [
    [page(MAIN, `<!--${"x".repeat(form - 7)}-->`), options50, "over_budget"],
    [page(`<body>${PROSE}<details>`, BLOAT), [AVAILABILITY], "unsafe_document_structure"],
  ]) {
    for (const options of [MD, OTHER]) assert.deepEqual((await deliver(html, { ...options, actions })).delivered, delivery("markdown", AVAILABILITY.endpoint));
    const plain = await deliver(html, { actions });
    assert.deepEqual([plain.decision.outcome, plain.report.reason, plain.delivered], ["optimized", reason, []]);
    assert.deepEqual([deliverHtml(html, { actions }).reason, deliverHtml(html, { actions }).delivered], [reason, []]);
  }

  // Neither has: plain Markdown for both kinds of client, or plain HTML where that is smaller.
  const links = page(`<body><main>${PROSE}${values(9, "/").map(href => `<a href=${href}>x</a> `).join("")}</main></body>`, "<!-- build 41 -->");
  for (const [html, options, format] of [[LEAN, MD, "markdown"], [LEAN, OTHER, "markdown"], [links, MD, "html"]]) {
    const neither = await deliver(html, { ...options, actions: LONG });
    assert.deepEqual([neither.decision.format, neither.report.reason, neither.delivered], [format, "over_budget", []]);
  }
});

test("onActionDelivery errors affect neither serving nor the other calls", async () => {
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    const expected = { html: project(CLEAN, { actions: TWO }).html, markdown: fullMarkdown(ROOMY, TWO) };
    for (const fail of [() => { throw new Error("x"); }, () => Promise.reject(new Error("x"))]) {
      const seen = [];
      const onActionDelivery = ({ endpoint }) => {
        seen.push(endpoint);
        return fail();
      };
      assert.equal(await (await bare(ORIGINAL, { onActionDelivery })).text(), expected.html);
      assert.equal(await (await bare(ROOMY, { markdown: true, onActionDelivery }, "text/markdown")).text(), expected.markdown);
      assert.equal(optimizeHtml(ORIGINAL, { actions: TWO, url: URL_, onActionDelivery }), expected.html);
      assert.deepEqual(seen, Array(3).fill([AVAILABILITY.endpoint, SECOND.endpoint]).flat());
    }
    for (const onActionDelivery of [undefined, null, 123, "x", {}]) {
      assert.equal(await (await bare(ORIGINAL, { onActionDelivery })).text(), expected.html);
      assert.equal(optimizeHtml(ORIGINAL, { actions: TWO, url: URL_, onActionDelivery }), expected.html);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("options that cannot be read keep the original page, without a delivery", async () => {
  const response = new Response(ORIGINAL, { headers: { "content-type": "text/html", "cache-control": "public" } });
  const request = new Request(URL_, { headers: { "user-agent": READER } });
  const delivered = [];
  const decisions = [];
  const options = {
    actions: TWO, url: URL_, onDecision: d => decisions.push(d),
    get onActionDelivery() { throw new Error("x"); },
  };
  assert.equal(await optimize(request, response, [PATH], options), response);
  assert.deepEqual(decisions.map(d => [d.outcome, d.reason]), [["fallback", "runtime_error"]]);

  // An error after the actions were added to the HTML, before the result exists.
  const late = { actions: TWO, url: URL_, onDecision: d => decisions.push(d), onActionDelivery: d => delivered.push(d), get onOriginalHtml() { throw new Error("x"); } };
  assert.equal(await optimize(request, response, [PATH], late), response);
  assert.equal(decisions[1].reason, "runtime_error");
  assert.deepEqual(delivered, []);
  assert.equal(await response.text(), ORIGINAL);
});

test("inspectMarkdown's report has no list of endpoints", () => {
  const base = ["markdown", "reason", "robots", "robotsDirectives", "canonical", "ambiguousCanonical", "stats"];
  assert.deepEqual(Object.keys(inspectMarkdown(CLEAN, { url: URL_ })), base);
  assert.deepEqual(Object.keys(inspectMarkdown(CLEAN, { url: URL_, actions: TWO })), [...base, "declaredActions", "actions"]);
  assert.deepEqual(Object.keys(inspectMarkdown("<p", { url: URL_, actions: TWO })), [...base, "declaredActions"]);
});
