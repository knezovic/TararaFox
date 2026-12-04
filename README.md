# Tarara

Firefox extension that opens configured URLs in tabs, watches the network traffic inside
those tabs, and forwards matching responses (including the response body) as JSON via
POST to a configurable API endpoint.

## How it works

1. **Each configuration entry is one tab.** When monitoring starts, Tarara opens every
   enabled entry's URL in its own tab.
2. Inside each tab, every network response is inspected.
3. Responses are matched **per entry** by:
   - **URL patterns** — `*` wildcards, one per line or comma-separated
     (e.g. `https://example.com/api/*`). An empty field matches every request in the tab.
   - **Content type** — JSON / XML / HTML / Text / JavaScript / CSS / WebSocket / All (multi-select).
4. Matches are POSTed as JSON to the configured API endpoint, together with a timestamp,
   the computer name, and the response body.
   - Selecting **WebSocket** additionally captures **incoming** WebSocket messages
     inside the tab — see [WebSocket capture](#websocket-capture).
5. If an entry has a **refresh interval** greater than 0, its tab is reloaded
   (cache bypassed) every N seconds (N is at least 10, so the watched site is not
   hammered); `0` disables automatic reloading.
6. If an entry has **scroll to end** enabled, Tarara gently scrolls that tab towards the bottom
   after each load and keeps going whenever the page grows, so content that only loads on scroll
   (lazy loading / infinite scroll) gets a chance to load and be captured.

Stopping the monitor closes the tabs Tarara opened. Closing all watched tabs by hand also
stops the monitor.

## Installation

### For users (signed build)

1. Download the latest `tarara-<version>.xpi` from the
   [GitHub Pages](https://knezovic.github.io/TararaFox/) host, e.g.
   `https://knezovic.github.io/TararaFox/tarara-<version>.xpi`.
2. In Firefox open `about:addons` → gear icon → *Install Add-on From File…* and pick the
   `.xpi` (or drag the `.xpi` onto the Firefox window).
3. The build is signed by Mozilla (unlisted channel), so it installs and stays enabled on
   normal Firefox and ESR.

Once installed, Firefox auto-updates the add-on from this repo (see
[Releasing & automatic updates](#releasing--automatic-updates)) — no reinstall needed for new
versions.

### For development

- **Temporary:** open `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on…* →
  pick `manifest.json` in this folder.
- **With web-ext:** `npm install`, then `npm start` (launches Firefox with the extension
  loaded), `npm run lint`, or `npm run build` to produce a zip in `web-ext-artifacts/`.

## Releasing & automatic updates

Distribution is **unlisted**: signed by Mozilla but not listed on addons.mozilla.org. The
signed `.xpi` and `updates.json` are both hosted on **GitHub Pages**, and Firefox
auto-updates from `browser_specific_settings.gecko.update_url` →
`https://knezovic.github.io/TararaFox/updates.json`.

> GitHub Releases reject `.xpi` files (not on their asset allowlist), so the signed build
> is served from the Pages `docs/` directory instead of a Release asset.

**One-time setup**

1. Create AMO API credentials (JWT issuer + secret) at
   [addons.mozilla.org API keys](https://addons.mozilla.org/developers/addon/api/key/).
2. Add them as repo secrets `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`
   (Settings → Secrets and variables → Actions).
3. Enable GitHub Pages with source **Deploy from a branch** → branch `main` → folder
   `/docs` (Settings → Pages → Build and deployment → Source: Deploy from a branch).

**Each release**

1. Bump `version` in `manifest.json` (and `package.json`).
2. Commit **on `main`**, then tag and push: `git tag v<version> && git push origin main --tags`.
   The workflow refuses a tag whose commit is not on `main`, before anything is signed.
3. The `Release` workflow signs the build (unlisted), then copies `tarara-<version>.xpi` and a
   regenerated `updates.json` (with the xpi's SHA-256 as `update_hash`) into `docs/` on top of
   the latest `main`, commits and pushes that (retrying if `main` moved meanwhile). Pages then
   serves both. (A GitHub Release with notes is created too, but the `.xpi` itself is not
   attached — it lives on Pages.) Both workflows share `.github/scripts/publish-site.sh`.
   - If AMO holds the version for **manual review** longer than the workflow's one-hour wait,
     the run still succeeds but publishes nothing (the version is already submitted and cannot
     be uploaded again). The **Publish approved version** workflow checks AMO every hour and,
     once the version is approved, downloads the signed xpi (verifying AMO's hash) and
     publishes it the same way. It can also be started by hand from the Actions tab. GitHub
     pauses scheduled workflows after 60 days without repository activity; re-enable it there
     if needed.
4. Installed copies auto-update within roughly a day.

The gecko id `tarara@tararafox` must stay fixed — changing it makes AMO treat the add-on as a
new extension and breaks update continuity.

## Configuration

Open the extension's **Settings** page (from the toolbar popup or the add-ons manager).

| Field | Meaning |
| --- | --- |
| Computer name | Sent with every capture. Defaults to `TARARA-XXXXXX` (6 random letters, set once at install); editable. |
| API endpoint | **https** URL that receives the POST requests. HTTP is rejected, since captured bodies may be sensitive. |
| API key | Optional. Sent as the `X-API-Key` header with every capture so your endpoint can authenticate requests. |
| Stream capture interval | Seconds between parts of an open server-sent event stream (`text/event-stream`), default 10; `0` sends the whole stream once, when it closes. See [Server-sent event streams](#server-sent-event-streams). |
| Watched tabs | One row per tab: enabled flag, tab URL, URL patterns, content types, refresh interval in seconds, a *scroll to end* toggle, and an *active* toggle (bring the tab to the foreground when it loads/refreshes so lazy content keeps loading). |
| Backup | *Export settings* writes the settings to a JSON file, without the API key unless *Include API key in the export* is ticked. *Import settings* fills the form from such a file for review before *Save*; it never changes this machine's computer name, and a file without an API key keeps the current one. |

Settings changes apply the next time monitoring starts.

## Payload

Each matched response produces one **capture**, sent as one POST with
`Content-Type: application/json` (payload contract version 1):

```json
{
  "schemaVersion": 1,
  "captureUid": "3f1c2a9e-8b7d-4c1e-9f0a-2d6b5e4c3a21",
  "sessionId": "a4e7c9d2-1b3f-4e5a-8c6d-7f9e0a1b2c3d",
  "seq": 42,
  "extensionVersion": "1.1.0",
  "capturedAt": "2026-06-11T12:34:56.789Z",
  "computerName": "TARARA-KQXZPA",
  "pageUrl": "https://example.com/dashboard",
  "requestUrl": "https://example.com/api/data",
  "requestHost": "example.com",
  "requestMethod": "POST",
  "resourceType": "xmlhttprequest",
  "statusCode": 200,
  "contentType": "application/json; charset=utf-8",
  "requestBody": "{\"page\":1}",
  "requestBodyEncoding": "text",
  "requestBodyTruncated": false,
  "bodyEncoding": "text",
  "bodyTruncated": false,
  "byteLength": 1234,
  "body": "{\"items\":[...]}"
}
```

- `schemaVersion` is the payload contract version, currently `1`. Tarara 1.0.x sent no
  `schemaVersion` and used the older field names; an endpoint can tell the formats apart by it.
- `captureUid` is a random id generated once per capture. A retried delivery resends the same
  id, so the endpoint can recognize and ignore a duplicate (for example after a timeout on a
  request it had in fact stored).
- `sessionId` is a random id generated on every *Start*, and `seq` numbers the captures of that
  session `1`, `2`, `3`, … in the order they were queued. A gap in `seq` within one session
  means captures were dropped from a full queue before they could be delivered.
- `extensionVersion` is the Tarara version that produced the capture.
- `capturedAt` is the UTC time of the capture on this machine; `requestHost` is the hostname
  of `requestUrl` and `requestMethod` the HTTP method of the request.
- `bodyEncoding` is `"text"` for textual responses and `"base64"` for binary ones
  (only possible when the *All* content type is selected).
- `bodyTruncated` is `true` when the captured response body exceeded the 10 MiB cap.
- `byteLength` is the size in bytes of the **complete** body as received (the full response body, or the
  full WebSocket frame), before any truncation to the cap. For a binary WebSocket frame that could not be
  decoded across the page boundary, `byteLength` still reports the frame's size even though `body` is empty.
- `requestBody` is the **outgoing request payload** that the page sent (e.g. a POST/PUT
  body); it is `""` for bodyless requests such as a `GET`. `requestBodyEncoding` is `"text"`
  for a UTF-8 body or JSON-serialized form data, `"base64"` for a binary upload body, and
  `null` when there is no body. `requestBodyTruncated` is the request-side counterpart of
  `bodyTruncated` (same 10 MiB cap).
- The request body is captured **only for requests that pass every filter** — i.e. the same
  matches that are forwarded to the endpoint, never for filtered-out requests.

### WebSocket capture

When a row has the **WebSocket** content type selected (or **All**), Tarara captures the
**incoming** messages of any WebSocket the page opens whose URL matches the row's URL patterns.
Patterns are tested against the socket's `wss://`/`ws://` URL *and* its `https://`/`http://`
equivalent, so a pattern written in either scheme works (and an empty patterns field captures
every message). Each message is POSTed using the same payload shape, with:

| Field | WebSocket value |
| --- | --- |
| `requestUrl` | the socket URL (e.g. `wss://example.com/socket`) |
| `requestHost` | the socket's hostname (e.g. `example.com`) |
| `requestMethod` | `WS_RECV` (only incoming messages are captured) |
| `resourceType` | `websocket` |
| `statusCode` | `null` |
| `contentType` | `text/plain` (text frame) or `application/octet-stream` (binary frame) |
| `requestBody` / `requestBodyEncoding` / `requestBodyTruncated` | `""` / `null` / `false` (frames carry no request body) |
| `bodyEncoding` | `text` for text frames, `base64` for binary frames |
| `byteLength` | full byte size of the frame (reported even when a binary frame could not be decoded) |
| `body` | the frame payload (text, or base64 for binary) |

`capturedAt` is the time the frame was received in the page. No other top-level fields are added,
so an endpoint that already accepts the HTTP payload accepts WebSocket messages unchanged.

How it works: `webRequest` can only see the WebSocket HTTP handshake, not the frames, so the
frames are read in-page by a content script (`content/ws-hook.js`) that wraps the page's
`WebSocket`. On Firefox this is done across the Xray membrane (`window.wrappedJSObject` +
`exportFunction`) at `document_start`, so it neither injects a `<script>` (page CSP does not
apply) nor races the page's own scripts. The hook only **adds** a `message` listener to each
socket and never overrides `send()`, so the page's outgoing traffic is left completely untouched
(wrapping send across the membrane could break a live feed such as Socket.IO ping/pong). The hook
is registered dynamically (`contentScripts.register`) only for the origins of rows that opted into
WebSocket capture, and unregistered when monitoring stops. Because a registration cannot target
individual tabs, the hook also loads in your own tabs on those origins. On every page load it asks
the background whether its tab is one of Tarara's watched tabs; anywhere else it removes its
listeners and restores the native `WebSocket` within milliseconds, discarding anything seen in
that window without relaying it. (Watched tabs open on `about:blank` and are recorded as watched
before navigating, so the answer is always known by the time the question arrives.)

### Server-sent event streams

A response with Content-Type `text/event-stream` (SSE) can stay open for minutes, so waiting for
it to close would delay its data and lose whatever is still open when monitoring stops. Such
responses are captured **in parts** instead: every *Stream capture interval* seconds (default 10),
everything received up to the last complete event is sent as one capture, and the rest waits for
the next part. Event boundaries follow the SSE standard (an empty line; `\n`, `\r\n` and `\r`
line endings), so an event is never split and nothing site-specific is assumed. The parts of one
response use the normal payload, with three extra fields:

| Field | Value |
| --- | --- |
| `streamId` | Same random id for all parts of one response |
| `streamPart` | `0`, `1`, `2`, … in order |
| `streamFinal` | `true` on the part sent when the response ends |

`byteLength` and `body` describe that part only; the request body is attached to part 0 only.
Each part is its own capture (own `captureUid` and `seq`). Captures are delivered one at a time, so parts reach the endpoint in order. Joining the bodies of
all parts gives the original stream byte for byte. With the interval set to `0`, a stream is
sent once, when it closes, like any other response (without the stream fields).

## Content type mapping

| Filter | Matching MIME types |
| --- | --- |
| JSON | `application/json`, `text/json`, `*+json` |
| XML | `application/xml`, `text/xml`, `*+xml` |
| HTML | `text/html`, `application/xhtml+xml` |
| Text | any other `text/*` |
| JavaScript | `application/javascript`, `text/javascript`, `application/x-javascript`, `application/ecmascript` |
| CSS | `text/css` |
| WebSocket | WebSocket frames (no MIME type; see [WebSocket capture](#websocket-capture)) |
| All | everything, including responses without a Content-Type header, plus WebSocket frames |

## Notes & limits

- **Manifest V2 on purpose.** Reading response bodies requires Firefox's
  `webRequest.filterResponseData`, which together with second-granularity refresh timers
  is only reliable with a persistent background page. Firefox fully supports MV2 with no
  announced end-of-life.
- Captures are delivered one at a time, oldest first, each attempt with a 30 s timeout. When
  the endpoint is unreachable, times out, or answers 408, 429 or 5xx, the capture stays queued
  and delivery pauses (5 s, 10 s, 30 s, then every 60 s) until the endpoint recovers.
- A 401 or 403 answer means the endpoint did not accept the API key. The capture stays queued
  (nothing is counted as *Failed* or *Dropped*), the popup shows "API key rejected by the
  endpoint", and delivery is retried every 60 s, so it resumes on its own once the key is
  accepted (for example after the key was fixed on the server). A key changed in Settings is
  used from the next *Start*.
- Any other non-2xx answer (e.g. 400, 413) means the endpoint will never accept that capture:
  it is discarded right away and counted as *Failed*.
- Pending captures are held in memory, up to about 100 MB in total; beyond that the oldest are
  dropped to make room for new ones (counted as *Dropped* in the popup). Stopping monitoring
  discards everything still pending (also counted as *Dropped*).
- Incoming WebSocket frames are rate limited per watched tab: 50 per second sustained, with
  bursts of up to 500 (well above real feeds: a page load typically sends a few dozen at once,
  and a dense live feed about 20 per second). Frames over the limit
  are discarded and counted as *Dropped*, so a page flooding frames cannot flood the endpoint.
- The toolbar badge shows the number of delivered captures while running; it turns red if
  any capture failed or was dropped.
- Captured data passes through unchanged — the watched pages keep working normally. The
  WebSocket hook is fully fail-safe: if wrapping ever throws, the page keeps its native
  `WebSocket` and only capture is lost.
- Requests made by workers (dedicated, shared and service workers) carry no tab, so Tarara
  cannot tell which page started them. While monitoring runs, such a request is captured for
  the first running entry whose URL patterns match it, **from any tab in the browser**,
  including tabs you opened yourself; an empty patterns field matches all of them. Use specific
  patterns when other sites are open in the same Firefox. Tarara's own deliveries to the API
  endpoint are never captured.
- **Scroll to end** is injected only into Tarara's own watched tabs (never other tabs open on the
  same site) and re-runs after every reload. It drives its own in-page loop and behaves the same
  whether the tab is visible or hidden, so the page is scrolled all the way through and all its
  lazy-loaded content loads in both cases; a hard step cap keeps it from scrolling an endless feed
  forever. Each step it scrolls whichever container holds the scrollable content — the main document,
  or the largest inner scrollable panel when the page keeps the document itself fixed (common in
  single-page apps and sportsbook event lists) — re-detecting the scroller every step, so a panel that
  mounts late is still handled. In a background tab Firefox throttles the loop's timer, so the steps
  (and the page's resulting lazy-load requests) bunch up — the timing is poor but the content still
  loads. For steady timing, keep the watched tab in a visible window.
- **Active** toggle: Firefox throttles background (hidden) tabs, so lazy-loaded content often
  does not arrive in a hidden tab. A row with **Active** on is brought to the foreground on
  every load (the initial open and each refresh), keeping lazy content loading. This **steals
  focus** — if several rows have it on, their tabs fight for the foreground on every reload. Use
  it on a dedicated monitoring machine, not while you are working in the same Firefox window.
- **WebSocket limitations:** frames opened inside **Web Workers** run in a separate realm and
  cannot be captured by a main-document hook. Only frames in the main document and same-origin
  frames are seen. Binary frames are captured best-effort; an undecodable binary frame is still
  reported (empty `body`, `bodyEncoding: "base64"`, `bodyTruncated: true`) so its occurrence is not
  lost and it is distinguishable from a genuinely empty frame.
- The `<all_urls>` host permission is needed both to read responses in arbitrary watched
  pages and to POST to the API endpoint without CORS restrictions.
