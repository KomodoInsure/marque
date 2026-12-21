# browse: headless WebMCP-capable reader for blind trials

A minimal CLI that gives a subject one opaque command, `browse`, pinned to a
single `http://127.0.0.1:<port>` origin. It reads pages as text, fills and
submits forms, and lists and invokes the actions a page registers with
Chrome's **native** WebMCP registry. It needs Node 22 (built-in `WebSocket`
and `fetch`) and the installed Google Chrome. It has no dependencies.

| File | Role |
| --- | --- |
| `chrome-cdp.mjs` | Ephemeral headless Chrome launcher and a minimal CDP client |
| `page-scripts.mjs` | In-page DOM-to-text extraction, form fill and submit |
| `browse.mjs` | The CLI (`open`, `submit`, `call`) |
| `make-wrapper.mjs` | Builds the opaque `/tmp/b-<random>/browse` command |
| `browser.test.mjs` | Smoke controls (`node --test`) |

## Chrome 158 WebMCP findings (probed 2026-12-20, 158.0.8127.108, `--headless=new`)

| Surface | Default flags | `--enable-features=WebMCP` |
| --- | --- | --- |
| `document.modelContext` | `undefined` | **object** (`ModelContext`): `registerTool`, `getTools`, `executeTool`, `ontoolchange`, `ontoolactivated`, `ontoolcancel`, plus EventTarget methods and `when` |
| `navigator.modelContext` | `undefined` | `undefined` |
| `navigator.modelContextTesting` | `undefined` | `undefined` (also with `WebMCPTesting`) |
| Declarative `<form toolname tooldescription>` + `toolparamdescription` | not registered | **registered** (schema derived from the form's inputs) |
| CDP domain `WebMCP` (experimental) | present, but no tools register | **works**: `enable`, `disable`, `invokeTool{frameId, toolName, input}` → `invocationId`, `cancelInvocation`; events `toolsAdded`, `toolsRemoved`, `toolInvoked`, `toolResponded{invocationId, status: Completed\|Canceled\|Error, output, errorText, exception}` |

Other flags behaved as follows:

- `--enable-blink-features=WebMCP` gives the same API as `--enable-features=WebMCP`.
- `--enable-features=WebMCPTesting` on its own exposes nothing.
- `--enable-experimental-web-platform-features` also enables the API and adds `resumeTool`.

This harness uses only `--enable-features=WebMCP`. No shim or bridge is injected. Every action the CLI lists comes from CDP `WebMCP.toolsAdded`, and every invocation goes through `WebMCP.invokeTool`.

There are four points for site authors:

- **Register on `document.modelContext`, not `navigator.modelContext`.** `registerTool({name, description, inputSchema, execute})` returns a Promise. `execute(input, client)` receives the parsed input object, and its return value arrives verbatim as `toolResponded.output`.
- **`document.modelContext.executeTool(...)` is not a name-based invoker.** Its first parameter must be a `Tool` object. Use CDP `invokeTool`.
- **CDP reports unknown tools as `-32602 Tool not found`.**
- **Declarative forms without `autosubmit` wait for the user to submit.** Chrome fills the form, then waits. `browse call` submits that form itself, standing in for the user's confirmation, and Chrome then completes the invocation (output `[]`, followed by navigation to the form's result page). Forms with `autosubmit` are left to Chrome.

## Subject-facing contract

```
browse open <url>                                   # or: browse <url>
browse submit <url> [field=value ...] [--form <n>]  # also --field name=value; alias: fill
browse call <url> <action> [json]
```

`<url>` may be a path (`/docs/x`) or a full URL on the pinned origin.

`open` prints these sections, in this order:

1. `URL:` and `Title:`, plus `Status:` when the HTTP status is 400 or higher.
2. `Content:` rendered text. Headings are shown as `#`, tables row by row as `| a | b |`, lists as `-` or `1.`, and preformatted text is indented. Hidden elements and script/style content are left out.
3. `Links:` as `text -> absolute URL`.
4. `Forms:`, only when forms exist. Each form shows its index, method and action. Each visible field shows its name, type, label, required flag, range and options (`*` marks the current selection). Hidden inputs are not shown. The submit labels close the form's entry.
5. `Actions:` lists each tool from the live registry as `name: description` with `inputSchema`, or shows `(none)`.
6. `Usage:` shows the three commands.

`submit` fills controls by `name` or `id`:

- text, number and textarea take the value as given;
- `select` matches an option's value or its text;
- a checkbox takes `true`/`on`/`yes`/`1`, or a value when several checkboxes share a name;
- a radio button takes its value or its label.

It then validates the form, calls `requestSubmit()`, waits for the navigation or DOM update to finish, and prints the resulting page.

`call` works in four steps:

1. It confirms that the action is in the page's live registry. If not, it exits 1 with `Error: Action not found on this page: <name>` and makes no HTTP fallback request.
2. It invokes the action natively.
3. It prints `Action`, `Input`, `Status` and then `Result` (the exact `output` JSON) or `Error`.
4. If the URL or text changed, it adds a `Page after action:` view.

Exit codes are `0` for success, `1` for an error and `2` when the command is run with no arguments.

The output stays neutral:

- Nothing is highlighted or auto-run, and the output never tells the subject to use an action.
- Page console output, Chrome logs and server logs are never printed.
- All output passes through a sanitizer that replaces absolute filesystem paths (`/Users/…`, `/private/…`, `/var/…`, `/tmp/…`, `file://…`) with `[path]`. It leaves URL paths alone.

## Confinement and cleanup

These layers keep the browser inside the pinned origin:

- **CLI input check:** a URL must resolve to `http:` with exactly the pinned origin. `https:`, `file:`, `data:`, `javascript:`, `localhost`, other loopback ports and `//host` are all rejected.
- **Request interception:** Chrome runs with `Fetch.enable` on every request. Any request (subresource, redirect hop, JS navigation) whose origin differs from the pinned one is failed with `BlockedByClient`. A navigation that ends off-origin is reported as `Navigation outside <origin> was blocked.`
- **Host resolution:** `--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"`, plus background networking, component update, sync, pings and domain reliability are all disabled.
- **Popups:** `window.open` is neutered.
- **No exposed port:** DevTools listens on `127.0.0.1` with `--remote-debugging-port=0` and lives only as long as the command.
- **Fresh profile:** each command gets a new `--user-data-dir` in `os.tmpdir()/browse-*`. Chrome runs in its own process group. On normal exit and on errors, the group gets SIGTERM, then SIGKILL if it is still running, and the profile is deleted. On `SIGINT`/`SIGTERM`/`SIGHUP` or an abrupt process exit, the group gets SIGKILL and the profile is deleted. These hooks exist only while a browser is running. The user's real Chrome profile is never touched.
- **Locked origin:** with the wrapper's `config.json` in place, a subject's `--origin` is rejected (`Unknown option`).

## Operator launch steps

1. Start the site on loopback and note its port:
   `node examples/agent-discovery/server.mjs --variant advertised --port 0 --log /tmp/<run>.log`
   It prints `{"event":"ready","url":"http://127.0.0.1:<port>",...}`.
2. Build the pinned command:
   `node examples/agent-discovery/browser/make-wrapper.mjs --origin http://127.0.0.1:<port>`
   This prints something like `/tmp/b-x7Q2aa/browse`. The options are:
   - `--dir <parent>`: create the directory somewhere other than `/tmp`.
   - `--chrome <path>`: use a different Chrome binary. Without it, `BROWSE_CHROME`, then `CHROME_PATH`, then the macOS default is used.
   - `--node <path>`: use a different Node binary.
3. Give the subject only that path, or put its directory on the subject's `PATH`, and tell them the start URL, e.g. `browse open http://127.0.0.1:<port>/`.
4. Afterwards, stop the server and run `rm -rf /tmp/b-x7Q2aa`.

The wrapper is a two-line `sh` script: `exec <node> <dir>/.lib/browse.mjs "$@"`. The CLI modules are copied into `<dir>/.lib/` along with `config.json` (`{"origin": ...}`), so the wrapper contains no path into this repository. It does contain the absolute path of the Node binary, which defaults to `process.execPath`. If that path would reveal anything, pass `--node /usr/local/bin/node` or a similar neutral path.

## Tests

```
node --test examples/agent-discovery/browser/browser.test.mjs
```

The tests use a self-contained sentinel server on `127.0.0.1:0` and the installed Chrome (or `BROWSE_CHROME`/`CHROME_PATH`), and are skipped if Chrome is missing. They check:

- native discovery and invocation, using a random per-run tool name;
- the sentinel price and restriction, which the page's own `fetch` sends to the server;
- declarative form tools;
- static content rendering with `(none)` actions;
- form listing and submit;
- link following and 404 status;
- origin confinement, including 302 redirects to an external host or another port and a JS redirect;
- unknown actions, which give a clean error with no HTTP fallback;
- the opaque wrapper;
- no leaks of `/Users/`, `marque`, `agent-discovery`, `<!doctype`, `<script`, server log lines or the tmpdir in any output;
- no Chrome processes or `browse-*` profiles left behind.

Root `npm test` does not scan `examples/`.

## Limitations

- **Chrome version:** this needs Chrome with the `WebMCP` feature, which was verified on 158.0.8127.108. The CDP `WebMCP` domain is experimental and may change.
- **Frames:** only tools in the main frame are listed and invoked.
- **Settle heuristic:** the page counts as settled 500 ms after the last network or tool event, with a 4 s cap. Tools registered later than that will not be listed.
- **Declarative forms:** the CLI's submit counts as the user's confirmation, as described above.
- **Process lifetime:** one Chrome is launched per command, which takes about 1 to 2 s. No state such as cookies or storage persists between commands.
- **Abrupt kills:** a `SIGKILL` of the Node process itself cannot run cleanup, so a stray Chrome and profile could then remain. Look for `browse-*` folders under `os.tmpdir()`.
- **Inputs outside forms:** the `Forms:` section lists controls inside `<form>` elements only.
