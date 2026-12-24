# Read-only actions in prebuilt and overlay builds

A page may offer a lookup that only works with JavaScript, such as a stock check. A reader that fetches the page's HTML cannot use it, and often cannot see it. `actions` lets you declare that lookup as a plain `GET` request. The build adds it to the page's compact HTML as a `<form method="get">`, and to its Markdown as an entry under `## Actions`.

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
node node_modules/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output \
  --paths /products --site-origin https://example.com --markdown --actions actions.json
```

For a folder of static files, call `buildNativeStaticOutput()` from `"marque/vercel/overlay"` in your build script.

**With the source checkout or source archive,** `prebuilt.mjs` also builds from a folder of static files. It is not in the npm package:

```sh
node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel --clean-urls \
  --paths /products --site-origin https://example.com --markdown --actions actions.json
```

In code, `overlayBuildOutput()` and `buildNativeStaticOutput()` from `"marque/vercel/overlay"`, and `buildStaticOutput()` from the source's `adapters/vercel/prebuilt.mjs`, take the same array as `actions`, or what core's `prepareActions()` returned:

```js
import { overlayBuildOutput } from "marque/vercel/overlay";

await overlayBuildOutput({
  outputDir: ".vercel/output", paths: ["/products"], siteOrigin: "https://example.com", markdown: true, actions,
});
```

`siteOrigin` is required with actions, with or without Markdown. It must be `https:`, or `http:` on `localhost`, `*.localhost`, `127.0.0.1` or `[::1]`.

The report and the summary's `actions` list each lookup. The overlay adds `endpointStatus`: `"function"` when the output has a function at that path, otherwise `"unverified"`. A summary without actions has no `actions` key.

**Previews name production.** Markdown and the report have the absolute endpoint on `siteOrigin`. A reader of a preview's Markdown therefore calls your production endpoint. Build the preview with its own origin to test the endpoint there. The form in the HTML has a root-relative address, so it stays on the preview.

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
- Analytics events have no new fields and never describe an action. The reported sizes include it.
