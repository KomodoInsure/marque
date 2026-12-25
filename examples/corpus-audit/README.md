# Corpus audit

Twenty pages written by hand after the HTML that common stacks send: Next.js,
Framer, Webflow, Shopify, Docusaurus, Mintlify, Astro Starlight and Hugo, plus
some edge cases. The companies are fictional. The audit runs every page through
`optimize`, `htmlToMarkdown`, `extractActions` and `marque check` with and
without `--markdown`, and compares the results with what the page says to expect.

```sh
node examples/corpus-audit/run.mjs                          # the report
node examples/corpus-audit/run.mjs --json
node examples/corpus-audit/run.mjs --page framer-pricing --show   # with its Markdown
```

It needs Node 22 or later, no packages and no network. It exits with 1 when a
page differs from its expectations, and with 2 for bad arguments. `npm test`
does not run it.

The byte savings are not a benchmark. Scripts, styles and framework payloads in
these pages are generated filler ([weight.mjs](pages/weight.mjs)), so the
percentages mostly show how much filler there is. Measure your own pages with
`marque check`.

## Add a page

Add an object to a file in [pages/](pages/). [index.mjs](pages/index.mjs) lists
its fields. Keep to these rules:

- Copy the structure of real markup, not its text, names or assets.
- List every price, limit and condition a reader needs in `facts`.
- Put known losses in `gaps` with the reason. The audit fails when a gap closes,
  so that it is moved to `facts`.
- List a review finding in `findings` only if a person should look at the page
  because of it. Any other finding counts as a problem.
- Fix a bug with a regression test in `core/` or `integration/`. The corpus is
  not part of a source release, so tests must not import it.
