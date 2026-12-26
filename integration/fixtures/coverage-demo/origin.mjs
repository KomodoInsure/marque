// Fictional data for an in-memory test. No insurance system is connected.
import { readFileSync } from "node:fs";
const html = readFileSync(new URL("coverage.html", import.meta.url), "utf8");

export default function origin(request, { record }) {
  const { pathname, searchParams, search } = new URL(request.url);
  if (request.method !== "GET") {
    record("submitted");
    return new Response(null, { status: 405 });
  }
  if (pathname === "/coverage" && !search) {
    record("coverage_read");
    return new Response(html, { headers: { "content-type": "text/html", "cache-control": "public" } });
  }
  if (pathname === "/public/find-coverage" && searchParams.size === 1) {
    const limit = searchParams.get("limit");
    if (limit === "1000000") return Response.json({ annualEstimateUsd: [900, 1300] });
    if (limit === "2000000") {
      record("estimate_checked");
      return Response.json({ annualEstimateUsd: [1800, 2400] });
    }
  }
  return new Response(null, { status: 404 });
}
