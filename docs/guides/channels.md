# Event channels

A channel is a named stream of typed events that runs beside logging and
metrics: an audit trail, product analytics, a billing ledger. Frogger delivers
the events to the transports you give each channel. What they mean, and where
they are stored, is yours.

Channels are **off by default**. An app with neither `channels` nor `ingest`
registers nothing extra.

## Declare a channel

```ts
// nuxt.config.ts
export default defineNuxtConfig({
    modules: ['nuxt-frogger'],
    frogger: {
        channels: {
            audit: { delivery: 'sync', scrub: false },
            activity: { client: true },
            usage: { batch: { maxAge: 1000 } },
        },
    },
})
```

| Option | Default | Meaning |
| --- | --- | --- |
| `delivery` | `'batch'` | `'sync'` makes `emit` wait for your transports. `'batch'` queues and resolves at once |
| `client` | `false` | Whether a browser may emit on it |
| `scrub` | `true` | Apply the module's [scrub rules](./scrubbing.md) to `data` |
| `batch` | the module's `batch` | This channel's own [batch timing](#batch-timing) on the server |

Names are lowercase letters, digits, `-` and `_`. `log` and `metric` are
reserved. A bad entry fails the build, so a channel is never left out in
silence.

## Emit

```ts
// server: auto-imported
const receipt = await froggerChannel('audit').emit('invoice.void', { invoiceId })
// { id: '0192f0c1-...', delivered: ['db'] }
```

```ts
// client: auto-imported when a channel is `client: true`
const activity = useFroggerChannel('activity')
activity.emit('screen.opened', { screen: 'home' })
```

A server emit takes the trace, session and route pattern of the current request
or span. Outside one (a task, startup) the event has no trace. Reading the
request needs `autoEventCapture`, which is on by default.

`emit` also accepts `{ time }`, and on the server `{ user }`.

To hand on rows you parsed yourself, such as a legacy endpoint's body, use
`ingest`. Malformed rows are skipped:

```ts
await froggerChannel('activity').ingest(rows, { stamp: { user } })
// { accepted: 3, delivered: [] }
```

## Batch timing

A `batch` channel follows the module's `batch`, which by default can hold an
event for 15 seconds. Give a channel its own when that is too long, or too soon:

```ts
channels: {
    usage: { batch: { maxAge: 1000, maxSize: 50 } },
}
```

Here an event waits a second at most, or less once 50 are queued. Options you
leave out come from the module's `batch`, except `sortingWindowMs`, which
becomes `0`. The channel is batched even if the module sets `batch: false`.

This is the server's queue. The browser's follows `public.batch`.

A batch holds events from many requests, so your transport's `deliver` runs
outside all of them: `useEvent()` finds no request there, and a database write
joins no request's transaction. Use `delivery: 'sync'` when it has to.

To deliver what is queued now, call `flush`:

```ts
await froggerChannel('usage').flush()
```

`flush` makes one attempt, and events a transport refuses then are not retried.
You do not need it at shutdown: Frogger empties every channel when Nitro closes.

## Type the events

```ts
declare module 'nuxt-frogger' {
    interface FroggerChannels {
        audit: {
            'invoice.void': { invoiceId: string }
        }
    }
}
```

A declared channel accepts only its event names, each with its data. Channels
you have not declared accept anything.

## Transports

### Your own

```ts
// server/plugins/audit.ts
export default defineNitroPlugin(() => {
    addChannelTransport('audit', {
        name: 'db',
        deliver: events => db.insert(auditTable).values(events),
    }, { required: true })
})
```

`addChannelTransport` returns a function that removes the transport. It is also
exported from `nuxt-frogger/transport`.

On a `sync` channel, `deliver` runs in the async context of the code that called
`emit`, so a database transport can join a transaction that is already open.

- A **required** transport runs first. If it fails, `emit` rejects and no other
  transport receives the event. Only a `sync` channel can have one.
- Any other transport that fails is counted in `getFroggerHealth()` as
  `transportError` and warned about. `emit` still resolves.

`delivered` names the transports that had accepted the event when `emit`
resolved. If an action must not happen unrecorded, check yours is there: a
transport that was never registered cannot fail.

```ts
const { delivered } = await froggerChannel('audit').emit('invoice.void', { invoiceId })
if (!delivered.includes('db')) throw createError({ statusCode: 503 })
```

On a `batch` channel `delivered` is empty, and a retry goes only to the
transports that failed.

### Declarative

A transport in `transports` receives logs only, unless it lists channels:

```ts
transports: [
    fileTransport({ channels: ['audit'] }),
    observeTransport({ url, key, channels: ['log', 'audit'] }),
]
```

| Transport | What it receives |
| --- | --- |
| `fileTransport`, `stdoutTransport`, `memoryTransport` | The event, one JSON object each |
| `httpTransport` | An [event envelope](../reference/wire-format.md#the-event-envelope) |
| `observeTransport`, `shape: 'otlp-logs'` | A log row: `msg` is the name, `ctx` is `{ channel, data }` |

File and HTTP transports are fed from a buffer, so `emit` never waits on the
disk or the network for them. Browser-side (`client: true`) log transports never
receive events.

## Guard what browsers send

Anyone who can reach your app can post an event. Every browser batch passes the
`frogger:ingest` hook before any transport:

```ts
// server/plugins/ingest-guard.ts
export default defineNitroPlugin((nitroApp) => {
    nitroApp.hooks.hook('frogger:ingest', async (context) => {
        const user = await requireUser(context.event)
        context.rows = context.rows.map(row => ({ ...row, user: user.id }))
    })
})
```

The hook runs once per channel in the batch, with `{ event, channel, rows }`.
Replace `rows` to filter or stamp them, or throw to refuse the whole request.
Every channel is checked before any is delivered.

Before the hook, Frogger drops any `user` the browser claimed and any event on a
channel that is not `client: true`.

## Send browser events signed in

Frogger posts browser events with a plain `$fetch`, which carries cookies on
your own origin but no `Authorization` header. If your guard needs one, hand
Frogger your app's own fetch in a client plugin:

```ts
// app/plugins/event-sender.client.ts
export default defineNuxtPlugin(() => {
    const { $api } = useNuxtApp()
    const { user, token } = useAuth()
    const isCurrent = (scope?: string) => scope === undefined || scope === user.value?.id

    setFroggerEventSender({
        scope: () => user.value?.id,
        send: async (path, request, scope) => {
            if (!isCurrent(scope)) throw new Error('signed in as someone else')
            await $api(path, request)
        },
        exitHeaders: scope => isCurrent(scope) && token.value
            ? { Authorization: `Bearer ${token.value}` }
            : undefined,
    })
})
```

| Option | Meaning |
| --- | --- |
| `send` | Posts one batch. Pass `request` on unchanged: its body may already be [encoded](#one-ingest-route) |
| `scope` | Whose events these are, read as each one is queued. Two scopes never share a post |
| `exitHeaders` | Headers for the last post as the page closes, when `send` cannot be awaited |

Events can leave after someone else has signed in, and a guard that stamps the
signed-in user would give them to the wrong person. `send` and `exitHeaders` are
passed the scope of the events they carry, so check it as above.

Let a failed post reject with the fetch error. Frogger reads its
`response.status`: any 4xx but a 429 drops the batch, and every other failure is
retried a few times.

Without `exitHeaders` the last post is a beacon, which cannot carry headers.
With them it is a `keepalive` fetch.

`setFroggerEventSender` is auto-imported when a channel is `client: true`, and
does nothing on the server.

## One ingest route

By default the browser posts logs and metrics to their own `/api/_frogger/`
routes. `ingest` gives everything one path of your choosing:

```ts
frogger: {
    ingest: { path: '/api/q', encode: true },
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `path` | `/api/_frogger/ingest` | Where the browser posts |
| `encode` | `false` | Deflate the body. `true` does so in production only, `'always'` in dev too |

- A `public.endpoint` you set yourself still wins, and `false` still disables
  client logs.
- The `/api/_frogger/logs` and `/api/_frogger/metrics` routes stay registered,
  so builds already installed keep working.
- A `client: true` channel without `ingest` posts its events to
  `/api/_frogger/ingest`, and logs stay where they were.
- With `public.baseUrl` set, the browser posts to that origin. It needs the same
  `ingest` config, deployed first.
- A browser with no `CompressionStream` sends plain JSON, and so do events
  queued in the instant before a page closes.

### The codec

The same encoding is available for your own routes:

```ts
import { encodeBody, decodeBody, hashName, canEncodeBody } from 'nuxt-frogger/codec'

const body = await encodeBody({ flags })
const value = await decodeBody(body, { maxBytes: 1024 * 1024 })
const key = hashName('billing.premium', { salt: 'my-app:' })
```

Set `maxBytes` whenever the input is untrusted: a small body can inflate to a
very large one. `hashName` keeps plain names off the wire and is stable across
releases. Neither is a security control.

## Test

```ts
import { clearCapturedEvents, flushFrogger, getCapturedEvents } from 'nuxt-frogger/testing'

// transports: [memoryTransport({ name: 'test', channels: ['audit'] })]
await voidInvoice('inv_1')
await flushFrogger()

expect(getCapturedEvents({ store: 'test', channel: 'audit', name: 'invoice.void' })).toHaveLength(1)
```
