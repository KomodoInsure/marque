# Read-only actions in prebuilt and overlay builds

A page may offer a lookup that only works with JavaScript, such as a stock check. If the server also accepts a plain `GET`, describe it in `actions`. The build adds a form to compact HTML and spells out the address, fields and allowed values in the page text for clients that discard forms. The same lookup appears under `## Actions` in Markdown. Rebuild the site to update both versions.

Only readers that get a compact page see it. Your static files stay byte for byte as they are. The option is off by default, and with it off the build output does not change.

Declare only lookups that are public and change nothing. An agent may send the request without asking anyone. Marque does not call, proxy or check your endpoint.

## Declare a lookup

The file is a JSON array, and `[]` means no actions. You own and run the endpoint it names. The source checkout and source archive have an example in `examples/configured-actions/actions.json`, which is not in the npm package.

```json
[
  {
    "path": "/products",
    "title": "Check availability",
    "endpoint": "/api/availability",
    "fields": [
      {
        "name": "sku",
        "label": "Product",
        "type": "select",
        "required": true,
        "options": [
          { "value": "desk", "label": "Desk" },
          { "value": "chair", "label": "Chair" }
        ]
      },
      {
        "name": "store",
        "label": "Store",
        "type": "select",
        "required": true,
        "options": [
          { "value": "north", "label": "North" },
          { "value": "south", "label": "South" }
        ]
      }
    ]
  }
]
```

| Key | Meaning |
|---|---|
| `path` | The enrolled page, spelled exactly as in `--paths`, including any final slash. |
| `title` | Names the lookup. |
| `description` | Optional, one line. |
| `endpoint` | A path on the same site, starting with `/`, without a query. The fields become the query. |
| `fields` | At least one `select`, `number` or `checkbox`. Each has a `name`, a `label` and optionally `required`. |
| `submit` | Optional button text, `Submit` by default. |

A `select` takes `options` and `default`. A `number` takes `min`, `max`, `step` and `default`. A `checkbox` takes `value` and `checked`. Unknown keys are errors. Core sets the size limits, which include 255 characters for an `endpoint`, 20 fields for an action, 8 actions for a page and 64 in all.

## Build with it

**With the installed npm package,** add Marque to the output of `vercel build`:

```sh
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output \
  --paths /products --site-origin https://example.com --markdown --actions actions.json
```

For a folder of static files, call `buildNativeStaticOutput()` from `"@komodoinsure/marque/vercel/overlay"` in your build script.

**With the source checkout or source archive,** `prebuilt.mjs` also builds from a folder of static files. It is not in the npm package:

```sh
node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel --clean-urls \
  --paths /products --site-origin https://example.com --markdown --actions actions.json
```

In code, `overlayBuildOutput()` and `buildNativeStaticOutput()` from `"@komodoinsure/marque/vercel/overlay"`, and `buildStaticOutput()` from the source's `adapters/vercel/prebuilt.mjs`, take the same array as `actions`, or what core's `prepareActions()` returned:

```js
import { overlayBuildOutput } from "@komodoinsure/marque/vercel/overlay";

await overlayBuildOutput({
  outputDir: ".vercel/output", paths: ["/products"], siteOrigin: "https://example.com", markdown: true, actions,
});
```

`siteOrigin` is required with actions, with or without Markdown. It must be `https:`, or `http:` on `localhost`, `*.localhost`, `127.0.0.1` or `[::1]`.

The report and the summary's `actions` list each lookup. The overlay adds `endpointStatus`: `"function"` when the output has a function at that path, otherwise `"unverified"`. A summary without actions has no `actions` key.

**Previews name production.** Markdown and the report have the absolute endpoint on `siteOrigin`. A reader of a preview's Markdown therefore calls your production endpoint. Build the preview with its own origin to test the endpoint there. The form in the HTML has a root-relative address, so it stays on the preview.

## Count the pages served with it

Off by default. Give a lookup an alias, and turn on any kind of analytics:

```sh
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output \
  --paths /products --site-origin https://example.com --actions actions.json \
  --analytics-json --action-ids '{"/api/availability":"check_stock"}'
```

`--action-ids` takes a JSON object from endpoint paths to aliases, or a file that holds one. `prebuilt.mjs` has the same flag. In code, `overlayBuildOutput()`, `buildNativeStaticOutput()` and `buildStaticOutput()` take the object as `actionIds`.

Each time the function serves a page with that lookup, it adds one event after the usual one, to the same destination:

```json
{"schema":"marque.action.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"vercel","page":"/products","action":"check_stock","stage":"exposure","reader":"Claude-User","format":"html","outcome":null}
```

- **It counts pages, not calls.** `stage` is always `exposure`. Your site runs the endpoint, so it counts calls, results and conversions itself, for example with the [same schema](../../analytics/README.md#action-events). Nothing joins these counts to one another or to a person.
- **Only lookups that the build added count.** A page that keeps its own form for the endpoint adds nothing. Neither does an original page or an error.
- **Only the alias is sent,** never the endpoint, a URL, a parameter or a header. An alias is up to 64 lowercase letters, digits, `_` and `-`, starting with a letter.
- **`reader` is `null`** for a client that got Markdown through `--markdown-by-accept`. It is counted even without `--observe-agents`.
- **It never delays or changes a response.** The function hands a sink's pending work to `waitUntil`, as for the other events.
- **The function holds the map.** Its private `pages.js` has the endpoints that count, their aliases, and which page has which. None of it is served.
- **An invalid key or alias stops the build**, and so does a file that holds `null` or a list, also with `--off` or without analytics.
- **The report has a `counted` line** for each lookup with an alias that counts, and the summary has them as `actionIds`. A `not counted` line says why one does not: analytics is off, or no page was given that lookup. If none counts, the output is as it is without the flag.

Before you turn it on, check that your destination [takes these events](../../analytics/README.md#where-action-events-go). An older collector refuses them.

## What stops a build

A refused build writes nothing and leaves the previous output in place. These are checked before any page is built:

- An invalid file or value. `null`, `false` and `{}` are errors, not ways to say off.
- An action for a page that is not enrolled, or a missing or unsafe `siteOrigin`.
- An endpoint that is an enrolled page, that differs from one only by its final slash, or that the build's own unconditional redirects send to one. The lookup would only return the page.
- An endpoint under the function's own path, `/_marque_middleware` by default.
- A `Content-Security-Policy` for the page that has `form-action 'none'`, or `sandbox` without `allow-forms`. A narrower `form-action` list is not checked against your endpoint.

An endpoint that nothing in the output answers is not refused, because Vercel may add the function later. Test it yourself after you deploy.

The build also fails when a page cannot carry its action. It never serves a compact page that lost one. The message has a reason:

| Reason | What it means |
|---|---|
| `over_budget` | With the form, the compact page would not be smaller than the original. |
| `no_change` | The page has nothing to remove, so any form makes it larger. |
| `unsafe_document_base` | The page's `<base href>` would send the form somewhere else. |
| `unsafe_document_structure` | There is no safe place for a form, for example because another form is never closed. |
| `form_visibility_unclear` | The page already has a form for this endpoint, and its CSS might hide it (for example in a media query). |
| `field_dropped`, `values_changed` and similar | The page already has a form for this endpoint, and it differs from the action. |

Any other reason is core's own for a page it cannot optimize. Remove the action, or leave the page out of the enrolled paths.

A page that already has a form with the same endpoint and fields keeps its own form, and none is added.

## When only the Markdown cannot carry it

The page then has no Markdown, and the build goes on. Readers that ask for Markdown get the compact HTML, which has the action. With `--markdown-by-accept`, a client that is not a known reader gets the original page.

The report says why, and so does `markdownSkippedReason` on the page's entry in `enrolledSummary`. The usual one is `not_smaller`: the Markdown must be smaller than the compact HTML, and it names the endpoint twice.

`optimizeEnrolledHtml()` takes a converter as `htmlToMarkdown`, for tests. For a page with an action the converter also gets `path` and `actions`. Its Markdown is read back, and is left out if an action is missing or changed.

## Change or remove it

Actions are fixed when you build. Edit the file, rebuild and redeploy. To remove them, build without `--actions` or with `[]`.

`--off` removes Marque altogether, as without actions, and the overlay restores the original `config.json` byte for byte. An `--actions` file given with `--off` is still checked, so a broken one fails there too. Leave the flag out if you need to roll back past a broken file.

## What does not change

- Only the compact pages in the function change. `static/`, `config.json` and pages without an action are the same as without the option.
- A request to the endpoint never runs Marque's function.
- Response and agent events have no new fields and never describe an action. The reported sizes include it. Only [`--action-ids`](#count-the-pages-served-with-it) adds events, of a kind of their own.
