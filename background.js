"use strict";

/* global TararaDefaults, TararaMatching */

const MAX_BODY_BYTES = 10 * 1024 * 1024; // captured response bodies are truncated beyond this
const MAX_QUEUE_BYTES = 100 * 1024 * 1024; // oldest pending captures are dropped beyond this (approx.)
const MAX_QUEUE_LENGTH = 100000; // safety cap on the number of pending captures
const POST_TIMEOUT_MS = 30 * 1000; // a delivery attempt is aborted after this
const RETRY_DELAYS_MS = [5000, 10000, 30000, 60000]; // pause before each retry; the last repeats
const REQUEST_META_TTL_MS = 5 * 60 * 1000;
// WebSocket frames are rate limited per tab with a token bucket: 50 per second
// sustained, bursts of up to 500. Real feeds measured so far stay well below:
// Supersport ~1-5/s (bursts ~30 on load), a dense live feed ~17-27/s. A page
// flooding frames cannot flood the endpoint; the excess counts as Dropped.
const WS_FRAMES_PER_SEC = 50;
const WS_FRAME_BURST = 500;
// Largest body a capped frame can have (base64 of MAX_BODY_BYTES); anything
// bigger did not come from content/ws-hook.js as written.
const MAX_WS_BODY_CHARS = Math.ceil(MAX_BODY_BYTES / 3) * 4;
// Payload contract version sent with every capture (see README "Payload").
const SCHEMA_VERSION = 1;
const EXTENSION_VERSION = browser.runtime.getManifest().version;
// A rejected API key (401/403) is a configuration problem, not an outage: the
// capture stays queued and delivery is retried at this fixed pace, so fixing
// the key on the server resumes delivery without losing what was captured.
const AUTH_RETRY_DELAY_MS = 60 * 1000;

const state = {
  running: false,
  starting: false, // true while startMonitoring is still loading settings / opening tabs
  settings: null,
  startedAt: null,
  trackedTabs: new Map(), // tabId -> watch row
  refreshTimers: new Map(), // tabId -> interval id
  requestMeta: new Map(), // requestId -> { rawRequestBody, hop, contentType, statusCode, skip, seenAt }
  wsBuckets: new Map(), // tabId -> { tokens, at } for the WebSocket rate limit
  streamTimers: new Set(), // flush intervals of open text/event-stream responses
  registeredScripts: [], // dynamically registered WebSocket-hook content scripts
  sweepTimer: null,
  queue: [], // pending captures as { body: serialized JSON, size }
  queueBytes: 0,
  sending: false,
  retryIndex: 0, // position in RETRY_DELAYS_MS while the endpoint keeps failing
  retryTimer: null,
  abortController: null, // the in-flight delivery, aborted on stop
  generation: 0, // bumped on stop so a delivery loop from before the stop exits
  stats: { matched: 0, sent: 0, failed: 0, dropped: 0 },
  lastError: null,
  sessionId: null, // random id of the current monitoring session, new on every start
  seq: 0, // number of the last capture queued in this session (1, 2, 3, ...)
};

browser.runtime.onInstalled.addListener(async () => {
  const stored = await browser.storage.local.get("settings");
  if (!stored.settings) {
    await browser.storage.local.set({ settings: TararaDefaults.defaultSettings() });
  }
});

async function loadSettings() {
  const { settings } = await browser.storage.local.get("settings");
  const merged = { ...TararaDefaults.defaultSettings(), ...(settings || {}) };
  // Without a stored name a new random one would be generated on every start;
  // persist the generated name so the machine keeps one identity.
  if (!settings || !settings.computerName) {
    await browser.storage.local.set({ settings: merged });
  }
  return merged;
}

// A second start while one is still in progress (double click, popup reopened)
// returns right away instead of opening a duplicate set of tabs.
async function startMonitoring() {
  if (state.running || state.starting) return;
  state.starting = true;
  try {
    await openWatchTabs();
  } finally {
    state.starting = false;
  }
}

async function openWatchTabs() {
  const settings = await loadSettings();
  const endpoint = (settings.apiEndpoint || "").trim();
  // Captured bodies are forwarded here, so the endpoint must be HTTPS.
  if (!/^https:\/\//i.test(endpoint)) {
    throw new Error("API endpoint is not configured or is not an https URL. Set an https endpoint on the settings page first.");
  }
  const rows = (settings.rows || []).filter((row) => row.enabled && (row.url || "").trim());
  if (rows.length === 0) {
    throw new Error("No enabled watch entries. Add at least one on the settings page.");
  }

  state.settings = { ...settings, apiEndpoint: endpoint };
  state.running = true;
  addRequestListeners();
  state.startedAt = Date.now();
  state.stats = { matched: 0, sent: 0, failed: 0, dropped: 0 };
  state.lastError = null;
  // The endpoint uses sessionId + seq to order captures and to spot gaps
  // (captures dropped from a full queue never get delivered, so their numbers
  // are missing).
  state.sessionId = crypto.randomUUID();
  state.seq = 0;

  try {
    await registerWebSocketHooks(rows);
    if (!state.running) {
      unregisterWebSocketHooks(); // registered after the stop already ran
      return;
    }

    for (const row of rows) {
      if (!state.running) return; // stopped while tabs were still opening
      // Open blank first and record the tab as tracked, then navigate. The
      // WebSocket hook asks on its first load whether its tab is tracked (see
      // handleWsHookHello); recording before navigating guarantees the answer
      // is already known when that question arrives.
      const tab = await browser.tabs.create({
        url: "about:blank",
        // Open in the foreground when "Active" is set, so the first load is not
        // throttled as a hidden tab.
        active: row.activate === true,
      });
      if (!state.running) {
        await browser.tabs.remove(tab.id).catch(() => {});
        return;
      }
      state.trackedTabs.set(tab.id, row);
      await browser.tabs.update(tab.id, { url: row.url.trim() });
      const requested = Math.floor(Number(row.refreshSeconds)) || 0;
      // Settings saved before the minimum existed may hold smaller values.
      const seconds = requested > 0 ? Math.max(requested, TararaDefaults.MIN_REFRESH_SECONDS) : 0;
      if (seconds > 0) {
        const timer = setInterval(() => {
          browser.tabs.reload(tab.id, { bypassCache: true }).catch(() => {});
        }, seconds * 1000);
        state.refreshTimers.set(tab.id, timer);
      }
    }
  } catch (error) {
    await stopMonitoring();
    throw new Error(`Could not open watch tabs: ${error.message}`);
  }

  state.sweepTimer = setInterval(sweepRequestMeta, 60 * 1000);
  updateBadge();
}

// WebSocket frames are invisible to webRequest, so they are captured in-page by
// content/ws-hook.js. Register that hook (at document_start, before the tabs
// open) only for the origins of rows that opted into WebSocket capture, so the
// page's WebSocket is never touched on sites the user is not watching. A
// registration cannot target specific tabs, so the hook also lands in the
// user's own tabs on those origins; there it asks handleWsHookHello, is told it
// is not tracked, and uninstalls itself without relaying anything.
async function registerWebSocketHooks(rows) {
  if (!browser.contentScripts || !browser.contentScripts.register) return;

  const origins = new Set();
  for (const row of rows) {
    if (!TararaMatching.webSocketEnabled(row.contentTypes)) continue;
    const pattern = originMatchPattern(row.url);
    if (pattern) origins.add(pattern);
  }
  if (origins.size === 0) return;

  try {
    const handle = await browser.contentScripts.register({
      matches: [...origins],
      js: [{ file: "content/ws-hook.js" }],
      runAt: "document_start",
      allFrames: true,
    });
    state.registeredScripts.push(handle);
  } catch (error) {
    // Non-fatal: HTTP capture still works without the WebSocket hook.
    console.error("Tarara: failed to register WebSocket hook", error);
  }
}

function unregisterWebSocketHooks() {
  for (const handle of state.registeredScripts) {
    try {
      handle.unregister();
    } catch (_e) {
      /* already gone */
    }
  }
  state.registeredScripts = [];
}

/**
 * Build a match pattern that covers a row URL's whole host, e.g. `https://example.com/*`.
 * Match patterns cannot contain a port (one would make contentScripts.register
 * throw), so the hostname is used; a portless pattern matches every port.
 */
function originMatchPattern(rawUrl) {
  try {
    const url = new URL(String(rawUrl || "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.protocol}//${url.hostname}/*`;
  } catch {
    return null;
  }
}

async function stopMonitoring() {
  state.running = false;
  state.startedAt = null;
  removeRequestListeners();
  discardQueue();
  unregisterWebSocketHooks();
  for (const timer of state.refreshTimers.values()) clearInterval(timer);
  state.refreshTimers.clear();
  if (state.sweepTimer) {
    clearInterval(state.sweepTimer);
    state.sweepTimer = null;
  }
  const tabIds = [...state.trackedTabs.keys()];
  state.trackedTabs.clear();
  state.requestMeta.clear();
  state.wsBuckets.clear();
  for (const timer of state.streamTimers) clearInterval(timer);
  state.streamTimers.clear();
  if (tabIds.length > 0) {
    await browser.tabs.remove(tabIds).catch(() => {});
  }
  updateBadge();
}

// Watched rows that opted into "scroll to end" get the auto-scroll content
// script injected on every load (initial open and each refresh). Injection is
// targeted at the specific tracked tab via executeScript, so only Tarara's own
// tabs are ever scrolled — never other tabs the user has open on the same site.
// The script drives its own scroll loop in the page (see content/auto-scroll.js).
browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!state.running || changeInfo.status !== "complete") return;
  const row = state.trackedTabs.get(tabId);
  if (!row) return;
  // Skip the about:blank placeholder that watched tabs open on before
  // navigating to the row URL (see startMonitoring).
  if (tab && tab.url === "about:blank") return;
  // "Active" rows are brought to the foreground on every load (the initial open
  // and each refresh), because Firefox throttles background tabs and lazy-loaded
  // content often does not arrive in a hidden tab. This steals focus, so it is
  // intended for a dedicated monitoring machine.
  if (row.activate === true) {
    browser.tabs.update(tabId, { active: true }).catch(() => {});
  }
  if (row.scrollToEnd === true) {
    browser.tabs
      .executeScript(tabId, { file: "content/auto-scroll.js", runAt: "document_idle" })
      .catch(() => {});
  }
});

browser.tabs.onRemoved.addListener((tabId) => {
  if (!state.trackedTabs.has(tabId)) return;
  state.trackedTabs.delete(tabId);
  state.wsBuckets.delete(tabId);
  const timer = state.refreshTimers.get(tabId);
  if (timer) {
    clearInterval(timer);
    state.refreshTimers.delete(tabId);
  }
  if (state.running && state.trackedTabs.size === 0) {
    stopMonitoring();
  }
});

// Content-Type is only known once headers arrive; remember it per request so
// the stream filter can decide whether the body is worth keeping in memory.
/**
 * Which watch row, if any, owns this request. Requests in tabs opened by the
 * monitoring belong to their row; requests with tabId -1 (dedicated/shared
 * workers — their fetches carry no tab) go to the running row whose URL
 * patterns match first, because the worker belongs to the page that spawned
 * it and that page's row is what watches those endpoints. F12 sees the same
 * requests under the page, but webRequest only sees them as orphans.
 */
function resolveRow(details) {
  // Tarara's own deliveries to the API endpoint also arrive with tabId -1.
  // Capturing them would feed each delivery back into the queue, forever.
  if (isOwnRequest(details)) return null;
  const tracked = state.trackedTabs.get(details.tabId);
  if (tracked) {
    return TararaMatching.urlMatches(details.url, tracked.patterns) ? tracked : null;
  }
  if (details.tabId === -1) {
    return (
      [...state.trackedTabs.values()].find(
        (row) => TararaMatching.urlMatches(details.url, row.patterns)
      ) || null
    );
  }
  return null;
}

const OWN_ORIGIN = browser.runtime.getURL("");

function isOwnRequest(details) {
  return (
    String(details.originUrl || "").startsWith(OWN_ORIGIN) ||
    String(details.documentUrl || "").startsWith(OWN_ORIGIN)
  );
}

function onHeadersReceived(details) {
  if (!state.running) return;
  const row = resolveRow(details);
  if (!row) return;
  const header = (details.responseHeaders || []).find(
    (item) => item.name.toLowerCase() === "content-type"
  );
  const contentType = header ? header.value : "";
  const existing = state.requestMeta.get(details.requestId) || {};
  const skip = !TararaMatching.contentTypeMatches(contentType, row.contentTypes);
  state.requestMeta.set(details.requestId, {
    ...existing,
    // A skipped response is never reported, so its request body can go now.
    rawRequestBody: skip ? null : existing.rawRequestBody,
    contentType,
    statusCode: details.statusCode,
    skip,
    seenAt: Date.now(),
  });
}

function onBeforeRequest(details) {
  if (!state.running) return {};
  const row = resolveRow(details);
  if (!row) return {};

  // The request body is only exposed here (onBeforeRequest). Keep a reference
  // to it (no copy, no decoding yet): onHeadersReceived drops it when the
  // response fails the content-type filter, and finalizeCapture decodes it only
  // for captures that are actually sent.
  // A redirect keeps the requestId, so each hop gets its own token: the
  // previous hop's filter ends (usually with an error) after this hop has
  // started, and must not delete or report this hop's meta. A new hop starts
  // with fresh meta; only the request body carries over (a 307/308 resends it).
  const previous = state.requestMeta.get(details.requestId);
  const hop = {};
  state.requestMeta.set(details.requestId, {
    rawRequestBody: details.requestBody || (previous && previous.rawRequestBody) || null,
    hop,
    seenAt: Date.now(),
  });

  const filter = browser.webRequest.filterResponseData(details.requestId);
  const chunks = [];
  let capturedBytes = 0;
  let totalBytes = 0;
  // Server-sent events are reported in parts while the stream is open (see
  // startStream). Decided on the first chunk, once the Content-Type is known:
  // null = not decided yet, false = ordinary response.
  let stream = null;

  filter.ondata = (event) => {
    // Always pass the data through so the page keeps working normally.
    filter.write(event.data);
    totalBytes += event.data.byteLength;
    const meta = state.requestMeta.get(details.requestId);
    // Data still flowing keeps the entry alive: sweepRequestMeta only removes
    // entries idle for REQUEST_META_TTL_MS, not long-lived streams.
    if (meta && meta.hop === hop) meta.seenAt = Date.now();
    if (meta && meta.skip) return;
    if (stream === null) stream = startStream(details, row, hop, meta);
    if (stream) {
      appendToStream(stream, event.data);
      return;
    }
    if (capturedBytes < MAX_BODY_BYTES) {
      // Cap precisely at MAX_BODY_BYTES so the kept body never exceeds the
      // documented limit and bodyTruncated stays exact.
      const remaining = MAX_BODY_BYTES - capturedBytes;
      const chunk =
        event.data.byteLength > remaining
          ? new Uint8Array(event.data, 0, remaining)
          : new Uint8Array(event.data);
      chunks.push(chunk);
      capturedBytes += chunk.byteLength;
    }
  };
  filter.onstop = () => {
    filter.close();
    if (stream) stopStreamTimer(stream);
    finalizeCapture(details, row, hop, chunks, totalBytes, capturedBytes, stream || null);
  };
  filter.onerror = () => {
    if (stream) stopStreamTimer(stream);
    const meta = state.requestMeta.get(details.requestId);
    if (meta && meta.hop === hop) state.requestMeta.delete(details.requestId);
  };
  return {};
}

// Both listeners are registered only while monitoring runs, so the blocking
// onBeforeRequest does not sit in front of every request in the browser while
// Tarara is stopped. The state.running checks inside stay as a second guard.
function addRequestListeners() {
  if (browser.webRequest.onBeforeRequest.hasListener(onBeforeRequest)) return;
  browser.webRequest.onHeadersReceived.addListener(
    onHeadersReceived,
    { urls: ["<all_urls>"] },
    ["responseHeaders"]
  );
  browser.webRequest.onBeforeRequest.addListener(
    onBeforeRequest,
    { urls: ["<all_urls>"] },
    ["blocking", "requestBody"]
  );
}

// Stream filters already attached keep running to completion on their own.
function removeRequestListeners() {
  browser.webRequest.onHeadersReceived.removeListener(onHeadersReceived);
  browser.webRequest.onBeforeRequest.removeListener(onBeforeRequest);
}

function finalizeCapture(details, row, hop, chunks, totalBytes, capturedBytes, stream) {
  const current = state.requestMeta.get(details.requestId);
  // A superseded hop (the request was redirected) is not reported.
  if (current && current.hop !== hop) return;
  const meta = current || {};
  state.requestMeta.delete(details.requestId);
  // No response headers were ever seen (connection refused, DNS failure,
  // aborted): there is no response to report.
  if (meta.statusCode === undefined) return;
  const contentType = meta.contentType || "";
  const skip =
    meta.skip !== undefined
      ? meta.skip
      : !TararaMatching.contentTypeMatches(contentType, row.contentTypes);
  if (!state.running || skip) return;

  if (stream) {
    flushStream(stream, true, meta); // meta is already removed from the map
    return;
  }
  const { body, bodyEncoding } = decodeBody(chunks, contentType);
  enqueue(
    buildHttpReport(details, row, meta, decodeRequestBody(meta.rawRequestBody), {
      bodyEncoding,
      bodyTruncated: totalBytes > capturedBytes,
      byteLength: totalBytes,
      body,
    })
  );
}

// The standard capture for an HTTP response (or one part of a stream).
function buildHttpReport(details, row, meta, request, bodyFields) {
  return {
    capturedAt: new Date().toISOString(),
    computerName: state.settings.computerName,
    pageUrl:
      details.type === "main_frame" ? details.url : details.documentUrl || row.url,
    requestUrl: details.url,
    requestHost: TararaMatching.domainOf(details.url),
    requestMethod: details.method,
    resourceType: details.type,
    statusCode: meta.statusCode ?? null,
    contentType: meta.contentType || "",
    requestBody: request.requestBody,
    requestBodyEncoding: request.requestBodyEncoding,
    requestBodyTruncated: request.requestBodyTruncated,
    ...bodyFields,
  };
}

const NO_REQUEST_BODY = { requestBody: "", requestBodyEncoding: null, requestBodyTruncated: false };

// --- Server-sent events (text/event-stream) --------------------------------
// An SSE response can stay open for minutes, so instead of one capture when it
// closes it is reported in parts: every streamFlushSeconds, everything up to
// the last complete event is sent, and the rest waits for the next part. Event
// boundaries follow the SSE standard (an empty line), so no event is split and
// nothing site-specific is assumed. Parts of one response share a streamId and
// are numbered by streamPart; the part sent when the response ends has
// streamFinal: true. The request body is attached to part 0 only.

/** Begin part-wise reporting if this is an event stream and parts are enabled; else false. */
function startStream(details, row, hop, meta) {
  const seconds = Math.floor(Number(state.settings.streamFlushSeconds)) || 0;
  const isEventStream =
    TararaMatching.normalizeMimeType(meta && meta.contentType) === "text/event-stream";
  if (!isEventStream || seconds <= 0) return false;
  const stream = {
    details,
    row,
    hop,
    id: crypto.randomUUID(),
    part: 0,
    pending: [],
    pendingBytes: 0,
    truncated: false,
    timer: null,
  };
  stream.timer = setInterval(() => flushStream(stream, false), seconds * 1000);
  state.streamTimers.add(stream.timer);
  return stream;
}

function stopStreamTimer(stream) {
  if (!stream.timer) return;
  clearInterval(stream.timer);
  state.streamTimers.delete(stream.timer);
  stream.timer = null;
}

// Pending data is capped at MAX_BODY_BYTES like any body; beyond that the
// excess is dropped and the part is flagged bodyTruncated.
function appendToStream(stream, data) {
  const room = MAX_BODY_BYTES - stream.pendingBytes;
  if (room <= 0) {
    stream.truncated = true;
    return;
  }
  const chunk =
    data.byteLength > room ? new Uint8Array(data, 0, room) : new Uint8Array(data);
  if (data.byteLength > room) stream.truncated = true;
  stream.pending.push(chunk);
  stream.pendingBytes += chunk.byteLength;
}

/** Send the complete events received so far (all of it when final). */
function flushStream(stream, final, finalMeta) {
  const meta = final ? finalMeta : state.requestMeta.get(stream.details.requestId);
  if (!final && (!state.running || !meta || meta.hop !== stream.hop)) return;
  const bytes = concatBytes(stream.pending);
  // A capped part is sent as it is, so the stream cannot stall on an event
  // larger than the cap.
  const cut = final || stream.truncated ? bytes.length : lastEventBoundary(bytes);
  // Nothing new to send; only a stream that produced no part at all still
  // gets one (possibly empty) capture when it ends, like any response.
  if (cut === 0 && !(final && stream.part === 0)) return;
  const part = bytes.subarray(0, cut);
  const rest = bytes.slice(cut);
  stream.pending = rest.length > 0 ? [rest] : [];
  stream.pendingBytes = rest.length;
  const truncated = stream.truncated;
  stream.truncated = false;

  const { body, bodyEncoding } = decodeBody([part], (meta && meta.contentType) || "text/event-stream");
  const request =
    stream.part === 0 && meta ? decodeRequestBody(meta.rawRequestBody) : NO_REQUEST_BODY;
  enqueue(
    buildHttpReport(stream.details, stream.row, meta || {}, request, {
      bodyEncoding,
      bodyTruncated: truncated,
      byteLength: part.length,
      body,
      streamId: stream.id,
      streamPart: stream.part,
      streamFinal: final,
    })
  );
  stream.part++;
}

function concatBytes(chunks) {
  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Index just past the last empty line (the SSE end-of-event marker), or 0.
 * Lines end in CRLF, LF or CR. A CR as the very last byte may still be
 * followed by LF, so it is not treated as a line end yet.
 */
function lastEventBoundary(bytes) {
  let boundary = 0;
  let lineIsEmpty = true;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte !== 10 && byte !== 13) {
      lineIsEmpty = false;
      continue;
    }
    if (byte === 13) {
      if (i + 1 >= bytes.length) break;
      if (bytes[i + 1] === 10) i++;
    }
    if (lineIsEmpty) boundary = i + 1;
    lineIsEmpty = true;
  }
  return boundary;
}

function decodeBody(chunks, contentTypeHeader) {
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  if (TararaMatching.isTextual(contentTypeHeader)) {
    return { body: decodeText(bytes, TararaMatching.charsetOf(contentTypeHeader)), bodyEncoding: "text" };
  }
  return { body: toBase64(bytes), bodyEncoding: "base64" };
}

// Decode the outgoing request payload exposed by webRequest in onBeforeRequest.
// formData (urlencoded / multipart) is serialized to JSON; a raw byte body is
// decoded as UTF-8 text when valid, otherwise base64. File parts (no `bytes`)
// are skipped. Capped at MAX_BODY_BYTES like the response body.
function decodeRequestBody(requestBody) {
  if (!requestBody) {
    return { requestBody: "", requestBodyEncoding: null, requestBodyTruncated: false };
  }
  if (requestBody.formData) {
    const text = JSON.stringify(requestBody.formData);
    // Cap in UTF-8 bytes like every other body, not in characters.
    const bytes = new TextEncoder().encode(text);
    const truncated = bytes.length > MAX_BODY_BYTES;
    return {
      requestBody: truncated
        ? new TextDecoder().decode(bytes.subarray(0, MAX_BODY_BYTES), { stream: true })
        : text,
      requestBodyEncoding: "text",
      requestBodyTruncated: truncated,
    };
  }
  if (Array.isArray(requestBody.raw) && requestBody.raw.length > 0) {
    const parts = requestBody.raw
      .filter((part) => part && part.bytes)
      .map((part) => new Uint8Array(part.bytes));
    const totalLength = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const capped = Math.min(totalLength, MAX_BODY_BYTES);
    const bytes = new Uint8Array(capped);
    let offset = 0;
    for (const part of parts) {
      if (offset >= capped) break;
      const slice = part.subarray(0, capped - offset);
      bytes.set(slice, offset);
      offset += slice.byteLength;
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return { requestBody: text, requestBodyEncoding: "text", requestBodyTruncated: totalLength > capped };
    } catch {
      return {
        requestBody: toBase64(bytes),
        requestBodyEncoding: "base64",
        requestBodyTruncated: totalLength > capped,
      };
    }
  }
  return { requestBody: "", requestBodyEncoding: null, requestBodyTruncated: false };
}

function decodeText(bytes, charset) {
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function toBase64(bytes) {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function enqueue(payload) {
  state.stats.matched++;
  // captureUid is generated here, once, and the capture is serialized right
  // away, so every retry resends the same id and the endpoint can drop
  // duplicates (e.g. after a timeout on a request it had already stored).
  const capture = {
    schemaVersion: SCHEMA_VERSION,
    captureUid: crypto.randomUUID(),
    sessionId: state.sessionId,
    seq: ++state.seq,
    extensionVersion: EXTENSION_VERSION,
    ...payload,
  };
  // Serialize once: the string is what gets sent and what is measured.
  const body = JSON.stringify(capture);
  state.queue.push({ body, size: body.length });
  state.queueBytes += body.length;
  // Newer data is worth more than older: when the endpoint is down long enough
  // to fill the queue, the oldest pending captures make room.
  while (
    state.queue.length > 1 &&
    (state.queueBytes > MAX_QUEUE_BYTES || state.queue.length > MAX_QUEUE_LENGTH)
  ) {
    state.queueBytes -= state.queue.shift().size;
    state.stats.dropped++;
  }
  updateBadge();
  drainQueue();
}

// Stop means stop: pending captures are thrown away, any in-flight delivery is
// aborted and a scheduled retry is cancelled.
function discardQueue() {
  state.generation++;
  state.stats.dropped += state.queue.length;
  state.queue = [];
  state.queueBytes = 0;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  if (state.abortController) state.abortController.abort();
  state.abortController = null;
  state.sending = false;
  state.retryIndex = 0;
  state.lastError = null; // a "retrying in N s" message would be stale now
}

// Deliver pending captures oldest first. A capture leaves the queue only once it
// is delivered or permanently rejected; on a transient failure the whole queue
// pauses (RETRY_DELAYS_MS) and resumes with the same capture. A rejected API
// key pauses the queue the same way, at the fixed AUTH_RETRY_DELAY_MS pace.
async function drainQueue() {
  if (state.sending || state.retryTimer) return;
  state.sending = true;
  const generation = state.generation;
  try {
    while (state.queue.length > 0) {
      const item = state.queue[0];
      const outcome = await postOnce(item.body);
      if (generation !== state.generation) return; // stopped meanwhile
      if (outcome.kind === "retry" || outcome.kind === "auth") {
        let delay;
        if (outcome.kind === "auth") {
          delay = AUTH_RETRY_DELAY_MS;
          state.lastError =
            `API key rejected by the endpoint (${outcome.message}). ` +
            "Delivery resumes automatically once the key is accepted.";
          console.error("Tarara: API key rejected, will retry", outcome.message);
        } else {
          delay = RETRY_DELAYS_MS[Math.min(state.retryIndex, RETRY_DELAYS_MS.length - 1)];
          state.retryIndex++;
          state.lastError = `Delivery failed (${outcome.message}), retrying in ${delay / 1000} s`;
          console.error("Tarara: delivery failed, will retry", outcome.message);
        }
        state.retryTimer = setTimeout(() => {
          state.retryTimer = null;
          drainQueue();
        }, delay);
        updateBadge();
        return;
      }
      state.queue.shift();
      state.queueBytes -= item.size;
      state.retryIndex = 0;
      if (outcome.kind === "ok") {
        state.stats.sent++;
        state.lastError = null;
      } else {
        state.stats.failed++;
        state.lastError = `Capture rejected by the endpoint (${outcome.message})`;
        console.error("Tarara: capture rejected, not retrying", outcome.message);
      }
      updateBadge();
    }
  } finally {
    if (generation === state.generation) state.sending = false;
  }
}

// One delivery attempt. Returns { kind: "ok" | "retry" | "auth" | "rejected", message }.
// Network errors, timeouts, 408, 429 and 5xx are transient ("retry"); 401 and
// 403 mean the API key was not accepted ("auth", retried until it is); any
// other non-2xx status means the endpoint will never accept this capture
// ("rejected").
async function postOnce(body) {
  const controller = new AbortController();
  state.abortController = controller;
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    const headers = { "Content-Type": "application/json" };
    // Optional API key set on the settings page; sent as a header so the
    // endpoint can authenticate the capture. Sent only when configured.
    const apiKey = (state.settings.apiKey || "").trim();
    if (apiKey) headers["X-API-Key"] = apiKey;
    const response = await fetch(state.settings.apiEndpoint, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    });
    if (response.ok) return { kind: "ok", message: null };
    const status = response.status;
    if (status === 401 || status === 403) return { kind: "auth", message: `HTTP ${status}` };
    const transient = status === 408 || status === 429 || status >= 500;
    return { kind: transient ? "retry" : "rejected", message: `HTTP ${status}` };
  } catch (error) {
    const message = error.name === "AbortError" ? "timed out" : error.message;
    return { kind: "retry", message };
  } finally {
    clearTimeout(timer);
    if (state.abortController === controller) state.abortController = null;
  }
}

function sweepRequestMeta() {
  const cutoff = Date.now() - REQUEST_META_TTL_MS;
  for (const [requestId, meta] of state.requestMeta) {
    if (meta.seenAt < cutoff) state.requestMeta.delete(requestId);
  }
}

function updateBadge() {
  if (!state.running) {
    browser.browserAction.setBadgeText({ text: "" });
    return;
  }
  browser.browserAction.setBadgeBackgroundColor({
    color: state.stats.failed > 0 || state.stats.dropped > 0 ? "#b91c1c" : "#2e7d32",
  });
  const sent = state.stats.sent;
  browser.browserAction.setBadgeText({ text: sent > 999 ? "999+" : String(sent) });
}

// A WebSocket frame relayed from content/ws-hook.js. Gated the same way as the
// HTTP path (tracked tab + per-row URL patterns + WebSocket opt-in), then fed
// into the existing send queue using the standard payload contract.
// Token bucket per tab: refills at WS_FRAMES_PER_SEC up to WS_FRAME_BURST.
function takeWsToken(tabId) {
  const now = Date.now();
  let bucket = state.wsBuckets.get(tabId);
  if (!bucket) {
    bucket = { tokens: WS_FRAME_BURST, at: now };
    state.wsBuckets.set(tabId, bucket);
  }
  bucket.tokens = Math.min(
    WS_FRAME_BURST,
    bucket.tokens + ((now - bucket.at) / 1000) * WS_FRAMES_PER_SEC
  );
  bucket.at = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

function handleWsFrame(frame, sender) {
  if (!state.running || !frame || !sender || !sender.tab) return;
  const row = state.trackedTabs.get(sender.tab.id);
  if (!row || !TararaMatching.webSocketEnabled(row.contentTypes)) return;
  if (!TararaMatching.socketUrlMatches(frame.socketUrl, row.patterns)) return;
  const oversized = typeof frame.body === "string" && frame.body.length > MAX_WS_BODY_CHARS;
  if (oversized || !takeWsToken(sender.tab.id)) {
    state.stats.dropped++;
    updateBadge();
    return;
  }

  let capturedAt;
  try {
    capturedAt = new Date(frame.ts).toISOString();
  } catch {
    capturedAt = new Date().toISOString();
  }

  enqueue({
    capturedAt,
    computerName: state.settings.computerName,
    pageUrl: sender.tab.url || row.url,
    requestUrl: frame.socketUrl,
    requestHost: TararaMatching.domainOf(frame.socketUrl),
    requestMethod: "WS_RECV",
    resourceType: "websocket",
    statusCode: null,
    contentType: frame.bodyEncoding === "text" ? "text/plain" : "application/octet-stream",
    requestBody: "",
    requestBodyEncoding: null,
    requestBodyTruncated: false,
    bodyEncoding: frame.bodyEncoding,
    // An undecodable binary frame carries no body but is not empty: flag it as
    // truncated so the endpoint can tell it apart from a genuinely empty frame
    // (its size still shows in byteLength below).
    bodyTruncated: Boolean(frame.bodyTruncated || frame.binaryUndecoded),
    byteLength: typeof frame.byteLength === "number" ? frame.byteLength : null,
    body: frame.body || "",
  });
}

// The WebSocket hook's first question on every page load: should this frame
// capture at all? Only frames inside a tracked tab of a row that opted into
// WebSocket capture get a yes; everything else uninstalls the hook.
function handleWsHookHello(sender) {
  const row = state.running && sender && sender.tab
    ? state.trackedTabs.get(sender.tab.id)
    : null;
  return { capture: Boolean(row && TararaMatching.webSocketEnabled(row.contentTypes)) };
}

browser.runtime.onMessage.addListener((message, sender) => {
  switch (message && message.type) {
    case "wsHookHello":
      return Promise.resolve(handleWsHookHello(sender));
    case "start":
      return startMonitoring()
        .then(() => ({ ok: true }))
        .catch((error) => ({ ok: false, error: error.message }));
    case "stop":
      return stopMonitoring().then(() => ({ ok: true }));
    case "wsFrame":
      handleWsFrame(message.frame, sender);
      return undefined;
    case "getStatus":
      return Promise.resolve({
        running: state.running,
        startedAt: state.startedAt,
        trackedTabs: state.trackedTabs.size,
        queued: state.queue.length,
        stats: state.stats,
        lastError: state.lastError,
      });
    default:
      return undefined;
  }
});
