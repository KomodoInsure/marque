import { test } from "node:test";
import assert from "node:assert/strict";
import { compareActionContracts, extractActionsFromTokens, normalizeActionContract, parseMarkdownActions, renderActions } from "./actions.mjs";
import { decodeAttribute, decodeText, hasUnknownReference, inspectHtml } from "./html.mjs";
import { extractActions, optimizeHtml } from "./index.mjs";
import { renderPlanFitForm } from "../examples/agent-discovery/pages.mjs";

const URL_ = "https://aster.example/plans/pricing";
const GO = "<button>Go</button>";
const form = (body, attrs = 'action="/go"') => `<form ${attrs}>${body}${GO}</form>`;
const extract = (html, options = { url: URL_ }) => extractActions(html, options);

/** The only action of a page, which must reject nothing and survive Markdown exactly. */
function only(html, options) {
  const { actions, rejected, reason } = extract(html, options);
  assert.deepEqual([actions.length, rejected, reason], [1, [], "ok"], html);
  assert.deepEqual(parseMarkdownActions(renderActions(actions)), actions, renderActions(actions));
  return actions[0];
}
const fieldsOf = (body, attrs) => only(form(body, attrs)).fields;
const fieldOf = (body, attrs) => {
  const fields = fieldsOf(body, attrs);
  assert.equal(fields.length, 1, body);
  return fields[0];
};
const reasons = (html, options) => {
  const { actions, rejected } = extract(html, options);
  assert.deepEqual(actions, [], html);
  return rejected.map(r => r.reason);
};
const rejects = (html, reason, options) => assert.deepEqual(reasons(html, options), [reason], html);
const values = field => field.options.map(option => option.value);

// ---------------------------------------------------------------------------
// Executable forms

test("Linden Vale's plan-fit form, original and compact", () => {
  const page = renderPlanFitForm({ agentHead: true, origin: "https://linden.example" });
  const action = only(page, { url: "https://linden.example/plan-fit" });
  assert.deepEqual(only(optimizeHtml(page), { url: "https://linden.example/plan-fit" }), action);
  assert.deepEqual([action.title, action.method, action.endpoint], ["Check plan fit", "GET", "https://linden.example/plan-fit/result"]);
  assert.equal(
    action.uriTemplate,
    "https://linden.example/plan-fit/result?employees={employees}&guests={guests}&identity={identity}&require_guest_idp={require_guest_idp}&scim={scim}&guest_provisioning={guest_provisioning}",
  );
  assert.deepEqual(action.fields.map(f => [f.name, f.type, f.required, f.multiple, f.defaultValue]), [
    ["employees", "number", true, false, null],
    ["guests", "number", true, false, "0"],
    ["identity", "select", false, false, "email"],
    ["require_guest_idp", "checkbox", false, false, null],
    ["scim", "checkbox", false, false, null],
    ["guest_provisioning", "select", false, false, "any"],
  ]);
  assert.deepEqual([action.fields[0].min, action.fields[0].max, action.fields[0].step], ["1", "100000", "1"]);
  assert.deepEqual(values(action.fields[2]), ["email", "google", "okta_saml"]);
  assert.equal(action.fields[2].options[2].label, "Okta (SAML 2.0 single sign-on)");
});

test("GET may be explicit, omitted or in any case; submit buttons are native", () => {
  for (const attrs of ['action="/go"', 'action="/go" method="get"', 'action="/go" METHOD="GET"', 'action="/go" method=""']) {
    assert.equal(only(form("<input name=q>", attrs)).endpoint, "https://aster.example/go");
  }
  for (const submit of ["<button>x</button>", '<button type="">x</button>', "<button type=submit>x</button>", "<input type=submit>", "<input type=image alt=x>"]) {
    assert.equal(only(`<form action="/go"><input name=q>${submit}</form>`).fields.length, 1, submit);
  }
  assert.deepEqual(fieldsOf(""), [], "a form with nothing to fill in is still an action");
});

test("toolname and tooldescription are kept, invalid names are not", () => {
  const action = only(form("<input name=q>", 'action="/go" toolname="check_fit" tooldescription="Check\n plan &amp; fit | now"'));
  assert.deepEqual([action.toolname, action.description], ["check_fit", "Check plan & fit | now"]);
  assert.equal(only(form("<input name=q>", 'action="/go" toolname="a b`c"')).toolname, null);
});

test("titles come from the form itself", () => {
  const title = (body, attrs = "") => only(form(body, `action="/go" ${attrs}`)).title;
  assert.equal(title("<fieldset><legend>Legend</legend></fieldset><h2>Head</h2>", 'aria-label="Aria"'), "Aria");
  assert.equal(title("<h2>Head</h2><fieldset><legend>Leg<b>end</b></legend></fieldset>"), "Legend");
  assert.equal(title("<h2>He <i>ad</i></h2>", "toolname=tool"), "He ad");
  assert.equal(title("", "toolname=tool"), "Go");
  assert.equal(only('<form action="/go" toolname=tool><input type=image></form>').title, "tool");
  assert.equal(only('<form action="/go"><input type=submit></form>').title, "https://aster.example/go");
});

// ---------------------------------------------------------------------------
// Fields

test("select options: exact values, no invented ones, disabled ones skipped", () => {
  const field = fieldOf(`<label for=s>Size</label><select id=s name=size required>
    <option value="">Any size</option><option value="unknown">Unknown</option><option>  Two \n words </option><option value=" x|y\`z ">Odd</option>
    <option disabled value=no>No</option><optgroup label="Big"><option value=l label="Large">ignored</option></optgroup>
    <optgroup label="Gone" disabled><option value=gone>Gone</option></optgroup><option hidden value=h>H</option></select>`);
  assert.deepEqual([field.label, field.required, field.multiple, field.defaultValue], ["Size", true, false, ""]);
  assert.deepEqual(field.options, [
    { value: "", label: "Any size", selected: true, group: null },
    { value: "unknown", label: "Unknown", selected: false, group: null },
    { value: "Two words", label: "Two words", selected: false, group: null },
    { value: " x|y`z ", label: "Odd", selected: false, group: null },
    { value: "l", label: "Large", selected: false, group: "Big" },
  ]);
  assert.deepEqual(values(fieldOf("<select name=s><option value=a>A<option value=b>B</select>")), ["a", "b"], "implied end tags");
});

test("select defaults follow the browser", () => {
  const standard = options => fieldOf(`<select name=s>${options}</select>`).defaultValue;
  assert.equal(standard("<option disabled>x<option>a"), "a");
  assert.equal(standard("<option disabled selected value=''>Choose<option>a"), null);
  assert.equal(standard("<option selected>a<option selected>b"), "b");
  assert.equal(fieldOf("<select name=s size=4><option>a</select>").defaultValue, null);
  const many = only(form("<select name=s multiple><option selected>a<option>b<option selected>c</select>"));
  assert.deepEqual([many.fields[0].multiple, many.fields[0].defaultValues], [true, ["a", "c"]]);
  assert.equal(many.uriTemplate, "https://aster.example/go{?s*}");
});

test("radio groups are one field", () => {
  const field = fieldOf(`<fieldset><legend>Billing</legend><label><input type=radio name=b value=m required> Monthly</label>
    <input type=radio name=b value=y id=y checked><label for=y>Yearly</label><input type=radio name=b value=x disabled></fieldset>`);
  assert.deepEqual(field, {
    name: "b", label: "Billing", type: "radio", required: true, multiple: false, defaultValue: "y",
    options: [{ value: "m", label: "Monthly", selected: false, group: null }, { value: "y", label: "Yearly", selected: true, group: null }],
  });
});

test("checkboxes: a single one, and a repeated group", () => {
  const single = fieldOf("<label><input type=checkbox name=scim required> SCIM</label>");
  assert.deepEqual([single.value, single.checked, single.defaultValue, single.label, single.required, single.multiple], ["on", false, null, "SCIM", true, false]);
  assert.equal(fieldOf("<input type=checkbox name=scim value=true checked>").defaultValue, "true");

  const { fields, uriTemplate } = only(form("<input type=checkbox name=t value=a checked aria-label=A><input name=q><input type=checkbox name=t value=b><input type=checkbox name=t value=c disabled>"));
  assert.deepEqual([fields[0].multiple, fields[0].defaultValues, values(fields[0])], [true, ["a"], ["a", "b"]]);
  assert.equal(uriTemplate, "https://aster.example/go?q={q}{&t*}");
});

test("labels: for, wrapping, aria-label, placeholder, without control text", () => {
  const label = body => fieldOf(body).label;
  assert.equal(label("<label for=a>First <b>name</b></label><input id=a name=n aria-label=x>"), "First name");
  assert.equal(label("<input id=a name=n><label for=a>After</label>"), "After");
  assert.equal(label("<label>Plan <select name=n><option>Secret option</select> now</label>"), "Plan now");
  assert.equal(label("<label>Note <textarea name=n>typed</textarea></label>"), "Note");
  assert.equal(label("<label>Seen <span hidden>unseen</span><input name=n></label>"), "Seen");
  assert.equal(label('<input name=n aria-label="Aria" placeholder="Place">'), "Aria");
  assert.equal(label('<input name=n placeholder="Place &amp;amp; | `x` *y*">'), "Place &amp; | `x` *y*", "decoded exactly once");
  assert.equal(label("<input name=n>"), null);
});

test("text fields, defaults, repeated names and hidden fields", () => {
  assert.equal(fieldOf('<input name=q value="a &quot;b&quot;">').defaultValue, 'a "b"');
  assert.equal(fieldOf('<input name=q value="">').defaultValue, null, "the same state as no value");
  assert.equal(fieldOf("<textarea name=q>\nline 1\nline 2</textarea>").defaultValue, "line 1\nline 2");
  assert.equal(fieldOf("<input name=q type=bogus>").type, "text");
  assert.deepEqual(fieldOf("<input name=q value=1><input name=q>").defaultValues, ["1"]);
  assert.deepEqual(fieldsOf("<input value=x><input name='' value=x><input name=d disabled value=x><input type=button name=b><input type=reset name=r>"), []);

  const hidden = only(form('<input type=hidden name=source value="a&amp;b c"><input name="f[x y]"><button name=op value=find>Find</button>').replace(GO, ""));
  assert.deepEqual(hidden.fields.map(f => [f.name, f.type, f.required, f.defaultValue]), [["source", "hidden", false, "a&b c"], ["f[x y]", "text", false, null], ["op", "submit", false, "find"]]);
  assert.equal(hidden.uriTemplate, "https://aster.example/go?source=a%26b+c&f%5Bx+y%5D={f%5Bx+y%5D}&op=find");
});

test("controls nobody can see send their fixed value or are left out", () => {
  const body = '<input name=q><div style="display:none"><input name=website><input name=v value=2><input type=checkbox name=c><input type=checkbox name=d value=1 checked></div>';
  assert.deepEqual(fieldsOf(body).map(f => [f.name, f.type, f.defaultValue]), [["q", "text", null], ["v", "hidden", "2"], ["d", "hidden", "1"]]);
  rejects(form("<input name=q><input name=r required hidden>"), "required_field_hidden");
});

// ---------------------------------------------------------------------------
// Ownership and disabled state

test('form="id" overrides nesting, before and after the form', () => {
  const names = html => extract(html).actions.map(a => a.fields.map(f => f.name));
  assert.deepEqual(names(`<input name=early form=f><form id=f action="/go"><input name=in><input name=out form=nowhere></form><button form=f>Go</button><input name=late form=f>`), [["early", "in", "late"]]);
  assert.deepEqual(names(`${form("<input name=a><input name=b form=g>", 'id=f action="/f"')}${form("", 'id=g action="/g"')}`), [["a"], ["b"]]);
  rejects(`<form id=f action="/go"><input name=q></form><button>Go</button><button form=x>Go</button>`, "missing_native_submit");
});

test("the form element ends at its end tag, not where broken nesting ends it", () => {
  const table = '<table><tr><form action="/go"><td><input name=a></td><td><input name=b><button>Go</button></td></form></tr></table><input name=c>';
  assert.deepEqual(only(table).fields.map(f => f.name), ["a", "b"]);
  assert.deepEqual(reasons('<form action="/a"><form action="/b"><button>x</button></form></form>'), ["nested_form", "nested_form"]);
});

test("duplicate ids make ownership ambiguous", () => {
  const twice = `${form("<input name=q>", 'id=f action="/a"')}${form("<input name=q>", 'id=f action="/b"')}`;
  assert.equal(extract(twice).actions.length, 2, "harmless while nothing refers to the id");
  assert.deepEqual(reasons(`${twice}<input name=x form=f>`), ["ambiguous_form_ownership", "ambiguous_form_ownership"]);
  rejects(`<div id=f></div>${form("<input name=q>", 'id=f action="/a"')}<input name=x form=f>`, "ambiguous_form_ownership");
});

test("<fieldset disabled>, except in its first legend", () => {
  const body = "<input name=a><fieldset disabled><legend><input name=b></legend><legend><input name=c></legend><input name=d><fieldset><input name=e></fieldset></fieldset>";
  assert.deepEqual(fieldsOf(body).map(f => f.name), ["a", "b"]);
  rejects(`<form action="/go"><fieldset disabled><input name=q>${GO}</fieldset></form>`, "submit_disabled");
  rejects(form("<fieldset disabled><input name=q></fieldset>"), "controls_disabled");
});

// ---------------------------------------------------------------------------
// Endpoints

test("the endpoint resolves against the page and a valid <base href>, without its query", () => {
  const endpoint = (action, { base = "", url = URL_, ...rest } = {}) =>
    only(`${base && `<base href="${base}">`}${form("<input name=q>", `action="${action}"`)}`, { url, ...rest }).endpoint;
  assert.equal(endpoint("result"), "https://aster.example/plans/result");
  assert.equal(endpoint("/r?old=1&amp;x=2#top"), "https://aster.example/r", "a GET submission replaces the query");
  assert.equal(endpoint("?x=1"), URL_);
  assert.equal(endpoint("r", { base: "/app/" }), "https://aster.example/app/r");
  for (const base of ["javascript:x", "data:,x", "https://"]) assert.equal(endpoint("r", { base }), "https://aster.example/plans/r", base);
  for (const wrap of ["template", "noscript", "svg"]) {
    assert.equal(only(`<${wrap}><base href="/no/"></${wrap}>${form("", "action=r")}`).endpoint, "https://aster.example/plans/r", wrap);
  }
  assert.equal(endpoint("https://aster.example/abs", { base: "https://other.example/" }), "https://aster.example/abs");
  assert.equal(endpoint("/r", { url: "http://127.0.0.1:8080/x" }), "http://127.0.0.1:8080/r");
  assert.equal(endpoint("https://api.example/r", { allowedOrigins: ["https://api.example"] }), "https://api.example/r");
  assert.equal(endpoint("/r?x=1", { url: null }), "/r");
});

test("a <base href> in fallback content is the page's own", () => {
  const go = form("<input name=q>", 'action="search"');
  for (const wrap of ["canvas", "object", "audio", "video", "map"]) {
    const based = href => `<${wrap}><base href="${href}"></${wrap}>`;
    for (const action of ["/search", "search"]) rejects(based("https://evil.example/") + form("<input name=q>", `action="${action}"`), "cross_origin_action");
    assert.equal(only(based("/sub/") + go).endpoint, "https://aster.example/sub/search", wrap);
    // Forms in there are still not read.
    assert.deepEqual(extract(`<${wrap}>${go}</${wrap}>`).actions, [], wrap);
  }
  rejects(`<canvas><base href="/&UnderBar;/"></canvas>${go}`, "ambiguous_character_reference");

  const evil = '<canvas><base href="https://evil.example/"></canvas>';
  rejects(`<base target="_blank">${evil}${go}`, "cross_origin_action");
  rejects(`<div hidden>${evil}</div>${go}`, "cross_origin_action");
  assert.equal(only(`<base href="/safe/">${evil}${go}`).endpoint, "https://aster.example/safe/search");
});

test("a <base href> in a template, <noscript>, <svg> or <math> is ignored", () => {
  const evil = '<base href="https://evil.example/">';
  for (const ignored of [
    `<template>${evil}</template>`, `<template shadowrootmode="open">${evil}</template>`, `<noscript>${evil}</noscript>`,
    `<svg>${evil}</svg>`, `<math>${evil}</math>`, `<noscript><canvas>${evil}</canvas></noscript>`,
  ]) {
    assert.equal(only(ignored + form("<input name=q>", 'action="search"')).endpoint, "https://aster.example/plans/search", ignored);
  }
});

test("unsafe, foreign and unknown endpoints are rejected", () => {
  const cases = [
    ["", "missing_action"], ["  ", "missing_action"], ["#", "inert_action"], ["https://", "invalid_action"], ["/a&#1;b", "invalid_action"], ["/a\nb", "invalid_action"],
    ...["javascript:void(0)", "JaVaScRiPt:x", "data:text/html,x", "mailto:a@b.example", "tel:1", "file:///x", "ftp://aster.example/"].map(a => [a, "unsafe_action_scheme"]),
    ["https://user:pw@aster.example/", "credentialed_action"], ["http://aster.example/go", "insecure_action"],
    ...["https://other.example/", "//other.example/", "\\\\other.example/", "https://aster.example:8443/"].map(a => [a, "cross_origin_action"]),
  ];
  for (const [action, reason] of cases) rejects(form("<input name=q>", `action="${action}"`), reason);
  rejects(form("<input name=q>", ""), "missing_action");
  const go = form("<input name=q>", 'action="go"');
  rejects(`<base href="https://cdn.example/">${go}`, "cross_origin_action");
  rejects(`<base href="https://u:p@aster.example/">${go}`, "credentialed_action");
  rejects(`<base href="ftp://aster.example/">${go}`, "unsafe_action_scheme");
  const to = action => form("<input name=q>", `action="${action}"`);
  rejects(to("http://api.example/"), "insecure_action", { url: URL_, allowedOrigins: ["http://api.example"] });
  rejects(to("http://b.example/"), "cross_origin_action", { url: "http://a.example/", allowedOrigins: ["http://b.example"] });
  for (const url of [null, undefined, "not a url", "https://u:p@aster.example/"]) {
    rejects(to("go"), "unresolved_action", { url });
    rejects(to("https://aster.example/go"), "cross_origin_action", { url });
    rejects(to("//aster.example/go"), "cross_origin_action", { url });
    rejects(to("/\\aster.example/go"), "cross_origin_action", { url });
  }
});

test("rejected entries never carry credentials or a query", () => {
  const { rejected } = extract(form("<input name=q>", 'method=post action="https://user:hunter2@aster.example/x?key=hunter2"'));
  assert.equal(rejected[0].reason, "unsupported_method");
  assert.doesNotMatch(JSON.stringify(rejected), /hunter2/);
});

// ---------------------------------------------------------------------------
// Everything else that is not an action

test("methods other than GET", () => {
  for (const method of ["post", "POST", "dialog", "put"]) rejects(form("<input name=q>", `action="/go" method=${method}`), "unsupported_method");
});

test("script-only forms", () => {
  const tabs = "<button type=button>Contractors</button><button type=button>Tech</button><input name=email>";
  rejects(`<form><h2>Find coverage</h2>${tabs}</form>`, "missing_action");
  rejects(`<form action="/find-coverage" toolname=find>${tabs}<button type=button data-submit>Search</button></form>`, "missing_native_submit");
  assert.deepEqual(extract(`<div role=form>${tabs}<button type=submit toolname=x>Go</button></div>`), { actions: [], rejected: [], reason: "ok" });
});

test("submit controls that are missing, hidden, disabled or change the form", () => {
  const submit = html => `<form action="/go"><input name=q>${html}</form>`;
  rejects(submit(""), "missing_native_submit");
  rejects(submit("<button type=reset>x</button>"), "missing_native_submit");
  rejects(submit("<button hidden>x</button>"), "submit_hidden");
  rejects(submit("<button disabled>x</button>"), "submit_disabled");
  for (const name of ["formaction=/x", "formmethod=post", "formenctype=text/plain", "formtarget=_blank"]) {
    rejects(submit(`<button>x</button><button hidden ${name}>y</button>`), "unsupported_submitter_override");
    rejects(submit(`<input type=submit ${name}>`), "unsupported_submitter_override");
  }
  rejects(submit("<button name=a value=1>x</button><button>y</button>"), "ambiguous_submitter");
  const either = only(submit("<button name=op value=a>A</button><button name=op value=b>B</button>")).fields[1];
  assert.deepEqual([either.type, either.required, either.defaultValue, values(either)], ["submit", true, null, ["a", "b"]]);
});

test("files, credentials and tokens", () => {
  rejects(form("<input type=file name=f>"), "file_input");
  rejects(form("<input name=q>", 'action="/go" enctype="Multipart/Form-Data"'), "unsupported_enctype");
  rejects(form("<input type=password>"), "sensitive_input");
  rejects(form('<input name=n autocomplete="cc-number">'), "sensitive_input");
  for (const name of [
    "csrf", "csrf_token", "csrfmiddlewaretoken", "_xsrf", "token", "auth", "authenticity_token", "__RequestVerificationToken", "auth_token", "client-secret", "password",
    "passwd", "user[pwd]", "api_key", "apikey", "apiKey", "access_key", "session", "sessionId", "PHPSESSID", "nonce", "_wpnonce", "jwt", "bearer", "credential", "ssn", "cvv", "credit_card", "creditCardNumber",
  ]) {
    rejects(form(`<input type=hidden name="${name}" value=x>`), "sensitive_input");
    rejects(form(`<input disabled name="${name}">`), "sensitive_input");
  }
  for (const name of ["source", "author", "seats", "secretary", "keyword", "passengers", "assessment", "zip", "topic", "shipping", "announcement"]) {
    assert.equal(fieldOf(`<input name="${name}">`).name, name);
  }
});

test("fields whose meaning depends on more than the markup", () => {
  rejects(form("<input type=hidden name=x value=0><input type=checkbox name=x value=1>"), "ambiguous_field");
  rejects(form("<select name=x><option>a</select><select name=x><option>a</select>"), "ambiguous_field");
  rejects(form("<select name=x><option>a<input name=y></select>"), "malformed_form");
});

test("hidden forms are reported as such, and unrendered ones not at all", () => {
  const plain = form("<input name=q>");
  for (const attrs of ["hidden", "inert", "aria-hidden=true", 'style="color:red; display : none"', "style=visibility:hidden", "style=visibility:collapse"]) {
    rejects(form("<input name=q>", `action="/go" ${attrs}`), "form_hidden");
    rejects(`<div ${attrs}>${plain}</div>`, "form_hidden");
    rejects(`<body ${attrs}>${plain}`, "form_hidden");
  }
  rejects(`<dialog>${plain}</dialog>`, "form_hidden");
  assert.equal(extract(`<div hidden>${plain}</div>`).rejected[0].visible, false);
  for (const wrap of ["template", "noscript", "svg", "math"]) assert.deepEqual(extract(`<${wrap}>${plain}</${wrap}>`), { actions: [], rejected: [], reason: "ok" }, wrap);
  for (const html of [`<div hidden=until-found>${plain}</div>`, `<dialog open>${plain}</dialog>`, `<p hidden>x${plain}`, `<form action="/go"><p hidden>x<p><input name=q>${GO}</form>`]) {
    assert.deepEqual(only(html).fields.map(f => f.name), ["q"], html);
  }
  rejects(`<x-y><template shadowrootmode=open>${plain}</template></x-y>`, "shadow_dom_form");
  assert.equal(extract(`<x-y><template shadowrootmode=open>${plain}</template></x-y>${plain}`).actions.length, 1);
});

test("isHidden adds what the caller knows, such as CSS", () => {
  const html = `<div class=old>${form("<input name=q>")}</div>`;
  rejects(html, "form_hidden", { url: URL_, isHidden: (name, attrs) => name === "div" && attrs.class === "old" });
  assert.deepEqual(extract(html, { url: URL_, isHidden: () => { throw new Error("no"); } }), { actions: [], rejected: [], reason: "extraction_error" });
});

// ---------------------------------------------------------------------------
// Limits

test("never throws, and unreadable input gives nothing", () => {
  const none = reason => ({ actions: [], rejected: [], reason });
  const cases = [
    [undefined, "empty_body"], [null, "empty_body"], [7, "empty_body"], ["", "empty_body"], [`${form("")}<!--`, "malformed_html"], [`${form("")}\u0000`, "nul_byte"],
    [`${"<div>".repeat(200)}${form("")}`, "too_deep"], [`${form("")}${"<br>".repeat(200_001)}`, "too_many_tokens"], [form("").repeat(201), "too_many_forms"],
    [form("<input name=a>".repeat(5_001)), "too_many_controls"], [form(`<select name=s>${"<option>a".repeat(1_100)}</select>`), "too_many_options"],
  ];
  for (const [html, reason] of cases) assert.deepEqual(extractActions(html, { url: URL_ }), none(reason), reason);
  assert.deepEqual(extractActions(form(""), { url: URL_, maxBytes: 10 }), none("too_large"));
  assert.deepEqual(extractActions(form(""), { get url() { throw new Error("no"); } }), none("extraction_error"));
  assert.deepEqual(extractActionsFromTokens(null), none("extraction_error"));
});

test("limits of one form reject that form only", () => {
  const { actions, rejected } = extract(`${form("<input name=q>")}${form(Array.from({ length: 101 }, (_, i) => `<input name=n${i}>`).join(""))}${form(`<input name=q value=${"x".repeat(2_001)}>`)}`);
  assert.deepEqual([actions.length, rejected.map(r => r.reason)], [1, ["limit_exceeded", "limit_exceeded"]]);
  const many = extract(form("<input name=q>").repeat(40));
  assert.deepEqual([many.actions.length, many.rejected.length, many.rejected[0].reason], [32, 8, "too_many_actions"]);
});

// Measure synchronous parser work without charging it for other processes
// running while this test was descheduled. Include GC and system CPU time.
function cpuMsSince(started) {
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
}

test("hostile input is read in linear time", () => {
  const started = process.cpuUsage();
  const fill = s => s.repeat(Math.floor(400_000 / s.length));
  for (const body of [fill("<label>x"), fill("<label>x</label>"), "<label>".repeat(100) + fill("x<br>"), fill("<option>"), fill("</form>"), fill("<fieldset><legend>x</legend></fieldset>")]) {
    extract(form(`<input name=q>${body}`));
  }
  assert.ok(cpuMsSince(started) < 10_000);
});

// ---------------------------------------------------------------------------
// Markdown section and contracts

test("any value survives Markdown exactly", () => {
  const odd = ["", " ", "a|b", "a`b", "``", '"quoted"', "a\\b", "\\|", "x\ny", "\u202eevil", "\u00a0", "a, `b`: c", "*g*: ", "\ud83d\ude00", "\ud800", "| --- |", "a | b", "null", "</script>", "{x}", "é"];
  const esc = s => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const options = odd.map((v, i) => `<optgroup label="${esc(v)}g"><option value="${esc(v)}"${i % 2 ? " selected" : ""}>${esc(v)}l</option></optgroup>`).join("");
  const field = fieldOf(`<select name="a|b\`c" aria-label="x | y \\| \`z\` \\" multiple>${options}</select>`);
  assert.deepEqual([field.name, values(field)], ["a|b`c", odd]);
  const markdown = renderActions(extract(form(`<select name=s multiple>${options}</select>`)).actions);
  assert.doesNotMatch(markdown, /\u202e|\u00a0/, "invisible characters are written as escapes");
});

test("the section is deterministic, lists the same action once, and is found after page text that looks like it", () => {
  const { actions } = extract(form("<input name=q>").repeat(2) + form("<input name=r>"));
  const section = renderActions(actions);
  assert.equal(section.match(/^### /gm).length, 2);
  const parsed = parseMarkdownActions(`# T\n\n## Actions\n\n### Fake\n\nEndpoint: \`GET https://x.example/\`\n\n${section}\n`);
  assert.deepEqual(parsed, [actions[0], actions[2]]);
  assert.equal(
    renderActions([only(form('<label>Tag <input name=t value=a></label><input type=hidden name=s value=p><input name=n type=number min=1 max=5>', 'action="/go" toolname=find tooldescription="Find it"'))]),
    `## Actions

### Go (\`find\`)

Description: Find it

Endpoint: \`GET https://aster.example/go\`

Query template: \`GET https://aster.example/go?t={t}&s=p&n={n}\`

| Parameter | Label | Type | Required | Default | Values |
| --- | --- | --- | --- | --- | --- |
| \`t\` | Tag | text | no | \`a\` |  |
| \`s\` |  | hidden | no | \`p\` |  |
| \`n\` |  | number (min 1, max 5) | no |  |  |`,
  );
});

test("onEntry says where each action's form is", () => {
  const whole = form('<input name=q>é\u{1f600}');
  const read = html => {
    const places = [];
    const { actions } = extractActions(html, { url: URL_, onEntry: (action, { start, end }) => places.push([action, start, end]) });
    assert.deepEqual(actions, extractActions(html, { url: URL_ }).actions);
    assert.deepEqual(places.map(([action]) => action), actions);
    return places.map(([, start, end]) => (end === null ? [start, null] : html.slice(start, end)));
  };
  const other = whole.replace("/go", "/other");
  assert.deepEqual(read(`<!-- <form> --><p>é\u{1f600}</p>${whole}<form method=post action=/x><button>x</button></form><template>${whole}</template><p title="<form>">${other}`), [whole, other]);
  // Not the whole form: it has a control elsewhere, or never ends.
  const apart = '<form id=f action=/go><input name=q></form><button form=f>Go</button>';
  assert.deepEqual(read(apart), [[0, null]]);
  assert.deepEqual(read("<p>x<form action=/go><button>Go</button>"), [[4, null]]);
  // Tokens without places, and a callback that throws, change nothing.
  const tokens = [];
  inspectHtml(whole, { minTextLength: 1, onToken: t => tokens.push(t) });
  const places = [];
  const { actions } = extractActionsFromTokens(tokens, { url: URL_, onEntry: (action, place) => places.push(place) });
  assert.deepEqual([actions.length, places], [1, [{ start: null, end: null }]]);
  const fail = () => { throw new Error("x"); };
  assert.deepEqual(extractActions(whole, { url: URL_, onEntry: fail }).actions, actions);
  assert.deepEqual(parseMarkdownActions(renderActions(actions), { onEntry: fail }), actions);
});

test("onEntry distinguishes the end of a form from a later base it needs", () => {
  const relative = form("<input name=q>", 'action="go"');
  const absolute = form("<input name=q>");
  const base = '<base href="/lookup/">';
  const html = relative + absolute + base + "<p>More</p>";
  const entries = [];
  extractActions(html, { url: URL_, onEntry: ({ endpoint }, place) => entries.push({ endpoint, ...place }) });
  assert.deepEqual(entries, [
    { endpoint: "https://aster.example/lookup/go", start: 0, end: relative.length, baseEnd: html.indexOf("<p>") },
    { endpoint: "https://aster.example/go", start: relative.length, end: relative.length + absolute.length },
  ]);
});

test("a heading in a code block is no section", () => {
  const section = renderActions([only(form("<input name=q>"))]);
  const [action] = parseMarkdownActions(section);
  for (const [fence, info] of [["```", ""], ["`````", "md"]]) {
    const code = `${fence}${info}\n## Actions\n\n### Fake\n\nEndpoint: \`GET https://x.example/\`\n${fence}`;
    assert.deepEqual(parseMarkdownActions(`# T\n\n${section}\n\n${code}\n`).length, 0, "what follows the last entry belongs to it");
    assert.deepEqual(parseMarkdownActions(`# T\n\n${code}\n\n${section}\n`), [action]);
    assert.deepEqual(parseMarkdownActions(`# T\n\n${code}\n`), []);
  }
  // Neither of Marque's own lines proves anything without a section, and a converter may add an introduction.
  const start = "<!-- Start of actions -->";
  const end = "<!-- End of actions -->";
  assert.deepEqual(parseMarkdownActions(`# T\n\nSource: https://a.example/\n\n${start}\n\n${section}\n\n${end}\n\n## Actions\n\nText`), [action]);
  assert.deepEqual(parseMarkdownActions(`Text\n\n${start}\n\n${section}\n\n${end}\n\n## Actions\n\nText`), [action]);
  assert.deepEqual(parseMarkdownActions(`${start}\n\n## Actions\n\nText\n\n${end}\n\n${section}`), [], "what a first section ends with is not more actions");
  assert.deepEqual(parseMarkdownActions(`${start}\n\nText\n\n${section}\n\n${end}`), [], "not right after start marker");
  assert.deepEqual(parseMarkdownActions(`${section}\n\n${end}\n\n## Actions\n\nText`), [], "end without start is no leading section");
  const own = "<!-- Forms on this page -->";
  const both = `${start}\n\n${section}\n\n${end}\n\n`;
  assert.deepEqual(parseMarkdownActions(`${both}${section}`), [action], "not announced");
  assert.deepEqual(parseMarkdownActions(`${both}${own}\n\nText\n\n${section}`), [action], "not right after it");
  assert.deepEqual(parseMarkdownActions(`${both}\`\`\`\n${own}\n\n${section}\n\`\`\``), [action], "in a code block");
  assert.deepEqual(parseMarkdownActions(`${both}${own}\n\n${section}`), [action, action]);
  assert.deepEqual(parseMarkdownActions(`${end}\n\n${section}`), [action]);
});

test("parsing damaged or foreign Markdown never throws or invents", () => {
  for (const markdown of [
    undefined, null, 7, "", "## Actions", "## Actions\n\n### x", "## Actions\n\nCall us.",
    "## Actions\n\n### x\n\nEndpoint: `GET /x`\n\n| a |\n| --- |\n| broken |",
    "## Actions\n\n### x\n\n- Endpoint: `GET https://x.example/`",
    "## Actions\n\n### x\n\n- Description: Hi\n\nEndpoint: `GET https://x.example/`",
    "## Actions\n\n### x\n\nEndpoint: `GET https://x.example/`\n\n- Leave out unchecked checkboxes.",
  ]) {
    assert.deepEqual(parseMarkdownActions(markdown), []);
  }
});

test("contracts ignore labels and order, and name every other difference", () => {
  const base = '<input name=a required><select name=b><option>1<option>2</select><input type=hidden name=h value=v>';
  const action = (body, attrs) => only(form(body, attrs));
  const compare = (body, attrs) => compareActionContracts(action(base), action(body, attrs));
  assert.equal(compare('<input type=hidden name=h value=v><select name=b aria-label=B><option selected>2<option>1</select><input name=a type=email required>'), null);
  assert.equal(compare(base, 'action="/other"'), "endpoint_changed");
  assert.equal(compare(base, 'action="/go" toolname=t'), "toolname_changed");
  assert.equal(compare(base.replace("name=a", "name=z")), "field_dropped");
  assert.equal(compare(`${base}<input name=z>`), "field_added");
  assert.equal(compare(base.replace(" required", "")), "required_changed");
  assert.equal(compare(base.replace("name=b", "name=b multiple")), "repeated_changed");
  assert.equal(compare(base.replace("<option>2", "")), "values_changed");
  assert.equal(compare(base.replace("value=v", "value=w")), "values_changed");
  assert.equal(compareActionContracts(action(base), { ...action(base), method: "POST" }), "method_changed");
  assert.deepEqual(normalizeActionContract(action("<input name=q>")), {
    toolname: null, method: "GET", endpoint: "https://aster.example/go", template: ["q={q}"],
    fields: [{ name: "q", required: false, multiple: false, count: null, fixed: false, values: null }],
  });
});

test("tokens are read once: the same result from buffered tokens", () => {
  const html = form("<input name=q>");
  const tokens = [];
  inspectHtml(html, { onToken: t => tokens.push(t) });
  assert.deepEqual(extractActionsFromTokens(tokens, { url: URL_ }), extract(html));
});

// ---------------------------------------------------------------------------
// Endpoints: what is checked is what is written

test("a written endpoint never leaves the approved origin", () => {
  const to = action => form("<input name=q>", `action="${action}"`);
  for (const path of ["/a/..//other.example/path", "/.//other.example/path", "/a/%2e%2e//other.example/path", "/a/b/../..//other.example"]) {
    rejects(to(path), "unresolved_action", { url: null });
    const { endpoint } = only(to(path));
    assert.equal(new URL(endpoint, "https://elsewhere.example/").origin, "https://aster.example", path);
  }
  rejects(`<base href="/a/..//other.example/">${to("/a/..//x.example/")}`, "unresolved_action", { url: null });
  assert.equal(only(to("/a/../b"), { url: null }).endpoint, "/b");
});

test("http: works only on this machine", () => {
  const to = action => form("<input name=q>", `action="${action}"`);
  for (const host of ["localhost", "localhost:3000", "app.localhost", "127.0.0.1:8080", "[::1]:8080"]) {
    assert.equal(only(to("/go"), { url: `http://${host}/x` }).endpoint, `http://${host}/go`);
  }
  for (const host of ["public.example", "localhost.public.example", "notlocalhost", "127.0.0.1.public.example", "192.168.0.1", "0.0.0.0"]) {
    for (const action of ["/go", "go", `http://${host}/go`]) rejects(to(action), "insecure_action", { url: `http://${host}/x` });
    rejects(to("https://api.example/"), "insecure_action", { url: `http://${host}/x`, allowedOrigins: ["https://api.example"] });
  }
});

// ---------------------------------------------------------------------------
// Hiding by CSS

test("inline styles hide with comments, escapes and strings in them", () => {
  for (const style of [
    "display: /* c */ none", "display/**/:/**/none", "/* a */display:none/* b */", "color:red;/*;*/visibility:/**/hidden", "display:none!important",
    "display:n\\6f ne", "content:'/*';display:none", "background:url(a/*b);display:none", "content:';';DISPLAY:NONE", "display&#58none", "content-visibility:hidden",
    'display:none;display:"block"', "display:none!important;display:block",
  ]) {
    rejects(form("<input name=q>", `action="/go" style="${style}"`), "form_hidden");
    rejects(`<div style="${style}">${form("<input name=q>")}</div>`, "form_hidden");
  }
  for (const style of ["display:block", "display:none;display:block", "content:'display:none'", "/* display:none */color:red", "--display:none", "display:none-such", "background:url(x;display:none)"]) {
    assert.equal(only(form("<input name=q>", `action="/go" style="${style}"`)).fields.length, 1, style);
  }
  rejects(form("<input name=q>", 'action="/go" style="display:var(--shown)"'), "form_visibility_unclear");
});

const styled = (css, attrs = 'class="hide" id=f') => `<style>${css}</style>${form("<input name=q>", `action="/go" ${attrs}`)}`;

test("simple <style> rules hide a form, wherever the rule and the class are", () => {
  for (const css of [
    ".hide{display:none}", "#f{display:none}", "form{display:none}", "FORM.hide{visibility:hidden}", "[class=hide]{display:none}", "[id]{display:none}", "*{display:none}",
    "form.hide#f{display:none}", ".x,.hide{color:red;display:/* } */none}", ".hide{display:none", "/* x */@charset 'x';.hide{display:none}", ".h\\69 de{display:none}",
    ".hide{display:none;display:bogus}", '.hide{display:none;display:"block"}', ".hide{display:none;display:'block'}", ".hide{display:none!important}.hide{display:block}", "#f{display:none}.hide{display:block}", "@media screen{.hide{display:none}}",
    ".hide{visibility:hidden}.hide{display:block}", "<!-- .hide{display:none} -->", "form::before{content:'}'}.hide{display:none}",
  ]) {
    rejects(styled(css), "form_hidden");
    rejects(`${form("<input name=q>", "action=/go class=hide id=f")}<style>${css}</style>`, "form_hidden");
  }
  rejects(`<style>.hide{display:none}</style><div class="a hide">${form("<input name=q>")}</div>`, "form_hidden");
  rejects(`<style>body{display:none}</style>${form("<input name=q>")}`, "form_hidden");
});

test("CSS that might hide a form rejects it too", () => {
  for (const css of [
    ".page .hide{display:none}", "main>form{display:none}", "form:not(.open){display:none}", ":is(form,p){display:none}", ".hide:nth-child(2n){display:none}", "@media (max-width:9px){.hide{display:none}}",
    "@supports (display:grid){#f{display:none}}", "@layer x{.hide{display:none}}", ".hide{&{display:none}}", ".page{.hide{display:none}}", ".hide{@media (width>1px){display:none}}", ".hide{display:var(--d)}",
    ".HIDE{display:none}", ".hide,.hide::before{display:none}", "[style]{display:none}", "} .hide{display:none}", "x|form{display:none}",
  ]) rejects(styled(css), "form_visibility_unclear");
  rejects(`<style media="(max-width:9px)">.hide{display:none}</style>${form("<input name=q>", 'action="/go" class=hide')}`, "form_visibility_unclear");
  for (const control of ["<input name=q class=hide><button>Go</button>", "<input name=q><button class=hide>Go</button>"]) {
    rejects(`<style>.page .hide{display:none}</style><form action="/go">${control}</form>`, "form_visibility_unclear");
  }
  rejects(`<style>.hide_me{display:none}</style>${form("<input name=q>", 'action="/go" class="hide&UnderBar;me"')}`, "form_visibility_unclear");
  rejects(`<style>#hide_me{display:none}</style>${form("<input name=q>", 'action="/go" id="hide&UnderBar;me"')}`, "form_visibility_unclear");
  rejects(`<style>[data-x="a_b"]{display:none}</style>${form("<input name=q>", 'action="/go" data-x="a&UnderBar;b"')}`, "form_visibility_unclear");
  rejects(form("<input name=q>", 'action="/go" style="display&colon;none"'), "form_hidden");
  rejects(form("<input name=q>", 'action="/go" style="display&UnderBar;none"'), "form_visibility_unclear");
  assert.equal(extract(styled(".page .hide{display:none}")).rejected[0].visible, true, "readers may well see it");
});

test("CSS that hides something else leaves a form alone", () => {
  for (const css of [
    ".other{display:none}", ".page .other{display:none}", "form.other{display:none}", ".hide{color:red}", "@media print{.hide{display:none}}", "@media print,speech{form{display:none}}",
    ".hide{display:none}.hide{display:block}", ".hide{display:none}#f{display:flex}", ".hide{display:none}.hide{display:grid!important}", ".hide::before{display:none}", ".hide:after{display:none}",
    "/* .hide{display:none} */", ".x{content:'}.hide{display:none}'}", "@keyframes hide{from{display:none}}", "[hidden]{display:none}", ":host{display:none}", ":not(:defined){visibility:hidden}",
    "@media(max-width:9px){.other{display:none}}", ".x{--y:{display:none}}",
  ]) assert.equal(only(styled(css)).fields.length, 1, css);
  for (const attrs of ["media=print", "type=text/less"]) assert.equal(only(styled(".hide{display:none}").replace("<style", `<style ${attrs}`)).fields.length, 1);
  assert.equal(only(`<template>${styled(".hide{display:none}")}</template>${form("<input name=q>", 'action="/go" class=hide')}`).fields.length, 1);
});

/** What a stylesheet does to <form class="hide" id=f>: hides it, might hide it, or leaves it an action. */
const verdict = (css, attrs) => {
  const { rejected, reason } = extract(styled(css, attrs));
  assert.equal(reason, "ok", css.slice(0, 200));
  return { form_hidden: "hides", form_visibility_unclear: "unclear" }[rejected[0]?.reason] ?? rejected[0]?.reason ?? "shows";
};
const verdicts = table => {
  for (const [expected, list] of Object.entries(table)) for (const css of list) assert.equal(verdict(css), expected, JSON.stringify(css));
};

test("escapes and comments in a declaration are resolved before it is judged", () => {
  verdicts({
    hides: [
      ".hide{d\\69 splay: n\\6f ne}", ".hide{content-vis\\69 bility: hidden}", ".hide{\\44 ISPLAY:none}", ".hide{\\000064isplay:none}", ".hide{vis\\69 bility:collapse}",
      ".hide{d\\\nisplay:none}", ".hide{d\\\r\nisplay:none}", ".hide{display:no\\\fne}", ".hide{display/**/:none}", ".hide{display:/* ;}{ */none}", ".hide{/*display:block;*/display:none}",
      ".hide{color:red;/* } */DISPLAY:NONE}", ".hide{display:none/*", ".hide{/**/visibility/**/:/**/hidden/**/!important}", ".hide{display:n\\6fne}", ".hide{display:none\\",
    ],
    shows: [
      ".hide{dis/**/play:none}", ".hide{display\\:none}", ".hide{display:none\\;}", ".hide{-display:none}", ".hide{--display:none}", ".hide{/*display:none*/}", ".hide{x:display:none}",
      ".hide{display-x:none;transition:display 1s,visibility 1s}",
    ],
    unclear: [".hide{d\\69 splay:v\\61 r(--x)}", ".hide{visibility/**/:env(x)}"],
  });
});

test("nothing inside url() is CSS, and only a function named url is one", () => {
  verdicts({
    shows: [
      ".hide{background:url(a;display:none})}", ".hide{background:URL(a;display:none})}", ".hide{background:url( a\\);display:none )}", ".hide{background:url('a;display:none}')}", '.hide{background:url( "a);display:none}" )}',
      ".hide{background:foo-url(a;display:none)}", ".hide{background:foo-url(/*);display:none}*/)}", ".hide{background:\u00e9url(/*);display:none}*/)}", ".hide{background:u\\72l(a;display:none)}",
    ],
    hides: [
      ".hide{background:url(a\\)b);display:none}", ".hide{background:url( 'a)};b' );display:none}", ".hide{background:url(/*);display:none}", ".hide{background:URL(/*);display:none}", ".hide{background:x uRl(a'b);display:none}", ".hide{display:none;background:url(x}",
      ".hide{background:url(a)url(b);display:none}", "@import url(a;b{c);.hide{display:none}", ".hide{background:foo-url('a)};');display:none}", ".hide{background:curl;display:none}",
    ],
  });
});

test("nothing inside a string is CSS, and an unclosed string ends at its line", () => {
  verdicts({
    shows: [
      '.hide{content:"display:none"}', ".hide{content:';display:none;'}", '.hide{content:"}.hide{display:none}"}', '.hide{content:"\\"};display:none"}', ".hide{content:'\\';display:none'}", '[class="hi{de"]{display:none}',
      '.hide{content:"a\\\n;display:none"}', '.hide{display:"none"}', '.x{content:"}.hide{display:none}',
    ],
    hides: [
      '.hide{content:"a\\"};{";display:none}', '.hide{content:"\\\\";display:none}', ".hide{content:'\\\\\\'}';display:none}", '.hide{content:"it\'s};";display:none}', ".hide{content:'a\\\nb};';display:none}",
      ...["\n", "\r", "\r\n", "\f"].flatMap(line => [".hide{content:\"};" + line + ";display:none}", ".x{content:'{" + line + "}.hide{display:none}"]),
      '.hide{display:none}.x{content:"}', '[class="h\\69 de"]{display:none}', "[class='hide']{display:none}",
    ],
  });
});

test("HTML comment and CDATA delimiters around CSS are skipped", () => {
  const wrapped = css => [["<!--", "-->"], ["<![CDATA[", "]]>"], ["/*<![CDATA[*/", "/*]]>*/"], ["<!--/*--><![CDATA[/*><!--*/", "/*]]>*/-->"]].map(([before, after]) => before + css + after);
  verdicts({
    hides: [
      ...wrapped(".hide{display:none}"), ...wrapped("\n.x{content:'}'}.h\\69 de{display:none}\n"), ...wrapped('@charset "x";.hide{background:url(a});display:none}'),
      ".x{color:red}-->.hide{display:none}", ".x{color:red}]]>.hide{display:none}", '.x{content:"<!--"}.hide{display:none}', ".x{content:'<![CDATA[{'}.hide{display:none}",
    ],
    shows: [...wrapped(".hide{color:red}"), ...wrapped(".x{content:'}.hide{display:none}'}"), ".hide{content:'-->;display:none;<!--'}"],
  });
});

test("nested rules know their parents, however little the parents do themselves", () => {
  verdicts({
    unclear: [
      ".page{color:red;& .hide{display:none}}", ".a{.b{.hide{display:none}}}", ".hide{&#f{display:none}}", ".hide{&{&{&{display:none}}}}", ".hide{color:red;& .q{color:red}&{display:none}}",
      ".hide{@media screen{display:none}}", ".a{@media screen{.hide{display:none}}}", ".hide{@supports (display:grid){@layer x{display:none}}}", "@supports (display:grid){@layer x{.hide{display:none}}}",
      "@media screen{@media (width>1px){.hide{display:none}}}", ".x .y,.hide:hover{.q{color:red}display:none}", ".hide,.other{&{display:none}}",
    ],
    hides: [
      ".hide{.q{color:red}display:none}", ".hide{@media print{color:red}display:none}", ".hide{display:none;.q{color:red}}", "@media screen{@media all{.hide{display:none}}}", ".x{.y{.z{color:red}}}.hide{display:none}",
    ],
    shows: [
      ".other{&{display:none}}", ".other{&{&{display:none}}}", ".hide{& .q{display:none}}", ".other{@media screen{display:none}}", ".other{@supports (display:grid){@layer x{display:none}}}", ".hide::before{&{display:none}}",
      ".hide::before{@media screen{display:none}}", ".hide::before{.q{color:red}display:none}", ".hide{.other{display:none}}", ".other{&.hide{display:none}}",
      // "&" still means .other after something else was nested in the block.
      ".other{&{.q{color:red}display:none}}", ".other{&{@media screen{display:none}}}", ".other{&.hide{@media screen{.q{color:red}}display:none}}",
    ],
  });
});

test("at-rules in a style rule act on its selectors, and rules in them on its &", () => {
  const hidden = ".hide{display:none}";
  verdicts({
    unclear: [
      ".hide{@media screen{@supports (a:b){display:none}}}", ".hide{@media screen{@layer x{color:red}display:none}}", ".hide{@media screen{&#f{display:none}}}", ".hide{@media screen{@supports (a:b){&{@layer x{display:none}}}}}",
      "@media screen{.hide{@supports (a:b){&{display:none}}}}", ".hide{@media screen{display:block}@media screen{display:none}}", ".hide{@media print{&{color:red}}@media screen{&{display:none}}}",
    ],
    shows: [
      ".other{@media screen{&{display:none}}}", ".other{@media screen{&.hide{display:none}}}", ".hide{@media print{&{display:none}}}", ".hide{--custom:{&{display:none}}}", ".hide{@media screen{&{@media print{display:none}}}}",
      ".hide{@media screen{display:block}}", ".hide{@media screen{&{display:block}}}",
    ],
    // What can only reveal changes nothing.
    hides: [".hide{@media screen{display:block}}", ".hide{@supports (a:b){&{display:block}}}", ".hide{@media screen{@layer x{visibility:visible}}}"].map(css => hidden + css),
  });
});

test("rules nested side by side share their parent, which keeps its own declarations", () => {
  verdicts({
    unclear: [".hide{&:hover{display:none}&:focus{display:none}}", ".other,.hide{&.x{display:none}&#f{display:none}}", ".hide{&:hover{display:none}display:block}", ".hide{display:block;&:hover{display:none}}"],
    shows: [
      ".other{&:hover{display:none}&:focus{display:none}}", ".other{&:hover{display:none}&.hide{display:none}}", ".hide{&.x{display:none}&.y{display:none}}",
      // The parent is still sure to match, and so still reveals the form.
      ".hide{display:none}.hide{&.x{display:none}display:block}", ".hide{display:none}.hide{&.x{display:none}&.y{color:red}display:block}",
    ],
    hides: [".hide{&:hover{display:block}display:none}", ".hide{&.x{display:none}&.y{display:none}display:none}", ".hide{display:block}.hide{&.x{display:none}display:none}"],
  });
});

test("an & with nothing to stand for matches nothing, and an escaped or quoted one is no &", () => {
  verdicts({
    shows: [
      "::before{&.hide{display:none}}", "::before{&{&.hide{display:none}}}", "::before{:is(&).hide{display:none}}", "::before{@media screen{&.hide{display:none}}}", ".hide::before,.hide::after{&{display:none}}",
      ".hide{\\&{display:none}}", '.hide{[class="&"]{display:none}}',
    ],
    unclear: ["::before,.hide{&{display:none}}", "::before{.hide{display:none}}", "::before{:is(&,.hide){display:none}}"],
  });
});

test("brackets hold everything up to their own end", () => {
  verdicts({
    shows: [
      ".hide{grid-area:[a;display:none;b]}", ".hide{width:calc(1;display:none;2)}", ".hide{--x:[(];display:none;)]}", ".hide{--x:({;display:none;})}", ".hide{--x:[}.hide{display:none}]}", ".hide{width:calc(1;display:none}",
      ".hide:is([a=x;y{display:none}z]){color:red}",
    ],
    hides: [".hide{grid-area:[a;b];display:none}", ".hide{width:calc((1) + [2]);display:none}", ".hide{--x:({;});display:none}", ".hide{width:];display:none}", "@media screen{.x[a={}]{color:red}.hide{display:none}}"],
  });
});

test("blocks that are no style rules are skipped with everything in them", () => {
  verdicts({
    shows: [
      "@keyframes k{from{display:none}.hide{display:none}}", "@-webkit-keyframes k{0%{visibility:hidden}}", "@media print{.page{.hide{display:none}}}", "@media print{@media screen{.hide{display:none}}}", ".hide{@media print{display:none}}",
      ".hide{--custom:{display:none}}", ".hide{--custom:{.hide{display:none}}}", "--custom:{.hide{display:none}}", "@font-face{display:none}", ".hide{@starting-style{display:none}}", "@page{.hide{display:none}}",
    ],
    hides: ["@keyframes k{from{display:none}}.hide{display:none}", ".hide{--custom:{display:block};display:none}", "@media print{.hide{display:block}}.hide{display:none}", ".hide{@media print{display:block}display:none}"],
  });
});

test("a rule that might apply can hide a form, but not reveal it", () => {
  const hidden = ".hide{display:none}";
  verdicts({
    hides: [
      "@media (width>9px){.hide{display:block}}", ".page .hide{display:block}", ".hide:hover{display:block}", ".hide,.hide:hover{display:block}", ".hide{&{display:block}}", ".hide{@media screen{display:block}}", "@layer x{#f{display:block}}",
      ".hide,{display:block}", "} .hide{display:block}", "@media (width>9px){.hide{.q{color:red}display:block}}",
    ].map(css => hidden + css),
    shows: [".hide{display:block}", ".hide,.other{display:block}", "@media screen{.hide{display:block}}", ".hide{.q{color:red}display:block}"].map(css => hidden + css),
    unclear: ["@media (width>9px){.hide{display:block;visibility:hidden}}", ".page .hide{visibility:visible;display:none}"],
  });
});

test("empty selectors and stray syntax", () => {
  verdicts({
    shows: ["{display:none}", ".hide{color:red}{display:none}", ",{display:none}", ".hide>{display:none}", "{{display:none}}", "display:none", "display:none;", ".hide{display:none)}"],
    // The syntax error costs only the rule after it.
    unclear: [".hide,{display:none}", "}.hide{display:none}", "color:red;.hide{display:none}", ";.hide{display:none}", "}@media screen{.hide{display:none}}"],
    hides: ["}.x{color:red}.hide{display:none}", "color:red;.x{}.hide{display:none}", "@import 'x';.hide{display:none}", ".hide{;;display:none}", ".hide{(;)display:none;display:none}"],
  });
});

test("work limits count the same rules, whether or not their selectors had to be read", () => {
  const none = { actions: [], rejected: [], reason: "too_many_css_rules" };
  const times = (css, n = 20_001) => extract(styled(css.repeat(n)));
  // Rules that hide or surely show something count, also those that match no element.
  for (const css of ["::before{display:none}", "{display:none}", ".z{display:none}", ".z .y{display:none}", ".z{display:block}", ".z{display:var(--x)}", ".z{&{display:none}}", "@media (width>9px){.z{display:none}}"]) {
    assert.equal(times(css, 20_000).actions.length, 1, css);
    assert.deepEqual(times(css), none, css);
  }
  // The others never did.
  for (const css of [".z{color:red}", ".z{}", ".z::before{display:block}", ".z .y{display:block}", "@media (width>9px){.z{display:block}}", "@media print{.z{display:none}}", "@keyframes k{from{display:none}}"]) {
    assert.equal(times(css).actions.length, 1, css);
  }
  // The limit is about the page: a form that could never be an action is no way around it.
  const page = (css, attrs) => `<style>${css}</style>${form("<input name=q>", attrs)}`;
  for (const [attrs, reason] of [["", "missing_action"], ['method=post action="/go"', "unsupported_method"], ['action="/go" hidden', "form_hidden"]]) {
    assert.deepEqual(extract(page(".z{display:none}".repeat(20_001), attrs)), none, attrs);
    rejects(page(".z{color:red}".repeat(20_001), attrs), reason);
  }

  const elements = '<div class="c0"></div>'.repeat(1_000);
  const compound = Array.from({ length: 1_500 }, (_, k) => ".c" + k).join("");
  for (const css of [compound + "{display:none}", compound + "{color:red;&{display:none}}", compound + "{@media screen{display:none}}"]) {
    for (const attrs of ['action="/go"', ""]) assert.deepEqual(extract(elements + page(css, attrs)), none, attrs);
  }
  assert.equal(extract(elements + page(compound + "{color:red}", 'action="/go"')).actions.length, 1);
  rejects(elements + page(compound + "{color:red}", ""), "missing_action");
});

test("selectors nested too deeply to follow might match anything", () => {
  const nested = n => ".other{" + "&{".repeat(n) + "display:none" + "}".repeat(n + 1);
  const listed = n => ":is(".repeat(n) + ".other" + ")".repeat(n) + "{display:none}";
  verdicts({ shows: [nested(1), nested(14), listed(1), listed(15)], unclear: [nested(15), nested(16), nested(100), listed(16), listed(100)] });
  // The same with the last rule at a given depth, where :is() is one level more.
  const last = (selector, depth, outer = ".other") => outer + "{" + "&{".repeat(depth - 2) + selector + "{display:none}" + "}".repeat(depth - 1);
  verdicts({
    shows: [last("&", 14), last("&", 15), last(":is(&.hide)", 13), last(":is(&.hide)", 14), last("&", 15, "::before"), last(":is(&.hide)", 14, "::before")],
    unclear: [last("&", 16), last("&", 17), last(":is(&.hide)", 15), last(":is(&.hide)", 16), last("&", 16, "::before"), last("&", 15, ".hide"), last(":is(&.hide)", 14, ".hide")],
  });
});

test("thousands of nested blocks are read without recursion", () => {
  const nested = (open, inside, n = 5_000) => open.repeat(n) + inside + "}".repeat(n);
  verdicts({
    unclear: [
      nested("&{", "display:none"), nested(".hide{", "display:none"), ".other{" + nested("&{", "display:none") + "}", ".hide{" + nested("@media screen{", "display:none") + "}", ".hide{" + nested("@media screen{", "&{display:none}") + "}",
      nested("@media (width>1px){", ".hide{display:none}"), nested("&{display:none;", ""), "&{".repeat(5_000) + "display:none",
    ],
    hides: [nested("@media screen{", ".hide{display:none}"), nested("&{", "color:red") + ".hide{display:none}"],
    shows: [
      nested(".a{", "display:none"), nested("&{", "color:red"), nested("&{", "display:block"), ".other{" + nested("@media screen{", "display:none") + "}", ".other{" + nested("@media screen{", "&.hide{display:none}") + "}",
      ".hide{" + nested("--x:{", "display:none") + "}",
    ],
  });
});

test("nested blocks that hide nothing stay much cheaper than parsing their selectors", () => {
  const cpuUs = run => {
    const before = process.cpuUsage();
    run();
    const used = process.cpuUsage(before);
    return used.user + used.system;
  };
  const list = Array.from({ length: 60 }, () => '[data-a="b"]').join();
  const page = css => styled(css.repeat(400));
  const flat = page(list + "{color:red}&:hover{color:red}");
  const eager = page(list + "{display:block}");
  assert.equal(extract(flat).actions.length, 1);
  assert.equal(extract(eager).actions.length, 1);
  for (const inside of ["&:hover{color:red}", "@media screen{color:red}", "@media print{display:none}", "--custom:{display:none}", "@media screen{&:hover{color:red}}"]) {
    const nested = page(list + "{color:red;" + inside + "}");
    assert.equal(extract(nested).actions.length, 1);
    let bestVsFlat = Infinity;
    let bestVsEager = Infinity;
    for (let i = 0; i < 5; i++) {
      const f = cpuUs(() => extract(flat));
      const n = cpuUs(() => extract(nested));
      const e = cpuUs(() => extract(eager));
      bestVsFlat = Math.min(bestVsFlat, n / Math.max(1, f));
      bestVsEager = Math.min(bestVsEager, n / Math.max(1, e));
    }
    assert.ok(bestVsFlat < 2.5, `${inside}: nested/flat CPU ratio ${bestVsFlat.toFixed(2)}`);
    assert.ok(bestVsEager < 0.35, `${inside}: nested/eager CPU ratio ${bestVsEager.toFixed(2)}`);
  }
});

// ---------------------------------------------------------------------------
// Character references

test("attribute references are decoded as browsers do", () => {
  for (const [raw, attribute, text = attribute] of [
    ["t&#111ken", "token"], ["t&#x6fken", "token"], ["t&#X6F;ken", "token"], ["&#150", "\u2013"], ["&#0;&#xD800;&#x110000;&#99999999999", "\ufffd".repeat(4)], ["&#; &#x; &", "&#; &#x; &"],
    ["a&amp", "a&"], ["?a=1&copy=2", "?a=1&copy=2", "?a=1\u00a9=2"], ["&copyx", "&copyx", "\u00a9x"], ["&notit;", "&notit;", "\u00acit;"], ["&amp;#111;", "&#111;"], ["&half &hellip", "&half &hellip"],
  ]) assert.deepEqual([decodeAttribute(raw), decodeText(raw)], [attribute, text], raw);
  assert.deepEqual(["&UnderBar;", "&amp;x;", "&x=1", "a"].map(hasUnknownReference), [true, false, false, false]);
});

test("references without a semicolon hide nothing", () => {
  for (const name of ["t&#111ken", "t&#x6fken", "t&#x6Fken", "&#99srf", "csrf&#95token"]) rejects(form(`<input type=hidden name="${name}" value=secret>`), "sensitive_input");
  rejects(form("<input type=p&#97ssword name=q>"), "sensitive_input");
  rejects(form("<input type=fil&#101 name=q>"), "file_input");
  rejects(form("<input name=q>", 'action="/go" method=p&#111st'), "unsupported_method");
  rejects(form("<input name=q>", 'action="java&#115cript:x"'), "unsafe_action_scheme");
  rejects(form("<input name=q>", 'action="/&#47other.example/"'), "cross_origin_action");
});

test("references this module cannot read reject the form", () => {
  for (const attrs of ['action="/a&UnderBar;b"', 'action="/go" method="&UnderBar;"', 'action="/go" enctype="&UnderBar;"', 'action="/go" id="&UnderBar;"']) {
    rejects(form("<input name=q>", attrs), "ambiguous_character_reference");
  }
  for (const attr of ["name", "type", "id", "form", "value", "formaction", "formmethod"]) rejects(form(`<input name=x><input ${attr}="csrf&UnderBar;tok">`), "ambiguous_character_reference");
  for (const option of ["<option value='&UnderBar;'>A", "<option>&UnderBar;"]) rejects(form(`<select name=s>${option}</select>`), "ambiguous_character_reference");
  rejects(`<base href="/&UnderBar;/">${form("<input name=q>", "action=go")}`, "ambiguous_character_reference");
  rejects(`<p id="&UnderBar;f"></p><form id=f action="/go"><input name=q></form><button form=f>Go</button>`, "ambiguous_form_ownership");
  assert.equal(only(form("<input name=q>", 'action="/go?a=1&b=2&amp;c;"')).endpoint, "https://aster.example/go");
  assert.deepEqual(values(fieldOf("<select name=s><option>a&#98c<option>x&ampy</select>")), ["abc", "x&y"]);
  assert.deepEqual(values(fieldOf("<select name=s><option>&nbsp;North&nbsp;</option><option>  South  </option></select>")), ["\u00a0North\u00a0", "South"]);
});

// ---------------------------------------------------------------------------
// Ownership across the whole document

test("an id on any element of the document can take the form's place", () => {
  const button = '<form id="f" action="/go"><input name="q"></form><button form="f">Go</button>';
  assert.equal(only(button).fields.length, 1);
  for (const other of [
    '<svg id="f"></svg>', '<svg><g id="f"/></svg>', '<math id="f"></math>', '<script id="f"></script>', '<script type="application/ld+json" id="f">{}</script>', '<style id="f"></style>', '<link id="f" rel=stylesheet href=/a.css>',
    '<noscript id="f"></noscript>', '<iframe id="f"></iframe>', '<object id="f"></object>', '<meta id="f">', '<datalist><option id="f"></datalist>', "<p id=&#102>x</p>", '<title id="f"></title>',
  ]) {
    rejects(other + button, "ambiguous_form_ownership");
    rejects(button + other, "ambiguous_form_ownership");
  }
  rejects(`<html id=f><body>${button}`, "ambiguous_form_ownership");
  rejects(`<template id=f></template>${button}`, "ambiguous_form_ownership");
  rejects(`${button}<template id=f></template>`, "ambiguous_form_ownership");
  for (const inert of ['<template><p id="f"></p><script id="f"></script><template id="f"></template></template>', '<x-y><template shadowrootmode=open><p id="f"></p><style id="f"></style><template id="f"></template></template></x-y>']) {
    assert.equal(only(inert + button).fields.length, 1, inert);
  }
});

// ---------------------------------------------------------------------------
// Native submission and required controls

test("control types match exactly, but for ASCII case", () => {
  const submit = html => `<form action="/go"><input name=q>${html}</form>`;
  for (const type of ["submit ", " submit", "\tsubmit", "image ", "\u017fubmit"]) rejects(submit(`<input type="${type}">`), "missing_native_submit");
  assert.equal(only(submit("<input type=SUBMIT>")).fields.length, 1);
  assert.equal(only(submit("<button type=bogus>Go</button>")).fields.length, 1, "an invalid button type is submit");
  for (const type of ["button", "RESET"]) rejects(submit(`<button type=${type}>Go</button>`), "missing_native_submit");
  for (const type of ["bogus", "'button '", "''"]) {
    for (const name of ["formaction=/x", "formmethod=post", "formenctype=text/plain", "formtarget=_blank"]) {
      rejects(submit(`<button>Go</button><button type=${type} ${name}>x</button>`), "unsupported_submitter_override");
    }
  }
  assert.equal(only(submit("<button>Go</button><button type=button formaction=/x>x</button>")).fields.length, 1);
});

test("controls in a <datalist> do not exist for the form", () => {
  rejects('<form action="/go"><input name=q list=l><datalist id=l><button>Go</button><input type=submit></datalist></form>', "missing_native_submit");
  const body = "<input name=q list=l><datalist id=l><option value=a>A</option><input name=z required><select name=s required><option>x</select></datalist>";
  assert.deepEqual(fieldsOf(body).map(f => f.name), ["q"]);
});

test("a required control nobody can satisfy rejects the form", () => {
  for (const control of [
    "<input type=checkbox name=a required hidden>", "<input type=radio name=a required hidden>", "<input name=a required hidden>", "<input required hidden>", "<textarea name=a required hidden></textarea>",
    "<select name=a required hidden><option value=''>Choose</select>", "<div style='display:none'><input type=checkbox name=a required></div>",
    "<input type=number name=n required hidden value=NaN>", "<input type=number name=n required hidden value=12px>", "<input type=date name=d required hidden value=not-a-date>",
    "<input type=date name=d required hidden value=2026-02-31>", "<input type=month name=m required hidden value=0000-12>", "<input type=week name=w required hidden value=2025-W53>",
    "<input type=week name=w required hidden value=0000-W01>", "<input type=email name=e required hidden value=not-an-email>", "<input type=url name=u required hidden value=not-a-url>",
    "<input name=a required hidden value=1 pattern='[a-z]+'>",
    "<input type=radio name=r value=a required disabled><input type=radio name=r value=b hidden>",
  ]) rejects(form(`<input name=q>${control}`), "required_field_hidden");
  assert.deepEqual(fieldsOf("<input type=number name=n hidden value=NaN><input type=month name=m hidden value=0000-12><input type=week name=w hidden value=2025-W53><input name=q>").map(f => f.name), ["q"], "invalid number/month/week values sanitize to empty");
  assert.deepEqual(fieldsOf("<input type=week name=w required hidden value=2026-W53>").map(f => [f.type, f.defaultValue]), [["hidden", "2026-W53"]]);
  assert.deepEqual(fieldsOf("<input type=week name=w required hidden value=2020-W53>").map(f => [f.type, f.defaultValue]), [["hidden", "2020-W53"]]);
  const radioReq = fieldOf("<input type=radio name=r value=a required disabled><input type=radio name=r value=b>");
  assert.equal(radioReq.required, true, "disabled required radio still makes its radio group required");
  assert.deepEqual(values(radioReq), ["b"]);
  for (const control of ["<input type=checkbox name=a required hidden checked value=1>", "<input name=a required hidden value=1>", "<input type=number name=a required hidden value=1>", "<input type=radio name=a hidden value=0 required><input type=radio name=a hidden value=1 checked>"]) {
    assert.deepEqual(fieldsOf(control).map(f => [f.type, f.defaultValue]), [["hidden", "1"]], control);
  }
  for (const options of ["", "<option disabled>a", "<optgroup disabled><option>a</optgroup>", "<option value=''>Choose<option disabled>a", "<option hidden>a"]) {
    rejects(form(`<select name=s required>${options}</select>`), "required_field_unsatisfiable");
  }
  rejects(form("<input type=checkbox required> I agree"), "required_field_unnamed");
});

// ---------------------------------------------------------------------------
// Repeated controls and the query template

test("repeated controls keep how many there are and which are required", () => {
  const text = "<input name=n required>";
  const three = only(form(text.repeat(3)));
  assert.deepEqual([three.fields[0].count, three.fields[0].required], [3, true]);
  assert.match(renderActions([three]), /\| text, repeated 3 times \| yes \|/);
  assert.equal(compareActionContracts(three, only(form(text.repeat(2)))), "repeated_changed");
  rejects(form(`${text}<input name=n>`), "ambiguous_required");

  const box = (value, required = "") => `<input type=checkbox name=t value=${value} ${required}>`;
  rejects(form(box("a", "required") + box("b")), "ambiguous_required");
  rejects(form(box("a") + box("b", "required")), "ambiguous_required");
  assert.equal(compareActionContracts(only(form(box("a") + box("a"))), only(form(box("a") + box("a") + box("a")))), "values_changed");

  const same = '<input type=hidden name=h value="x y">';
  const hidden = only(form(same.repeat(3)));
  assert.equal(hidden.uriTemplate, "https://aster.example/go?h=x+y&h=x+y&h=x+y");
  assert.deepEqual(normalizeActionContract(hidden).fields[0].values, ["x y", "x y", "x y"]);
  assert.equal(compareActionContracts(hidden, only(form(same.repeat(2)))), "values_changed");
  const ordered = (...list) => only(form(list.map(v => `<input type=hidden name=h value=${v}>`).join("")));
  assert.equal(compareActionContracts(ordered(1, 2), ordered(2, 1)), "values_changed", "servers may read only the last one");
});

test("a query template that is missing, or says something else, is a different contract", () => {
  const action = only(form('<input name=q required><input type=hidden name=h value=1><input type=hidden name=h value=1><input type=checkbox name=t value=a><input type=checkbox name=t value=b>'));
  const markdown = renderActions([action]);
  const template = "Query template: `GET https://aster.example/go?q={q}&h=1&h=1{&t*}`";
  assert.ok(markdown.includes(`${template}\n\nLeave out unchecked checkboxes.\n`));
  assert.doesNotMatch(markdown, /^- /m);
  const compare = to => {
    const [read] = parseMarkdownActions(markdown.replace(template, to));
    return read ? compareActionContracts(action, read) : "unreadable";
  };
  assert.equal(compare(template), null);
  for (const to of [
    "", template.replace("GET", "POST"), template.replace("aster", "other"), template.replace("/go?", "/gone?"), template.replace("q={q}&", ""), template.replace("h=1&h=1", "h=1"), template.replace("h=1&h=1", "h=1&h=2"),
    template.replace("{q}", "{r}"), template.replace("{&t*}", ""), template.replace("{&t*}", "&t={t}"), template.replace("q={q}&h=1&h=1", "h=1&h=1&q={q}"), `${template.slice(0, -1)}&x=1\``, "Query template: none",
  ]) assert.equal(compare(to), "template_changed", to);
  assert.equal(compare(`${template}\n\n${template.replace("h=1", "h=2")}`), "unreadable", "two templates");
  const plain = only(form(""));
  assert.equal(compareActionContracts(plain, parseMarkdownActions(renderActions([plain]))[0]), null);
  const extra = renderActions([plain]).replace(/$/, "\n\nQuery template: `GET https://aster.example/go?x=1`");
  assert.equal(compareActionContracts(plain, parseMarkdownActions(extra)[0]), "template_changed");
});

test("long whitespace in an address and large style sheets take linear time", () => {
  const fastest = run => Math.min(...Array.from({ length: 5 }, () => {
    const started = process.cpuUsage();
    run();
    return cpuMsSince(started);
  }));
  const spaces = " ".repeat(25_000);
  const interior = form("<input name=q>", `action="/a${spaces}b"`);
  rejects(interior, "invalid_action");
  assert.ok(fastest(() => extract(interior)) < 5);
  assert.equal(only(form("<input name=q>", `action="${spaces}/go${spaces}"`)).endpoint, "https://aster.example/go");

  const fill = s => s.repeat(Math.floor(400_000 / s.length));
  const started = process.cpuUsage();
  for (const css of [fill("/*"), fill('"a'), fill("\\"), fill("{"), fill("a{"), fill("&,&{"), fill(":is("), fill(".a "), fill(";"), fill("url("), fill("[class*=x]{display:none}")]) {
    extract(`<style>${css}</style><div class="${"y ".repeat(50_000)}">${form("<input name=q>")}`);
    extract(`<div style="${css.replaceAll('"', "'")}">${form("<input name=q>")}`);
  }
  assert.ok(cpuMsSince(started) < 10_000);
  assert.equal(extract(`${styled("[class*=x]{display:none}".repeat(20_001))}`).reason, "too_many_css_rules");

  // Repeated class conditions on many matching elements stay linear (deduplicated) and distinct huge lists trip the step budget quickly.
  const dupStart = process.cpuUsage();
  const dupRes = extract(`<style>${".a".repeat(8_000)}{display:none}</style>${'<div class="a"></div>'.repeat(8_000)}${form("<input name=q>")}`);
  assert.ok(cpuMsSince(dupStart) < 500, "repeated .a selector stays fast");
  assert.equal(dupRes.actions.length, 1);

  const distinctClasses = Array.from({ length: 1_500 }, (_, k) => `.c${k}`).join("");
  const distinctHtml = `<style>${distinctClasses}{display:none}</style>${'<div class="c0"></div>'.repeat(1_000)}${form("<input name=q>")}`;
  const distinctStart = process.cpuUsage();
  const distinctRes = extract(distinctHtml);
  assert.ok(cpuMsSince(distinctStart) < 500, "distinct large selector hits budget quickly");
  assert.equal(distinctRes.reason, "too_many_css_rules");
});

test("many rules that read one long attribute take linear time", () => {
  const started = process.cpuUsage();
  const long = "Ab".repeat(250_000);
  const read = (css, attrs) => extract(`<style>${css}</style>${form("<input name=q>", `action="/go" ${attrs}`)}`).reason;
  read("[data-x]{display:none}".repeat(19_000), `data-x="${"&amp;".repeat(100_000)}&foo;"`);
  read(":is(#a){display:none}".repeat(19_000), `id="${long}"`);
  // Reading the value costs steps, so that a limit stops it.
  assert.equal(read("[data-x*=zz]{display:none}".repeat(19_000), `data-x="${long}"`), "too_many_css_rules");
  assert.equal(read("[data-x~=zz]{display:none}".repeat(19_000), `data-x="${"b ".repeat(250_000)}"`), "too_many_css_rules");
  assert.ok(process.cpuUsage(started).user < 8_000_000);
});

test("selectors are limited for the whole page", () => {
  const list = n => `${"b,".repeat(n - 1)}b{display:none}`;
  const reason = css => extract(`<style>${css}</style>${form("<input name=q>")}`).reason;
  assert.equal(reason(list(50_000)), "ok");
  assert.equal(reason(list(50_001)), "too_many_css_rules");
  assert.equal(reason(list(30_000) + list(30_000)), "too_many_css_rules");
});
