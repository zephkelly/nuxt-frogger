# AGENTS.md — Onboarding for AI assistants working on `nuxt-frogger`

> Purpose: get a fresh chat productive in minutes. This file is a factual map of the codebase, its
> architecture, its public API, and its known rough edges. Everything here is cross-checked against
> source; paths/line refs may drift as the code changes — verify before relying on a specific line.

## What Frogger is

`nuxt-frogger` is an all-in-one **logging, metrics and tracing collection module for Nuxt 4**
(`@nuxt/kit` ^4.4.8; `nuxt` ^4.0.0 is a declared peer dependency and the module's `compatibility`
meta enforces it). The pitch: log from anywhere —
server (Nitro), SSR, or client (CSR) — and every log lands in the same place. Client logs are
**batched and "beamed" back to the server** over HTTP. A bare install logs to **console only**;
persistent destinations are opt-in via declarative `transports` (rotated JSON-lines files with
`fileTransport()`, an external HTTP ingest with `httpTransport()`, or a nuxt-observe deployment with
`observeTransport()`), and logs can optionally be streamed to a dev WebSocket. Each logger instance is also a **trace span**, so logs from
one request/component are correlated, and trace context is propagated SSR→CSR and client→server using
the [W3C Trace Context](https://www.w3.org/TR/trace-context/) standard.

Package: `nuxt-frogger` (npm), built with `@nuxt/module-builder`, ESM-only, ships `dist/` only.
Target user (per [docs/why-frogger.md](docs/why-frogger.md)): solo devs / small teams who want a
zero-setup logger, not a distributed-microservice observability stack.

## Quick orientation

| Thing | Where |
| --- | --- |
| Module entry (`defineNuxtModule`) | [src/module.ts](src/module.ts) |
| Runtime code | [src/runtime/](src/runtime/) |
| Public types (logger interface) | [src/runtime/logger/types.ts](src/runtime/logger/types.ts) |
| Module options + defaults | [src/runtime/shared/types/module-options.ts](src/runtime/shared/types/module-options.ts), defaults inlined in [src/module.ts](src/module.ts#L31) |
| Docs (VitePress) | [docs/](docs/) |
| Tests (Vitest) | [test/](test/) |
| Dev sandbox | [playground/](playground/) |
| Testing helpers subpath (`nuxt-frogger/testing`) | [src/testing/index.ts](src/testing/index.ts) |
| Playwright fixtures subpath (`nuxt-frogger/playwright`) | [src/playwright/index.ts](src/playwright/index.ts) |
| Body codec subpath (`nuxt-frogger/codec`) | [src/codec/index.ts](src/codec/index.ts) |
| Ingest route body subpath (`nuxt-frogger/ingest`) | [src/ingest/index.ts](src/ingest/index.ts) |
| Extra build entries for the subpaths | [build.config.ts](build.config.ts) |

Commands (pnpm lockfile present; scripts shell out to npm/nuxi):
- `npm run dev` — run the playground with the module linked.
- `npm run dev:prepare` — stub-build the module + prepare playground (run this after a fresh clone; CI runs it).
- `npm run test` / `npm run test:watch` — Vitest.
- `npm run test:types` — `vue-tsc --noEmit` for module + playground.
- `npm run prepack` — `nuxt-module-build build` (produces `dist/`).
- `npm run release` — test → build → `changelogen --release` → `npm publish` → push tags.
- `npm run docs:dev` — VitePress docs.

## Architecture — the log lifecycle

**Client / CSR path (the "beaming"):**
1. `useFrogger()` → `ClientFrogger` ([src/runtime/logger/client/index.ts](src/runtime/logger/client/index.ts)).
2. A log call runs through `BaseFroggerLogger.handleLog` ([src/runtime/logger/base-frogger.ts](src/runtime/logger/base-frogger.ts#L288)):
   build `LoggerObject` → optional scrub → emit to reporters (console) → `processLoggerObject`.
3. On the client, `processLoggerObject` enqueues into the client `LogQueueService`
   ([src/runtime/app/services/log-queue.ts](src/runtime/app/services/log-queue.ts)) — in-memory batching,
   retry with exponential backoff, 429-aware. The queue is resolved lazily and cached on the app via
   `getLogQueue(nuxtApp)` ([src/runtime/app/services/get-log-queue.ts](src/runtime/app/services/get-log-queue.ts)),
   NOT injected by a plugin — so `frogger.*` can never dereference an unready queue regardless of boot order.
   [src/runtime/app/plugins/log-queue.client.ts](src/runtime/app/plugins/log-queue.client.ts) (`enforce: 'pre'`)
   is now lifecycle-only: internal-log level, the `app:mounted` flag, and flush-on-`pagehide`.
   If the queue path throws, `processLoggerObject` falls back to a direct send and, only if that also fails,
   an **ungated** `console.error` — a customer log is never silently dropped.
   (During SSR, logs are sent immediately instead of queued.)
4. The queue POSTs a `LoggerObjectBatch` to **`/api/_frogger/logs`**.

**Server ingestion + storage path:**
5. Handler [src/runtime/server/api/logger.post.ts](src/runtime/server/api/logger.post.ts):
   rate-limit ([src/runtime/rate-limiter/](src/runtime/rate-limiter/)) → bounded read, plain or encoded
   ([read-ingest-body.ts](src/runtime/server/utils/read-ingest-body.ts)) → validation and loop detection
   (anti-feedback via `x-frogger-*` headers + batch `meta.processChain`,
   [log-ingest.ts](src/runtime/server/utils/log-ingest.ts)) → `ServerLogQueueService.enqueueBatch`.
6. `ServerLogQueueService` (singleton, [src/runtime/server/services/server-log-queue.ts](src/runtime/server/services/server-log-queue.ts)):
   stamp each log's `source` from the batch envelope's `app` when it has none → scrub (skipped for rows
   carrying the `SCRUB_HANDLED` symbol from an in-process server logger, whose own scrub disposition —
   including a per-logger `scrub: false` — is authoritative; the symbol never survives JSON, so network
   rows are always scrubbed, and it is stripped before any transport sees the row) →
   `BatchTransport` (timestamp-sorted buffering) → fan-out to configured transports. The stamp is what
   lets a relay forward another app's logs without re-badging them as its own: `HttpTransport` rebuilds
   the envelope from the *relaying* app's identity, so per-log `source` is the only carrier that survives.
7. Transports ([src/runtime/logger/_transports/](src/runtime/logger/_transports/)) are built from the
   declarative `transports` list (server side) in `buildConfiguredTransports`: a `fileTransport()`
   entry → `FileTransport` (append + date/size rotation, dir defaults to `logs/`), any http/observe
   entry → `HttpTransport`. A bare install has none (console only). If the dev WebSocket is enabled,
   `WebSocketTransport` (live broadcast to subscribed peers, state persisted to Nitro KV) joins the
   fan-out. User array order is preserved.

**Server-side direct logging:** `getFrogger()` → `ServerFroggerLogger`
([src/runtime/logger/server/index.ts](src/runtime/logger/server/index.ts)) enqueues straight into
`ServerLogQueueService` (steps 6–7), stamping each row `SCRUB_HANDLED` since the logger's own scrub
pass has already run. It auto-captures the current H3 event via Nitro `asyncContext`
(`useEvent()`), reading incoming `traceparent`/`tracestate` so the first server log continues the
client's trace. `getFrogger` detects an event argument via h3's `isEvent()` brand check (either
argument position), never by sniffing a `context` property — `context` is a legal
`ServerLoggerOptions` field.

**Trace propagation:** `logger.getHeaders()` emits `traceparent` + `tracestate`. The
[trace-headers server plugin](src/runtime/server/plugins/trace-headers.server.ts) parses incoming
headers into `event.context.frogger`. Client↔server handoff means "last log on the client is the
parent of the first log on the server" (and vice-versa).

**Lifecycle logs:** [lifecycle server plugin](src/runtime/server/plugins/lifecycle.server.ts) sends one
`frogger.lifecycle` log at boot (`event: 'started'`, pid, instance id, version) and one on Nitro `close`
(`event: 'stopping'`, signal). Skipped in dev and prerender. A collector matches on that message, so do not
rename it. An uncaught exception's log carries `fatal: true`.

**A logger that has not logged yet reserves its first span id.** `getHeaders()` used to advertise
`lastSpanId`, but a child is SEEDED with its parent's span id, so calling it at the top of a span
(before that span logs) advertised the PARENT's row: the downstream request became a sibling of the
span instead of its child. `outgoingSpanId()` now returns `lastSpanId` only once `hasEmitted` is
true, and otherwise mints and caches `reservedSpanId`, which `generateTraceContext` consumes as the
next row's `spanId`. So the id handed downstream resolves to a real row as soon as anything logs on
that logger, the reservation is stable across repeated `getHeaders()` calls, and post-first-log
behaviour is byte-identical to before. `setTraceContext` and `reset()` both clear the pair.

Caveat worth knowing: a logger that advertises headers and then never logs (a span with no rows whose
span-end event is disabled or filtered below the logger level) leaves a dangling parent id, where the
old code pointed at a real but wrong row. That is deliberate: a correct tree with a visible gap beats
a silently mis-parented one, and observe reports dangling parents explicitly. Regression coverage is
the `outgoing trace headers (getHeaders)` describe in
[test/logger/span-parentage.nuxt.test.ts](test/logger/span-parentage.nuxt.test.ts).

## Metrics subsystem (opt-in, fully parallel pipeline)

`nuxt-frogger` also has a **metrics** subsystem under [src/runtime/metrics/](src/runtime/metrics/). It
is **off by default**, opt-in via `metrics: true | MetricsOptions`, and **never part of a preset**
(like `transports`). It is a structural parallel of the log pipeline that shares **zero body types and
zero mutable state** with it: separate wire type ([`MetricObject`](src/runtime/metrics/shared/types/metric.ts)
/ [`MetricObjectBatch`](src/runtime/metrics/shared/types/metric-batch.ts)), separate ingest route
(`/api/_frogger/metrics`), separate queues, separate transport union + factories, and a separate
`globalThis.__FROGGER_METRICS_STORE__` capture registry. When metrics are off, **nothing** is emitted
(no plugin/route/runtime-config keys/singleton) — verified inert.

- **v1 collects**: Web Vitals (LCP/CLS/INP/FCP/TTFB → gauges `web.vital.*`, timings in **seconds**,
  CLS unitless) via the `web-vitals` dependency, plus a per-batch device/network envelope.
- **Manual API** ([metrics/shared/api/](src/runtime/metrics/shared/api/)): `froggerMetrics`
  (`counter`/`gauge`/`histogram`/`timer`/`time`), auto-imported on **both** runtimes and registered
  ONLY when metrics are on, so a bare install never pulls the queue into either bundle. Three pieces:
  `build-metric.ts` (pure; returns `null` for a non-finite value, empty name or non-positive time,
  mirroring what an ingest would reject, so a doomed point is never queued), `facade.ts`
  (`createMetricsFacade(record, resolveStamp)`, both called per point and never at import time, with
  every path swallowing failures because recording must not break the code being measured), and
  `types.ts`. Bound per runtime in `metrics/app/utils/metrics.ts` and `metrics/server/utils/metrics.ts`.
- **Correlation**: a point carries `trace`/`session`/`user` and a `route` **label**, stamped at record
  time by the runtime binding. Server stamp order mirrors the ambient logger (active span logger, then
  `event.context.frogger`, then nothing, never a fabricated trace); client prefers an open span, else
  the ambient client logger. `user` is top-level and **never** a label (a user id in `labels`
  multiplies the series count by the user count); set it once via `setFroggerMetricsUser()`, not per
  point. Route is read at RECORD time, unlike the vitals collector which freezes it at init: CLS/INP
  report at page hide, so for a vital the init reading is the correct attribution, and the two must
  not share a helper. `correlate: false` opts one point out of all of it.
- **Span duration**: `spans: { metric: true }` records a `span.duration` histogram per span
  (labels `span`, `ok`), turning every existing `span()` call site into latency data with no
  call-site edit. The logger tree does NOT import the metrics tree: the metrics plugins register a
  sink into [shared/utils/span-metric-sink.ts](src/runtime/shared/utils/span-metric-sink.ts) and the
  logger reads it. `runSpanWithEvent` runs its timer whenever an `onEnd` exists, so pinning
  `{ level: 'debug', metric: true }` under a level-3 logger yields the histogram with the span-end
  row filtered before any transport. With no sink and no flag, `spanMetricEnd` returns `undefined`
  and the timer is skipped entirely, so a span costs exactly what it did before.
- **Cardinality model**: `labels` = indexed dims (rating, route **pattern**), `attr` = non-indexed
  detail (id, delta, navigationType); device context is transmitted **once per batch**, then
  denormalised onto each point at server ingest (`source`/`context`/`session`/`user`, `??=` so relay
  hops stay idempotent, and `source` is the **origin app**, matching `log.source`). Raw events stored,
  **aggregate on read**, never pre-aggregated at ingest (request summaries below are the opt-in exception).
- **Request metrics** (`metrics.requests`, off by default): [server/utils/request-recorder.ts](src/runtime/metrics/server/utils/request-recorder.ts)
  times each request from the `request` hook to the response's `finish`, never `afterResponse` alone:
  Nitro's error handler sends the response itself and h3 then skips `afterResponse`, so thrown 4xx/5xx
  would vanish. `text/event-stream` responses are skipped. Per-point mode records
  `http.server.request.duration` and drops unmatched routes. `requests.aggregate` instead folds into
  [shared/utils/request-aggregate.ts](src/runtime/metrics/shared/utils/request-aggregate.ts) and enqueues one
  `http.server.request.summary` per minute, method, route and status class each window (`summary`
  holds count/sum/min/max, millisecond buckets and the 3 slowest as exemplars). Summaries bypass the
  registry, so its 200-label cap does not apply; unmatched counts as `(unmatched)`, OPTIONS is skipped.
- **Scrubbing**: `labels`/`attr`/batch `context` pass through the log pipeline's own ruleset in
  `ServerMetricsQueueService.enqueueBatch` ([scrub-metric-batch.ts](src/runtime/metrics/shared/utils/scrub-metric-batch.ts)),
  the one hop every point crosses whether recorded locally or relayed. `LogScrubber.scrubRecord()` is
  the public entry that reuses the same rules, copy-on-write and depth bound. `name` is deliberately
  untouched (it is the series identifier and a compile-time constant at any sane call site) and so are
  `user`/`session`, matching how the log pipeline treats `ctx.user`.
- **Client** ([metrics/app/](src/runtime/metrics/app/)): `MetricsQueueService` (lazy via
  `getMetricsQueue(nuxtApp)`, `$froggerMetricsQueue` cache key), `collector/web-vitals.ts` (dynamic
  `import('web-vitals')` — client-only) + `collector/device.ts`, `session.ts` (decide-once sampling in
  `sessionStorage`), `plugins/metrics.client.ts` (captures the route pattern once at init; the page
  trace exemplar is resolved **lazily on the first vital** so setup never force-fires the one-shot
  `frogger:init` hook; flushes on `visibilitychange → hidden` + `pagehide` via `sendBeacon` with a
  `fetch(keepalive)` fallback; resets the per-page budget on SPA navigation). `maxEventsPerPage` is
  named for a page load, but a client-routed SPA has no page load after boot, so without that reset the
  cap is really per app **boot** and a long-lived tab goes silent; `web.vital.*` points are exempt from
  the budget entirely so a hot custom metric cannot take the five vitals down with it. The client queue
  also fans out to **client metric transports**
  (browser-direct observe: query auth, per-chunk bounded retry, beacon exit with `?key=` on the URL).
- **Server** ([metrics/server/](src/runtime/metrics/server/)): `ServerMetricsQueueService` (singleton,
  scrubs, **no aggregation**, raw fan-out; `enqueueMetric(metric)` is the single-point entry the manual
  API uses, `enqueueBatch` stays the relay path), `api/metrics.post.ts` (**must** read `text/plain`
  beacon bodies via `readRawBody` + `JSON.parse`, not `readBody`; stamps `context.ua`; shares the log
  rate-limit budget via `getFroggerRateLimiter().check(event)`), lifecycle plugin (drains the batch
  window on nitro `close`, log-queue parity). The route is registered at the **resolved**
  `metrics.public.endpoint` (no route when `false`).
- **Transports** ([metrics/_transports/](src/runtime/metrics/_transports/)): `IFroggerMetricsTransport`
  + `MetricsBatchTransport` (retyped `insertSorted`/`maxAge`/`maxSize`, plus `drain()`) +
  `MetricsFileTransport` (default dir `logs/metrics/`) + `MetricsMemoryTransport` +
  `MetricsHttpTransport` (the observe relay: rebuilds `{ metrics, app, meta }` with a fresh
  `processChain: [transportId]`, chunks via `splitMetricBatch` when caps are set, drops on non-429
  4xx, exponential backoff otherwise). Factories `metricFileTransport()` / `metricMemoryTransport()` /
  `metricObserveTransport({ url, key, client? })` (expands to header-auth server relay + query-auth
  browser-direct entries against `/api/observe/ingest/frogger/metrics`, caps 500 events / 950 KiB) in
  [metrics/shared/transports/factories.ts](src/runtime/metrics/shared/transports/factories.ts),
  re-exported from [module.ts](src/module.ts) + [options.ts](src/runtime/options.ts).
- **Config**: `resolveMetricsOptions()` in [metrics/shared/utils/resolve-metrics.ts](src/runtime/metrics/shared/utils/resolve-metrics.ts)
  (reuses the now-exported `normalizeToggle`); distinct server/client batch defaults
  (`DEFAULT_METRICS_BATCH` maxAge 15000 vs `DEFAULT_METRICS_PUBLIC_BATCH` maxAge 5000). Resolved into
  `ResolvedFroggerOptions.metrics: ResolvedMetricsOptions | false`; runtimeConfig split
  `public.frogger.metrics` (client) vs `frogger.metrics` (server transports) — present only when on.
- **Testing**: [src/testing/index.ts](src/testing/index.ts) adds `getCapturedMetrics({ store, ...matcher })`
  (store key is `store`, since `name` is the metric name), `clearCapturedMetrics`, `filterMetrics`,
  `flushFroggerMetrics`; [src/playwright/index.ts](src/playwright/index.ts) adds
  `useFroggerMetricsCapture(page)` (reads `postData()` — beacons are `text/plain`).

## Event channels, the combined route and the codec (opt-in)

A config with neither `channels` nor `ingest` registers and behaves as before.

**Channels** ([channels/](src/runtime/channels/)). `channels: { name: { delivery, client, scrub, batch } }`;
`log` and `metric` are reserved, and a bad entry **throws** at build (a channel carries records an app
relies on, so skipping one would lose them silently). Server API: `froggerChannel(name).emit/ingest/flush`
and `addChannelTransport(name, transport, { required })`. Client: `useFroggerChannel(name).emit`,
registered only when a channel is `client: true`. `setFroggerEventSender({ scope, send, exitHeaders })`
replaces the queue's `$fetch`; the queue keeps one buffer per scope, and exit headers turn the beacon
into a keepalive fetch ([app/queue.ts](src/runtime/channels/app/queue.ts)).

- [server/service.ts](src/runtime/channels/server/service.ts) owns delivery. `sync`: `required`
  transports are awaited one at a time first and a rejection propagates with no other destination
  given the row; then the other registered ones and memory/stdout, awaited, their failures counted
  (`dropped.transportError`) and not thrown. File and HTTP are fed from a buffer, so `emit` never
  waits on the network. `batch`: everything queues, and a retry goes to the failed transports alone.
- A channel's own `batch` fills in from the module's at build (`resolveChannels`), except
  `sortingWindowMs`, which becomes 0 so `maxAge` is the longest a row waits. It applies even when the
  module's `batch` is `false`.
- **A queued delivery runs outside every request's context** (`outsideRequest`): the batch holds many
  requests' rows, and the timer would otherwise carry the context, and the open transaction, of
  whichever emit armed it.
- **Registered transports run in the emitter's async context.** That is the contract that lets a
  database transport join an open transaction: do not move `sync` delivery behind a timer or queue.
- A declarative transport takes `channels ?? ['log']`
  ([takesChannel](src/runtime/shared/types/transports.ts)). It shares the instance the log queue
  built, so a file has one writer. `observe` and `shape: 'otlp-logs'` receive events as log rows
  ([to-log-row.ts](src/runtime/channels/shared/to-log-row.ts)): observe takes log batches only.
- Client log transports never receive channel rows: a browser-direct send would skip the guard.
- `data` is scrubbed with the module rules unless the channel sets `scrub: false`. A loss is warned
  with channel, transport and event names and the error message, **never row data**.
- `emit` stamps trace, session and route pattern from the request
  ([stamp.ts](src/runtime/channels/server/stamp.ts)), which needs `autoEventCapture`. `ingest`
  stamps none of them: the rows are about some other request.
- **Browser rows** ([server/ingest.ts](src/runtime/channels/server/ingest.ts)): validated, any claimed
  `user` removed, rows for a channel that is not `client` dropped, then the `frogger:ingest` hook runs for **every** channel
  before any is delivered, so a throw refuses the whole request.
- Draining rides the log queue: the service registers in
  [drain-registry.ts](src/runtime/shared/utils/drain-registry.ts), which `ServerLogQueueService.drain()`
  runs first, while the shared transports are still open.

**Combined route** ([server/api/ingest.post.ts](src/runtime/server/api/ingest.post.ts)) is a one-line wrapper of `handleIngestBatch` ([ingest-route.ts](src/runtime/server/utils/ingest-route.ts)), which `nuxt-frogger/ingest` also exports. Its `transformBatch` option rewrites a log batch after loop detection and before queueing; the queue keeps a row's own `source`, `resource`, `user` and `session`, so a rewrite that replaces identity sets them on each row. It dispatches on
the `logs` / `metrics` / `events` array. Metrics and channels register their handlers from their own
server plugins ([ingest-registry.ts](src/runtime/server/utils/ingest-registry.ts)), so the route never
imports a subsystem that is off. `ingest` set moves `public.endpoint` and the metrics endpoint onto
`ingest.path` unless the app chose its own; the `/api/_frogger/logs` and `/metrics` routes **stay
registered** for installed builds. `resolveIngest`
([resolve-channels.ts](src/runtime/shared/utils/resolve-channels.ts)): a client channel with no
`ingest` gets the default route `/api/_frogger/ingest` without moving logs onto it.

**Codec** ([shared/utils/codec.ts](src/runtime/shared/utils/codec.ts)): `f1.` +
base64url(deflate-raw(JSON)). Obfuscation only. Only posts to the app's own ingest path are encoded
([ingest-send.ts](src/runtime/shared/utils/ingest-send.ts)); a browser without `CompressionStream`
sends plain JSON; the server caps the inflated size as well as the received size. With
`public.baseUrl` set, the ingest path is the relay's, so the relay needs the same `ingest` config. A page exit cannot
await a compressor, so [pre-encoder.ts](src/runtime/shared/queue/pre-encoder.ts) encodes the front of
each queue as it fills, and whatever arrived since goes as plain JSON. `hashName` is cyrb53 base36 and
its output is **pinned by test**: apps store it.

**One batching core.** [batch-buffer.ts](src/runtime/shared/queue/batch-buffer.ts) holds ordering,
ceiling, scheduling, retry and drain for `BatchTransport`, the channel pipelines and the client event
queue. The older client log and metric queues do not use it yet.

## Directory guide (`src/runtime/`)

| Dir | What lives here | Start at |
| --- | --- | --- |
| `logger/` | Abstract base + client/server loggers; the `IFroggerLogger` contract | [base-frogger.ts](src/runtime/logger/base-frogger.ts), [types.ts](src/runtime/logger/types.ts) |
| `logger/_transports/` | `base`, `batch`, `file`, `http`, `memory`, `websocket` transports | [file-transport.ts](src/runtime/logger/_transports/file-transport.ts) |
| `logger/_reporters/` | Console reporter (terminal/devtools output) | [console-reporter.ts](src/runtime/logger/_reporters/console-reporter.ts) |
| `logger/other/` | `console-frogger`, `test-frogger` (lightweight variants) | [console-frogger.ts](src/runtime/logger/other/console-frogger.ts) |
| `app/` | Client composables, the client log queue, client plugins | [composables/useFrogger.ts](src/runtime/app/composables/useFrogger.ts) |
| `server/` | Ingest API, server log queue service, server plugins, `getFrogger` utils | [api/logger.post.ts](src/runtime/server/api/logger.post.ts) |
| `websocket/` | Dev WS handler, log handler, KV state layer, deduplicator | [log-handler.ts](src/runtime/websocket/log-handler.ts), [state/index.ts](src/runtime/websocket/state/index.ts) |
| `channels/` | Event channels: server delivery and ingest, the client queue and composable | [server/service.ts](src/runtime/channels/server/service.ts) |
| `scrubber/` | Sensitive-data redaction engine (regex rules, priorities, caching) | [index.ts](src/runtime/scrubber/index.ts) |
| `rate-limiter/` | Multi-tier rate limiting + KV layer + escalating blocks | [index.ts](src/runtime/rate-limiter/index.ts) |
| `app-info/` | Parse `app` option into `{ name, version }` | [parse.ts](src/runtime/app-info/parse.ts) |
| `shared/types/` | `LoggerObject`, `LoggerObjectBatch`, options, trace types | [log.ts](src/runtime/shared/types/log.ts), [batch.ts](src/runtime/shared/types/batch.ts) |
| `shared/utils/` | Trace headers, log-level parser, uuid (v7), config loader, resolver, batch splitter, span events, the monotonic clock (`now.ts`), the span metric sink | [resolve-options.ts](src/runtime/shared/utils/resolve-options.ts), [split-batch.ts](src/runtime/shared/utils/split-batch.ts) |
| `shared/queue/` | The batching core and the exit pre-encoder | [batch-buffer.ts](src/runtime/shared/queue/batch-buffer.ts) |
| `shared/transports/` | Declarative transport factories (`fileTransport`/`httpTransport`/`observeTransport`/`memoryTransport`) | [factories.ts](src/runtime/shared/transports/factories.ts) |
| `options.ts` | Re-exports `defineFroggerOptions` + transport factories (the `#frogger/config` alias) | [options.ts](src/runtime/options.ts) |

## Public API

**Client (auto-imported composables):**
- `useFrogger(options?: ClientLoggerOptions): IFroggerLogger` — main logger factory (fresh instance = fresh span).
- `frogger` — auto-imported **ambient** logger; a drop-in for `console.*` (variadic `log`/`info`/`warn`/`error`/`debug`/… plus `getHeaders`/`child`/`span`/`startSpan`/etc.). Backed by ONE app-scoped `ClientFrogger` (single span chain); inside `frogger.span(...)` it resolves to the active span's child instead. Impl: [app/frogger.ts](src/runtime/app/frogger.ts) (`getAmbientClientLogger`); shared facade [logger/ambient.ts](src/runtime/logger/ambient.ts); arg reconciliation [shared/utils/normalize-log-args.ts](src/runtime/shared/utils/normalize-log-args.ts) (trailing plain object → `ctx`, leading args → `msg`, `Error` → `ctx.error`). **Boot-context:** on first construction it stamps the static `context` object from `frogger.config.ts` (serialized into `public.frogger.context`), then fires the one-time `frogger:init` Nuxt hook with the logger so a client plugin can add dynamic base context (`frogger.addContext(...)`) that can't be serialized. The server ambient logger applies the same static `context` (per-request; no `frogger:init` hook there).
- `froggerMetrics` / `setFroggerMetricsUser()` (metrics on only) - the manual metrics API; see the
  metrics section above. Same names on the server.
- `useFroggerWebSocket()` — fluent dev-only live-log subscriber (`.channel().levels().types().sources().tags().onMessage().connect()`). Only registered when `websocket` **and** `serverModule` are enabled.

**Channels (opt-in, see above):** `useFroggerChannel`, `setFroggerEventSender` (client); `froggerChannel`,
`addChannelTransport` (server, also from `nuxt-frogger/transport`); the `FroggerChannels` interface
augmented on `nuxt-frogger`; `getCapturedEvents({ store, channel, name })` and
`clearCapturedEvents` in `nuxt-frogger/testing`.

**Server (auto-imported, Nitro):**
- `getFrogger(event?, options?)` / `getFrogger(options?, event?)` — ONE implementation ([server/utils/get-frogger.ts](src/runtime/server/utils/get-frogger.ts)) with both overload orders; h3's `isEvent()` brand check disambiguates the positions. When `autoEventCapture` is on (default), the event is grabbed via `useEvent()`; otherwise pass it explicitly. Inside `frogger.span(...)` it returns a child of the active span logger (continues the tree) instead of re-branching from the request root.
- `frogger` — auto-imported **ambient** logger; same drop-in `console.*` surface, backed by ONE per-request `ServerFroggerLogger` cached on `event.context.froggerAmbientLogger` (resolved via `useEvent()`, single span chain, trace-correlated with the client). Impl: [server/utils/frogger.ts](src/runtime/server/utils/frogger.ts). Resolution order: active span logger (see `span` below) → per-request cache → process-scoped fallback (outside a request / when `autoEventCapture` is off).
- `froggerMetrics` (metrics on only) - the same manual metrics API as the client, backed by
  `ServerMetricsQueueService.enqueueMetric`. Correlation resolves via the active span logger, then
  `useEvent()`, then nothing: a point from a cron task carries no fabricated trace.
- `HttpTransport` — class for forwarding logs to an external HTTP endpoint. Options gained `apiKeyLocation` (`'header'` default → `x-api-key`, `'query'` → `?key=`), `maxBatchEvents`/`maxBodyBytes` (outgoing batch splitting via [shared/utils/split-batch.ts](src/runtime/shared/utils/split-batch.ts)). Its retry loop is now live (see rough edges — the old body silently swallowed all send failures).
- `addGlobalTransport(transport)` / `createHttpTransport(endpoint|options)` — imperative transport registration ([server/utils/transport.ts](src/runtime/server/utils/transport.ts)).

**Declarative transport config** (importable from `#frogger/config` in `frogger.config.ts`, or from `nuxt-frogger` in `nuxt.config`; pure factories, no `#imports` — [shared/transports/factories.ts](src/runtime/shared/transports/factories.ts)):
- `fileTransport(options?)` → `{ type: 'file', ... }` — server-only rotated JSON-lines files. **The only way to enable file logging** (no longer a default).
- `httpTransport(options)` → `{ type: 'http', ... }` — a generic HTTP ingest destination.
- `observeTransport({ url, key, client?, server? })` → `{ type: 'observe', ... }` — a nuxt-observe deployment; the resolver expands it to the observe ingest contract (path `/api/observe/ingest/frogger`, `x-api-key` server-side, `?key=` browser-side, 500-event / ~950 KiB caps).
- `memoryTransport({ name?, server?, client? })` → `{ type: 'memory', ... }` — server-only in-memory capture for tests. `MemoryTransport` ([memory-transport.ts](src/runtime/logger/_transports/memory-transport.ts)) pushes every log into an array; a `name` shares that array through a `globalThis.__FROGGER_MEMORY_STORE__` registry so `getCapturedLogs({ name })` from `nuxt-frogger/testing` reads the same captures. `client: true` warns and is ignored (server-only for v1, matching `file`).
- Each factory returns a plain serializable tagged object (survives `structuredClone` / `runtimeConfig`). The resolver ([resolve-options.ts](src/runtime/shared/utils/resolve-options.ts)) switches on `type` (untagged = `http`, backward compat) and splits entries into `transports.server` (`ResolvedServerTransport` union of file + http + memory) and `transports.client` (`ResolvedHttpTransport`). Untagged `{ url, apiKey }` objects still work.

**Testing subpaths** (not auto-imported; imported directly by test files, packaged as separate `dist/` entries via [build.config.ts](build.config.ts); the tooling deps are optional peers):
- `nuxt-frogger/testing` ([src/testing/index.ts](src/testing/index.ts)) — Vitest helpers built on the memory transport. Pure at import time (Nuxt `#imports` and `vitest` are reached only via dynamic import). Exports `MemoryTransport`/`memoryTransport` (re-export), `getCapturedLogs(opts?)` + `clearCapturedLogs(name?)` (read/clear the named registry store), `filterLogs(logs, matcher)` (the shared `{ level, type, msg, ctx, traceId }` predicate), `flushFrogger()` (drains `ServerLogQueueService` — pair with `batch: false`), `registerFroggerMatchers()` (opt-in `expect.extend({ toHaveLogged })` + a `vitest` type augmentation), and `froggerTestRuntimeConfig()`/`stubFroggerFetch()` (the `useRuntimeConfig()` value + `$fetch` stub the in-repo `*.nuxt.test.ts` files build by hand — note `mockNuxtImport` is a compile-time macro that must stay at the test-file top level).
- `nuxt-frogger/playwright` ([src/playwright/index.ts](src/playwright/index.ts)) — Playwright fixtures. Imports only `@playwright/test` + the pure `filterLogs`. Exports `FROGGER_INTERNAL_PREFIX` (the stable `🐸 Frogger` tripwire string from [internal-log.ts](src/runtime/shared/utils/internal-log.ts)), `useFroggerCapture(page, opts?)` (routes the client→server batch POSTs, decodes encoded ones, `route.fallback()`s so two captures can share the combined route, and exposes `getLogs`/`getBatches`/`waitForLog`/`expectLog`/`clear`), and an extended `test`/`expect` with a `froggerCapture` fixture plus an opt-in `failOnFroggerInternalErrors` tripwire fixture.
- Cross-dir imports in these two files carry explicit `.js` extensions on purpose: mkdist leaves out-of-entry specifiers verbatim, and the built output must resolve under plain Node ESM (Playwright loads it that way).

**The logger contract** — [`IFroggerLogger`](src/runtime/logger/types.ts) (identical on client + server):
- Levels (consola-based): `fatal`/`error` (0), `warn` (1), `log` (2), `info`/`success`/`fail`/`ready`/`start` (3), `debug` (4), `trace` (5), plus `silent` (-999), `verbose` (999), and dynamic `logLevel(type, msg, ctx)`.
- Context: `addContext(ctx, { overwrite? })` / `setContext` / `clearContext`. `addContext` deep-merges via `defu`; incoming wins on key conflicts by default (`defu(ctx, existing)`, last-write-wins) so re-stamped keys like `route`/`user` update instead of freezing, and `{ overwrite: false }` flips to `defu(existing, ctx)` (fill only unset keys). `setContext` replaces wholesale; `clearContext` empties.
- Children: `child(options)` (snapshot context; explicitly passed `context` keys override inherited ones) and `reactiveChild(options)` (live-inherits parent context via a Vue `computed`).
- Spans: `span(name, fn)` runs `fn` with a named child installed as the **active logger** — every ambient `frogger.*` call (and `getFrogger()`) inside `fn`, however deeply nested, resolves to that child, so logs auto-nest under the span; restored on exit, nestable, concurrency-safe on the server. `span(name, fn, options?)` takes an optional third argument (`{ metric?, labels? }`) to record a
  `span.duration` histogram for that one span. `startSpan(name, options?)` returns the same named child (with `ctx.span = name`) to hold and pass around manually, without changing the active logger. `span()` also emits ONE **span-end event** per span (msg = span name, `ctx.spanEvent: 'end'`, `durationMs`, `ok`), OTel-style, so a span is visible even when nothing logs inside it; configured by the `spans` module option (default `{ level: 'info', metric: false }`, `false` disables).
  `metric: true` adds the duration histogram; read back out of runtime config by `spanEventsFromConfig`,
  which tolerates a config written by an older build rather than casting. The thrown error is never attached to the event. Impl: [shared/utils/span-events.ts](src/runtime/shared/utils/span-events.ts); tests: the span-end describe in [test/logger/span-parentage.nuxt.test.ts](test/logger/span-parentage.nuxt.test.ts). Mechanism: [logger/active-context.server.ts](src/runtime/logger/active-context.server.ts) (`AsyncLocalStorage` from `node:async_hooks`) / [logger/active-context.client.ts](src/runtime/logger/active-context.client.ts) (module variable, best-effort under interleaved async). The `.server` file must NEVER be imported (even transitively) from client-bundled code — impl is selected by import site.
- Reporters: `addReporter` / `removeReporter` / `getReporters` / `clearReporters`.
- Tracing: `getHeaders(customVendor?)` (see the span-id reservation note above). Plus `reset()`.

**Signature:** `info(message: string, context?: object)` — message first (a static human string), context object second (dynamic data). The emitted record is `LoggerObject` ([src/runtime/shared/types/log.ts](src/runtime/shared/types/log.ts)): `{ time, lvl, type, msg, ctx, tags?, env, source?, trace }`. `ctx` is typed `Record<string, any>` (untyped).

## Configuration

Sources, in precedence order: `frogger.config.ts` > `nuxt.config` `frogger` key > defaults.
1. `frogger.config.ts` at project root via `defineFroggerOptions({...})` (imported from `#frogger/config`). Loaded by [src/runtime/shared/utils/frogger-config.ts](src/runtime/shared/utils/frogger-config.ts); dev watches it and hard-restarts on change.
2. The `frogger` key in `nuxt.config.ts`.
3. Defaults + preset expansion — **all** owned by `resolveFroggerOptions` in [src/runtime/shared/utils/resolve-options.ts](src/runtime/shared/utils/resolve-options.ts). The `defineNuxtModule` `defaults` block is intentionally **empty** so the resolver can tell user-set keys apart from defaults (see C1/C2 note below). setup() does `defu(froggerConfig, nuxtConfig)` then `resolveFroggerOptions(...)`.

`ModuleOptions` top-level keys ([src/runtime/shared/types/module-options.ts](src/runtime/shared/types/module-options.ts)):
`preset` (`'minimal' | 'standard' | 'full'`, default `minimal`), `clientModule`, `serverModule` (`{ autoEventCapture }`),
`app` (string | `{ name, version }`), `transports` (`FroggerTransportConfig[]`), `batch`, `rateLimit`, `websocket`, `scrub`,
`errorCapture` (`boolean | { client, server }`), `consoleOutput` (`boolean | { client, server }`, default
`true`/`true` — mirrors *application* logs to the console; not preset-controlled), and `public` (`endpoint` — `string | false`, `false`
disables the client POST to the app's own route; `baseUrl`, `batch`). Minimal config is just adding
`'nuxt-frogger'` to `modules` — that yields **console only** (preset `minimal`, no persistent
transport). File logging and remote forwarding are opt-in via `transports` (see invariants below).

**Removed:** the top-level `file` module option (hard-removed). Use `fileTransport({...})` in
`transports` instead; the resolver warns if a legacy `file` key is still present. `runtimeConfig.frogger.file`
is gone too (nothing consumed it in the `getFrogger` utils — those reads were dead weight and were dropped).

## Key invariants & gotchas (read before changing behavior)

- **The log route is `/api/_frogger/logs`** (registered in [src/module.ts](src/module.ts)). The default public `endpoint` constant points at it (unless `ingest` is set); the route stays registered even when `public.endpoint: false` disables the client POST (server-side `getFrogger`/relay still works).
- **File logging is opt-in.** A bare install constructs NO `FileTransport` and writes no `logs/` directory — logs go to console only. Add `fileTransport()` to `transports` to restore file behaviour. When `transports.server` and `transports.client` are both empty, the module emits a one-time dev warning that logs aren't persisted (skippable if you register a transport imperatively via `addGlobalTransport()`).
- **Presets never controlled file logging.** `FROGGER_PRESETS` only toggle scrub/rateLimit/websocket/errorCapture; the minimal→full ladder is orthogonal to `transports`.
- **Console output and transport delivery are independent paths.** The `ConsoleReporter` is registered via `addReporter()` (so it shows up in `getReporters()`); the batch/transport path is a *separate* consola reporter added directly in the `BaseFroggerLogger` constructor and never enters `customReporters`. Silencing the console therefore cannot drop a log from a transport. `consoleOutput` resolves as **per-logger option > module config > `true`** — note `?? ` semantics, not `!== false`, so an explicit per-logger `true` can re-enable the console under a module-wide `false`.
- **Never hardcode `consoleOutput` into a logger's inherited `this.options`.** `ClientFrogger.createChild` builds children from `defu(options, this.options)`, so any literal placed there becomes an *explicit* per-logger value on every child, span and `startSpan` — outranking the module config. `ClientFrogger` must copy the already-resolved `this.consoleOutput` (assigned by the base constructor) *after* the `...options` spread. Regression coverage: [test/logger/console-output.nuxt.test.ts](test/logger/console-output.nuxt.test.ts).
- **`import.meta.server` is the wrong client/server discriminator for loggers.** `ClientFrogger` also runs during the SSR render pass. Which side of a per-runtime option applies is decided by `BaseFroggerLogger.getConsoleScope()`, overridden in `ServerFroggerLogger`. It is called from the base constructor, so it resolves off the prototype and must not touch subclass fields.
- **One logger instance = one trace span.** Docs explicitly tell users *not* to share a single logger app-wide; create one per component/route/util ([docs/getting-started.md](docs/getting-started.md#L451)). Span/parent IDs advance per log via `generateTraceContext` ([base-frogger.ts](src/runtime/logger/base-frogger.ts#L105)).
- **The live-stream WebSocket handler is registered ONLY in dev** ([src/module.ts](src/module.ts#L345)). There is no production log-reading path — storage is rotated JSON-lines files on disk; there is no query/search API and no viewer UI.
- **Heavy subsystems are OPT-IN (as of Theme C1/C2)**: rate-limiter, scrubber, websocket (the experimental Nitro `websocket` flag + dev handler), and client+server global error capture are **off** unless enabled (`true`/object, or via `preset: 'standard'`/`'full'`). A bare install / `preset: 'minimal'` = console + client+server batching only (no persistent transport). The resolver normalizes each subsystem to `false`-or-full-object; `preset: 'full'` reproduces the old always-on behaviour. When off, a subsystem registers no plugin/handler/flag and constructs no singleton. (Note: client+server **batching** is core and stays on.)
- **Per-logger `scrub` overrides module config** ([base-frogger.ts](src/runtime/logger/base-frogger.ts#L53)): `scrub: false` disables scrubbing for that logger, a `ScrubberOptions` object **replaces** the module rules wholesale (compose module rules back in explicitly via `defineScrub().use(...)`), and `true`/unset inherits the module config. In `createChild` (both runtimes) child options win over the parent's via `defu(options, this.options)`, EXCEPT `scrub`, which is replaced rather than defu-merged — defu would concatenate the two configs' rule arrays. In `getFrogger`/`useFrogger`, caller options win over runtime config. Regression tests: [test/logger/scrub-options.nuxt.test.ts](test/logger/scrub-options.nuxt.test.ts).
- **The scrubber NEVER mutates the caller's data** ([scrubber/index.ts](src/runtime/scrubber/index.ts) `scrubValue`). `createLoggerObject` only shallow-spreads `ctx`, so nested objects and persisted global-context values are still shared references with the developer's object. `scrubValue` therefore copies-on-write: an unchanged subtree is returned by reference (shared), and only the spine of nodes leading to a redacted value is shallow-cloned (prototype-preserving); `scrubLoggerObject` then swaps the scrubbed copy into `logObj.ctx`. This fixed a bug where redaction leaked back into the object passed to the logger (and stuck permanently on global context). Cycle-safe via a per-call `WeakSet`. Regression tests: the "Never mutates the caller input" block in [test/scrubber.test.ts](test/scrubber.test.ts).
- **Errors in ctx are flattened before scrub/transport** ([shared/utils/normalize-errors.ts](src/runtime/shared/utils/normalize-errors.ts), applied in both `createLoggerObject`s). `Error` fields are non-enumerable, so without this `{ error: err }` JSON-serialises to `{}` at the transport. The walk is copy-on-write (caller's graph never mutated), cycle-safe, keeps enumerable own props (pg/ofetch `code`/`statusCode`), serialises `cause` chains depth-bounded, and stamps each Error (non-enumerable symbol) as already-logged. The ambient positional-Error path reuses the same serialiser.
- **Server error capture dedupes by default** (`errorCapture.server.dedupe`, default `true`): the Nitro `error` hook skips an error (or an `H3Error` whose `cause`) already stamped as logged by a handler's own catch, so a caught-and-logged error is reported once, with the handler's richer context winning.
- **Scrub rule `priority` decides across BOTH pattern kinds** (exact string vs regex); an exact match wins only ties ([scrubber/index.ts](src/runtime/scrubber/index.ts) `findRule`). Before v0.2 an exact match beat any regex regardless of priority. Tests: the "Priority across pattern kinds" block in [test/scrubber.test.ts](test/scrubber.test.ts).
- **Shutdown/crash paths drain, never sleep.** `BatchTransport.flush()` deliberately holds back logs younger than `sortingWindowMs`; `BatchTransport.drain()` / `ServerLogQueueService.drain()` bypass that and empty everything (then force-flush downstream transports). `uncaughtException`, SIGTERM/SIGINT (global-error plugin) and the Nitro `close` hook (log-queue plugin) all await `drain()` (time-capped) before exiting — previously they slept a fixed 0.5-1s without flushing, so fatal lines died in the 15s batch buffer.
- **Singletons + lazy init**: `ServerLogQueueService` and `WebSocketTransport` are process singletons; the WS KV state layer loads lazily and degrades gracefully to `null` if `useStorage()` isn't ready.
- **Experimental Nitro flags** are enabled by the module: `asyncContext` (for `getFrogger()` event capture) and `tasks`; `websocket` when WS is on ([src/module.ts](src/module.ts#L222)).

## Known rough edges (so you don't trip over them)

These are the current pain points; an improvement plan lives in [ROADMAP.md](ROADMAP.md).
- ~~**Console noise**~~ / ~~**Build/startup spam**~~ — **RESOLVED (Theme A)**. All internal `console.*` diagnostics now route through a leveled internal channel ([shared/utils/internal-log.ts](src/runtime/shared/utils/internal-log.ts), `froggerInternal.error/warn/info/debug`), gated by the `verbose` / `logLevel` module options (default `warn` in dev, `silent` in production). The `🐸 FROGGER` build banners are gated too: dev prints **one** "Ready to log" line, production prints nothing. NOTE: the `ConsoleReporter` and the `console-frogger` fallback still call `console.*` directly — that is the user's *log output* (product), not internal chatter, so it is NOT gated by `verbose`/`logLevel`. It is instead gated by the separate `consoleOutput` module option (see below). When adding new runtime diagnostics, use `froggerInternal.*`, not `console.*`.
- **Durations are monotonic, timestamps are not.** Every elapsed-time measurement goes through
  [shared/utils/now.ts](src/runtime/shared/utils/now.ts) (`performance.now()` with a `Date.now()`
  fallback), because wall-clock has 1ms granularity and steps under NTP correction, so a
  sub-millisecond span used to read as `0` and a backwards step could produce a negative duration.
  `LoggerObject.time` and `MetricObject.time` stay on `Date.now()`: they are compared across machines.
- ~~**Type debt around runtime config**~~ — **RESOLVED**. The resolved config shape is declared once in [shared/types/runtime-config.ts](src/runtime/shared/types/runtime-config.ts), which `module.ts` writes against and every reader reads through `useFroggerConfig()` / `useFroggerServerConfig()` ([shared/utils/use-frogger-config.ts](src/runtime/shared/utils/use-frogger-config.ts)). `@ts-ignore` is down from 75 to ~30, and the remainder are `#imports` macros and `FetchError` shapes, not config casts. An eslint rule bans new `@ts-ignore` under `src/runtime/`. `LogContext` stays `any` deliberately — it is a drop-in for `console.*`.
- ~~**getFrogger duplication**~~ — **RESOLVED**. `auto.ts` and `manual.ts` were byte-identical apart from overload order; there is now one `get-frogger.ts`, registered unconditionally. There is no runtime branch on `autoEventCapture` and there should not be: `module.ts` sets `nitroConfig.experimental.asyncContext = autoEventCapture`, so with it off Nitro has no async context, `useEvent()` throws, and the logger falls back to a fresh trace. **The option genuinely works, structurally** — do not "fix" it.
- ~~**HttpTransport silently swallowed send failures**~~ — **RESOLVED**. `performHttpRequest` caught every error and only logged `H3Error` (which `$fetch` never throws — it throws `FetchError`), never rethrowing, so `handleSendFailure` (the whole retry machinery) was dead code. It now rethrows; `sendChunk`/`handleSendFailure` classify: a non-429 4xx drops immediately (deterministic client error), 429/5xx/network back off up to `maxRetries`. Behavioral change (silent drop → retry-then-drop); covered by tests.
- **Test coverage** now includes the previously-untested trust boundaries: [test/module-setup.test.ts](test/module-setup.test.ts) (the module's conditional wiring — run it before adding a branch to `module.ts`), [test/server/log-ingest.nuxt.test.ts](test/server/log-ingest.nuxt.test.ts) (the ingest handler), [test/rate-limiter/identifiers.test.ts](test/rate-limiter/identifiers.test.ts), [test/transports/file-transport.test.ts](test/transports/file-transport.test.ts) (rotation) and [test/websocket/transport.test.ts](test/websocket/transport.test.ts). Still thin: the end-to-end client→server flow, and `websocket-transport.ts` beyond channels/filters/throttling.

## Conventions

- 2-space indent, LF, ESM, TypeScript. ESLint via `@nuxt/eslint-config` flat config ([eslint.config.mjs](eslint.config.mjs)).
- Class-based runtime with abstract `BaseFroggerLogger`; transports/reporters implement small interfaces.
- Commits: Conventional Commits (drives `changelogen`). Releases are `chore(release): vX.Y.Z`.
- When you add runtime files, remember they must be wired in [src/module.ts](src/module.ts) (auto-imports, plugins, server handlers) to be exposed.


## Invariants worth knowing before you change anything

These are decisions, not accidents. Each one has a failure mode behind it.

- **`session`, `user` and `route` are top-level fields on `LoggerObject` and are NEVER scrubbed.**
  They are the reader's index keys. `ctx` is user-owned and IS scrubbed. Do not "fix" the
  inconsistency by scrubbing them: it would break every join a backend can do while protecting
  nothing.
- **A metric's kind is locked at first use, and label cardinality is bounded at 200 combinations
  per name.** A kind conflict drops the point; an overflow keeps the VALUE and replaces the labels
  with `{ overflow: true }` (OTel's algorithm — never silently drop a measurement).
- **Each logger owns ONE stable `spanId` for its lifetime.** Every row it emits carries that id;
  `parentSpanId` names the span that created it. Do not re-mint per log — that is the bug 0.2.0
  fixed, and it is what makes "the logs inside this span" expressible.
- **A rate-limit key must never be derived from an unauthenticated header.** `trustProxy` defaults
  to `false` for the same reason.
- **`froggerInternal.always.*` is the data-loss channel and bypasses the level gate.** Everything
  else is chatter and is correctly silent in production. Use `always` ONLY where data was, or is
  about to be, dropped.
- **`meta.schema` versions the wire format.** Bump it on a field removal or a semantic change;
  additive fields do not bump it. The format is documented at
  [docs/reference/wire-format.md](docs/reference/wire-format.md) and nuxt-observe consumes it.
- **Route labels are always the matched PATTERN, never a raw path.** If no pattern is available,
  drop the measurement. A raw URL is unbounded cardinality.
- **The logger tree must not import the metrics or channels trees.** Cross-tree communication goes through the
  sink indirections in [shared/utils/](src/runtime/shared/utils/): `span-metric-sink.ts`,
  `span-sink.ts`, `identity-sink.ts`. Metrics are opt-in and must stay out of a bare install's
  bundle.
- **`docs/configuration.md`'s ModuleOptions block is GENERATED** by
  [scripts/generate-config-docs.mjs](scripts/generate-config-docs.mjs) from
  `src/runtime/shared/types/module-options.ts`. Edit the type, then run `pnpm docs:generate`.
