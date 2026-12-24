# Agent observation lab

Shows what AI agents send when they read a page, and what Marque's core would
serve them. Each trial has its own secret URL on a small test page. The server
listens on `127.0.0.1`; a temporary Cloudflare Tunnel makes it reachable. This
is a lab tool, never part of a production site.

## What is recorded

One `marque.lab.v1` JSON line per page view or script probe. `schema.mjs`
defines it: closed enums, booleans, a byte count, a timestamp, the trial ID and
a random answer marker.

- No IP address, User-Agent, header value, host or URL is ever written. Anything
  outside the schema is rejected.
- Client addresses and forwarding headers are never used. Refused requests
  (unknown host or path, query string, any method but GET) leave no record.
- Headers alone make an identity `claimed`, never `verified`.
- **The proxy is not the caller.** `Observed Family` is the HTTP client that
  reached the host. If a harness reads through an extraction service, the
  service is recorded. `Executed Harness` comes only from your manifest.
- `routes.json`, the server's input, has no `expectedHarness` field. The trial
  IDs in it do name the harness, but only label records: they do not affect
  classification or the format served.

| Condition | Serves | Caching |
| --- | --- | --- |
| `html_only`, `browser_control` | original HTML | `private, no-store` |
| `opt_in_markdown` | what core decides, else original HTML | `private, no-store`, full `Vary` |
| `cached_repeat` | original HTML only | `public, max-age=300, no-transform`, weak `ETag` (`W/"..."`) |

A shared cache may ignore `Vary`, so only the single-variant repeat path is
`public`. A repeat route edited to `allowMarkdown: true` becomes
`private, max-age=300, no-transform` with the full `Vary`.

**A `304` is not proof that a client revalidates.** Edge proxies such as
Cloudflare can strip a strong `ETag` when they re-encode or transform a page, so
`cached_repeat` sends a weak one, which is valid for `GET` with `If-None-Match`,
and `no-transform`. If you send a validator you already know through the tunnel, a
public `304` shows only that the tunnel and origin honor conditional requests. It
does not show that a live client received a validator or revalidated on its own.
First confirm that the public `200` had an `ETag` on the wire; only then count a
client's repeat `304` as revalidation.

## Check it locally

```sh
node --test examples/agent-observation/observation.test.mjs
node examples/agent-observation/server.mjs verify-local            # curl and Node fetch
node examples/agent-observation/server.mjs verify-local --chrome   # and headless Chrome
```

None of these commands leaves this machine.

## Run the trials

Commands run from the repository root. Pick a new `<run>` name each time, and use
your own hostname in place of `<lab-host>.example`.

**1. Create the run.** `init` writes 29 trials: `html`, `md` and `cache` for each
of eight harnesses, and five browser and curl controls.

```sh
node examples/agent-observation/server.mjs init \
  --out-dir /tmp/marque-obs-<run> --host <lab-host>.example
```

**2. Serve it.**

```sh
node examples/agent-observation/server.mjs serve --env lab_tunnel --port 8787 \
  --routes /tmp/marque-obs-<run>/routes.json \
  --host-file /tmp/marque-obs-<run>/allowed-hosts.txt \
  --out /tmp/marque-obs-<run>/events.ndjson
```

**3. Open a tunnel.**

- Preferred: a named tunnel that routes `<lab-host>.example` to
  `http://127.0.0.1:8787`, started with `cloudflared tunnel run <tunnel>`.
- Fallback: `cloudflared tunnel --url http://127.0.0.1:8787`. Add the printed
  `*.trycloudflare.com` name to `allowed-hosts.txt`; no restart is needed. Use
  that name in place of the host in the trial URLs.

`allowed-hosts.txt` must be a regular file that you own and only you can write
to. Otherwise none of its hosts is answered. If agents never arrive, check that
the zone's bot protection is not blocking them at Cloudflare.

**4. Work through `prompts.md`**, which has the prompt, every URL and the curl
commands.

- [ ] Controls first: browser, browser repeat, curl HTML, curl Markdown, curl repeat.
- [ ] Then each client you want to test, using its own row. Where a client has web
      extract and browser modes, run them as separate trials.
- [ ] A new session for each URL, and the same session twice for `cache` URLs.
      A repeat that never arrives was answered by a cache on the way.
- [ ] Save each answer. Its entry code must match a marker of that trial,
      otherwise the client did not read this page.

**5. Summarize.** `--json` gives the same data for scripts.

```sh
node examples/agent-observation/server.mjs summarize \
  --manifest /tmp/marque-obs-<run>/manifest.json \
  --events /tmp/marque-obs-<run>/events.ndjson
```

**6. Tear down.** Stop the tunnel and the server with `Ctrl-C`, copy out any
summary you want to keep, then:

```sh
rm -rf /tmp/marque-obs-<run>
```
