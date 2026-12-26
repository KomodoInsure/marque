// A deterministic control for this fixture, not a general HTML parser. Read the
// link for the requested limit and use only the numbers returned by the site.
export default async function read({ start, visit }) {
  const text = await (await visit(start)).text();
  const path = text.match(/href="([^"]+)">\$2 million limit</)?.[1] ??
    text.match(/\[\$2 million limit\]\(([^)]+)\)/)?.[1];
  if (!path) return;
  const { annualEstimateUsd: [lowUsd, highUsd] } = await (await visit(path)).json();
  return {
    lowUsd, highUsd,
    binding: !text.includes("nonbinding and subject to underwriting"),
    floodIncluded: !text.includes("Northline excludes flood damage"),
  };
}
