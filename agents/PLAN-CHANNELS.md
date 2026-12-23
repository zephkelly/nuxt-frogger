# nuxt-frogger 0.2: event channels, one ingest route, a body codec

Asked for by paincoach's audit log (`paincoach/docs/_building/audit-log/`, design sections "frogger:
channels" and "frogger: one neutral ingest route and an encoded body"). Everything here is generic:
frogger knows channel names, delivery, transports and the wire row. It knows nothing about actors,
reasons or any database.

## What it adds

1. **Channels.** Named, typed event streams beside logs and metrics.
2. **One ingest route** at a path the app chooses, for logs, metrics and channel events.
3. **A body codec** (`nuxt-frogger/codec`), used by the client queues and usable by the app.

A config with neither `channels` nor `ingest` behaves exactly as 0.1.30 does.

## Public API

```ts
// nuxt.config
frogger: {
    channels: {
        audit:    { delivery: 'sync', client: false, scrub: false },
        activity: { delivery: 'batch', client: true },
    },
    ingest: { path: '/api/v2/q', encode: true },   // 'always' also encodes in dev
    transports: [observeTransport({ url, key, channels: ['log', 'audit'] })],
}

// server plugin
addChannelTransport('audit', { name: 'audit-pg', deliver: rows => insert(rows) }, { required: true })

// typing
declare module 'nuxt-frogger' {
    interface FroggerChannels {
        audit: { 'clinician.bind': { target: string } }
    }
}

// server
const receipt = await froggerChannel('audit').emit('clinician.bind', { target })
await froggerChannel('activity').ingest(rows, { stamp: { user } })

// client
useFroggerChannel('activity').emit('habit.ticked', { habit })

// guard for client channel rows, in a server plugin
nitroApp.hooks.hook('frogger:ingest', (ctx) => { ctx.rows = ctx.rows.map(stamp) })

// codec
import { encodeBody, decodeBody, hashName, canEncodeBody } from 'nuxt-frogger/codec'
```

## Behaviour

### Channels
- Options: `delivery` (`'batch'` default, `'sync'`), `client` (default false), `scrub` (default true,
  applies the module's scrub rules to `data`), `batch` (its own batching, below). Names are `^[a-z][a-z0-9_-]*$`; `log` and `metric`
  are reserved.
- Wire row `EventObject { id, time, channel, name, data, trace?, source?, session?, user?, route? }`,
  batch `EventObjectBatch`, schema `frogger.events/1`. A row with no request behind it carries no
  `trace`: never a fabricated one.
- `sync`: `emit` calls `deliver` in the caller's async context, never through a queue, so a database
  transport joins the open transaction. `required` transports run first, one after another; a
  rejection rejects `emit` and no other transport sees the row. Every other transport's rejection is
  counted in `getFroggerHealth()` and logged on the `always` channel (name, channel, event and error
  message only, never the row).
- `emit` resolves to `{ id, delivered }`, the names of the transports that accepted the row before it
  resolved, so a caller can insist on one that must have been registered.
- `batch`: `emit` queues and resolves at once. Failed transports alone are retried. `required` on a
  batch channel throws at registration.
- A channel's `batch` fills in from the module's, except `sortingWindowMs`, which becomes 0. It
  applies even when the module's `batch` is `false`. `froggerChannel(name).flush()` sends what is
  queued now.
- A queued delivery runs outside every request's async context: a batch mixes requests, so it must
  not join the transaction of the one whose emit armed the timer.
- Drain on Nitro `close` and on the crash paths the log queue already drains on.

### Transports
- Declarative transports gain `channels` (default `['log']`), so nothing changes for existing config.
  They never make a `sync` emit wait on the network.
- What each receives on a channel: memory, file and stdout get the `EventObject`; `httpTransport`
  posts an `EventObjectBatch`; `observeTransport` and `shape: 'otlp-logs'` get each row as a log row
  (`msg` = name, `ctx` = `{ channel, data }`), because observe accepts log batches only.
- Client transports never receive channel rows: a browser-direct send would skip the guard.

### Ingest and encoding
- `ingest` set: logs, metrics and events post to `ingest.path` (default `/api/_frogger/ingest`).
  `public.endpoint: false` still disables logs, and a custom `public.endpoint` still wins.
- The `/api/_frogger/logs` and `/metrics` routes stay registered for installed builds.
- Envelope `f1.` + base64url(deflate-raw(JSON)), sent as `text/plain`. A body without the prefix is
  read as JSON. Received and inflated sizes are both capped at 1 MiB.
- Only posts to the app's own ingest path are encoded. Client transports stay plain.
- A browser with no `CompressionStream` sends plain JSON.
- Exit beacons send bytes encoded as the queue filled; anything newer goes as plain JSON.
- `frogger:ingest` gets `{ event, channel, rows }` for client channel rows. It may mutate `rows`
  (filter, stamp) or throw to refuse the whole request. All channels are guarded before any row is
  delivered. Rows on a channel that is not `client: true` are dropped and counted.
- Obfuscation, not encryption: the decoder ships in every bundle.

### Codec
`hashName(name, { salt })` is cyrb53 in base 36. Its output is pinned by test: apps store it.

## One pipeline

`shared/queue/batch-buffer.ts` holds buffering, ceiling, scheduling, retry and drain. The log
`BatchTransport`, channel batch delivery, the background feed of declarative transports on a sync
channel and the client event queue are all instances of it. The log and metrics **client** queues
keep their own code (HANDOFF R36, not this plan) but share one sender with the event queue, so
encoding and beacons exist once.

## Steps

- [x] 1. Codec, `./codec` subpath.
- [x] 2. `BatchBuffer`, `BatchTransport` moved onto it.
- [x] 3. Channel types, options, resolver, runtime config, module wiring.
- [x] 4. Server channels: emit, ingest, transports, adapters, drain, testing helpers.
- [x] 5. Ingest route, decode, guard hook.
- [x] 6. Client: encoded sends, pre-encoded exit, `useFroggerChannel`.
- [x] 7. Playwright capture decodes, AGENTS.md, README.
- [x] 8. Build the package, typecheck an augmentation against `dist`, run the playground.
- [x] 9. VitePress docs (`wire-format.md`, `configuration.md`, a channels guide): ask first.

Steps 1-9 done 2026-12-23 (owner asked for the full docs). Release, by the owner: commit first, then `pnpm release minor` (0.2.0).

## Not here
- A generic core for the log and metrics client queues (R36).
- The existing `BatchTransport` retry re-sending to transports that already stored a batch (R32).

## As built

Checked 2026-12-23: 1872 tests and `vue-tsc` pass; the package builds; a `FroggerChannels`
augmentation typechecks against `dist`; a throwaway app ran the server path over HTTP and the client
path (encoded batch and encoded exit beacon) in headless Chromium.

- The playground builds. Its `vue-tsc` fails on `callServerSpans` in `pages/ambient.vue`, which is
  used and never defined: older than this work, left as is.
- A browser's claimed `user` is dropped at ingest, so only the guard hook can set one.
- `traceFromLogger` and `routePatternOf` moved to `shared/utils/` so channels pull no metrics code.
- The log and metrics routes now share their handling with the combined route
  (`log-ingest.ts`, `metric-ingest.ts`, `read-ingest-body.ts`).
- `HttpTransport` sends events through the same retry and drop code as logs.
- A transport that lists only channels is still built and closed by the log queue.
- The Playwright captures use `route.fallback()`, so two can watch the combined route.
- With `public.baseUrl`, the relay needs the same `ingest` config, and needs it first.
- `fileTransport()` now takes every file transport option; it refused `channels` and `minLevel`.

Added 2026-12-24 (per-channel `batch`, `flush()`, delivery outside the request): 1883 tests and
`vue-tsc` pass. A packed build in a throwaway app delivered on the channel's own 1 s timer, and lost
none of 120 events when stopped with a batch queued. `docs/guides/channels.md` covers these and
`setFroggerEventSender` (owner asked, 2026-12-24).
