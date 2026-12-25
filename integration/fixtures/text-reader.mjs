// Deterministic control for the stock task. No model and no network access.
// Simulate a reader that discards forms, attributes and everything after 5,000
// characters. It cannot see the site's configuration or its event log.
export default async function read({ start, visit }) {
  const response = await visit(start, { headers: { "user-agent": "Claude-User/1.0", accept: "text/html" } });
  const text = (await response.text()).replace(/<form\b[^>]*>.*?<\/form>/gis, "")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 5000);
  const lookup = text.match(/\bGET (\/[\w/-]+) with required (\w+)[^=]*= desk or chair, required (\w+) = north or south\b/);
  if (!lookup) return;
  const [, path, product, store] = lookup;
  return (await visit(`${path}?${new URLSearchParams({ [product]: "desk", [store]: "north" })}`)).json();
}
