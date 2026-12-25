# Red team

Hostile input for Marque's parser, routing and speed. It needs only Node, sends nothing over the network, and is not part of a release.

```sh
node examples/red-team/run.mjs
node examples/red-team/run.mjs --seed 7 --browser "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

It exits with 1 if anything fails.

| Part | What must hold |
| --- | --- |
| [`parser.mjs`](parser.mjs) | In every listed attack, text does not turn into markup when the node next to it is removed. Extra `<base>` tags and hidden, inert or commented-out forms do not change the native form actions |
| [`routing.mjs`](routing.mjs) | On all four adapters, unusual paths, queries, headers, methods and `Accept` values get the origin's own response. No cache that ignores `Vary` ends up with a reader's page. Analytics events hold no request, origin or error text. The CloudFront Function reads `Accept` and `Cache-Control` as core does, for random values |
| [`perf.mjs`](perf.mjs) | No page of 1 MiB and no 64 KiB header takes over 2 seconds of CPU time |
| [`browser.mjs`](browser.mjs) | With `--browser` only: random pages give the same document before and after, with scripts on and off, apart from what Marque removes on purpose |

The browser part fails if a page gains a live element. Other differences are listed for you to look at. Three are known, and change no element:

- Spaces that a browser moves out of a broken `<table>`.
- Spaces after a removed node at the very start of a page. Browsers skip spaces there, so once the node is gone, they are too.
- A line break that directly follows a comment, script or style at the very start of a `<pre>` or `<listing>`. Browsers skip a line break right after those start tags, so once the node is gone, the block loses one empty first line. The random pages do not cover this one.

## Reading the times

The 2 second limit catches quadratic work, not slow pages. It is far above the 10 ms of CPU time that a free Cloudflare Worker gets, and most of these 1 MiB pages take longer than 10 ms. Lower `maxBytes` if you have a tight CPU limit.

## Adding a case

Add an attack to `ATTACKS`, a request to `MUST_GET_ORIGINAL`, or a page to `CASES`. If it finds a bug, write a small test for it in `core/` or `adapters/` too: `npm test` does not run this directory.
