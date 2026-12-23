// Output for `marque check`: a human summary and a JSON report.
//
// Both are built only from the report object assembled in check.mjs, which
// never holds raw HTML, full URLs, headers, cookies or upstream error text.
// Every string is still sanitized here (C0/C1 controls and ANSI escapes
// stripped, length capped) because assertion targets and findings can echo
// operator input or page-derived names.

// ANSI CSI / OSC / single-character escapes, then any remaining C0, DEL, C1.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const MAX_STRING = 600;
const MAX_LISTED_SCRIPTS = 8;

/** Strip ANSI escapes and control characters; collapse newlines/tabs; cap length. */
export function sanitize(value, max = MAX_STRING) {
  if (value === null || value === undefined) return value;
  let s = String(value).replace(ANSI, "").replace(CONTROL, "").replace(/[\t\n]+/g, " ");
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  return s;
}

/** Deep-sanitize every string in a JSON-able value. */
export function sanitizeDeep(value) {
  if (typeof value === "string") return sanitize(value);
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[sanitize(k, 80)] = sanitizeDeep(v);
    return out;
  }
  return value;
}

export function formatJson(report) {
  return `${JSON.stringify(sanitizeDeep(report), null, 2)}\n`;
}

const fmtInt = n => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : "n/a");

function decisionLine(d) {
  if (!d) return "not reached";
  const parts = [`${sanitize(d.outcome)} (${sanitize(d.reason)})`];
  if (d.bytesBefore !== null && d.bytesAfter !== null && d.bytesBefore !== undefined && d.bytesAfter !== undefined) {
    parts.push(
      `${fmtInt(d.bytesBefore)} -> ${fmtInt(d.bytesAfter)} bytes` +
        (d.bytesSaved !== null ? `, saved ${fmtInt(d.bytesSaved)} (${d.percentSaved}%)` : ""),
    );
  } else if (d.bytesBefore !== null && d.bytesBefore !== undefined) {
    parts.push(`${fmtInt(d.bytesBefore)} bytes in`);
  }
  return parts.join(", ");
}

function count(v) {
  if (Array.isArray(v)) return v.length;
  if (typeof v === "number") return v;
  return 0;
}

/** Human-readable summary. Plain ASCII markers so it survives any terminal. */
export function formatHuman(report) {
  const r = report;
  const lines = [];
  lines.push(`marque check: ${String(r.verdict).toUpperCase()} (exit ${r.exitCode})`);
  const target = r.target?.path ? `${r.target.type} ${sanitize(r.target.path)}` : r.target?.type ?? "unknown";
  lines.push(`  target      ${target}`);
  lines.push(`  mode        ${r.mode}${r.simulated ? ` (simulated: ${sanitize((r.simulatedHeaders ?? []).join(", ") || "yes")})` : ""}`);
  if (r.error) lines.push(`  error       ${sanitize(r.error.code)}: ${sanitize(r.error.message)}`);
  lines.push(`  decision    ${decisionLine(r.decision)}`);

  if (Array.isArray(r.assertions) && r.assertions.length) {
    const evaluated = r.assertions.filter(a => a.ok !== null);
    const passed = evaluated.filter(a => a.ok).length;
    lines.push(
      `  assertions  ${evaluated.length ? `${passed}/${evaluated.length} passed` : "not evaluated (no rewrite)"}`,
    );
    for (const a of r.assertions) {
      const mark = a.ok === true ? "ok  " : a.ok === false ? "FAIL" : "--  ";
      const reason = a.reason ? ` - ${sanitize(a.reason)}` : "";
      lines.push(`    ${mark} ${sanitize(a.kind)} ${JSON.stringify(sanitize(a.target, 120))}${reason}`);
    }
  }

  if (Array.isArray(r.findings) && r.findings.length) {
    lines.push("  findings");
    for (const f of r.findings) {
      lines.push(`    [${sanitize(f.severity)}] ${sanitize(f.code)}: ${sanitize(f.message)}`);
    }
  }

  if (r.actions) {
    const a = r.actions;
    lines.push(
      `  actions     forms ${count(a.forms)}, tools ${count(a.declarativeTools)}, links ${fmtInt(a.linksCount)}, ` +
        `canonical ${a.hasCanonical ? "yes" : "no"}, json-ld ${fmtInt(a.jsonLdCount)}, ` +
        `agent-search meta ${a.hasAgentSearchMeta ? "yes" : "no"}`,
    );
  }
  if (r.removedAssets) {
    const x = r.removedAssets;
    const inlineStyleAttrs = count(x.inlineStyleAttrsCount);
    lines.push(
      `  removed     scripts ${count(x.scripts)}, style blocks ${fmtInt(x.stylesCount)}` +
        (inlineStyleAttrs > 0 ? `, style attributes ${fmtInt(inlineStyleAttrs)}` : "") +
        `, stylesheet links ${count(x.stylesheetLinks)}, preload links ${fmtInt(x.preloadLinksCount)}`,
    );
    if (Array.isArray(x.scripts) && x.scripts.length > 0) {
      const shown = x.scripts.slice(0, MAX_LISTED_SCRIPTS).map(label => sanitize(label, 80));
      const more = x.scripts.length - shown.length;
      lines.push(`    removed scripts: ${shown.join(", ")}${more > 0 ? `, ... (+${more} more)` : ""}`);
    }
  }
  if (r.stats && typeof r.stats.visibleCharsBefore === "number") {
    lines.push(`  visible     ${fmtInt(r.stats.visibleCharsBefore)} -> ${fmtInt(r.stats.visibleCharsAfter)} chars`);
  }
  if (r.preview) lines.push(`  preview     ${sanitize(r.preview)}`);
  lines.push(`next: ${sanitize(r.nextAction, 600)}`);
  return `${lines.join("\n")}\n`;
}
