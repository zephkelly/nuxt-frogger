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
        },
    },
})
```

| Option | Default | Meaning |
| --- | --- | --- |
| `delivery` | `'batch'` | `'sync'` makes `emit` wait for your transports. `'batch'` queues and resolves at once |
| `client` | `false` | Whether a browser may emit on it |
| `scrub` | `true` | Apply the module's [scrub rules](./scrubbing.md) to `data` |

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
