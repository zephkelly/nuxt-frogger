import type { H3Event } from 'h3'

import type { BatchOptions } from './batch'
import type { FroggerResource } from './resource'
import type { TraceContext } from './trace-headers'

/**
 * Wire-format version of the event envelope. Bumped only on a field removal or
 * a semantic change; additive fields do not bump it.
 */
export const EVENT_BATCH_SCHEMA = 'frogger.events/1' as const

/** `log` is the logging pipeline itself and `metric` the metrics one. */
export const RESERVED_CHANNELS: readonly string[] = ['log', 'metric']

export type ChannelDelivery = 'sync' | 'batch'

export interface ChannelOptions {
    /**
     * `'sync'`: `emit` awaits each registered transport in the caller's async
     * context. `'batch'`: `emit` queues and resolves at once.
     *
     * @default 'batch'
     */
    delivery?: ChannelDelivery
    /**
     * Whether a browser may emit on this channel. Rows from a browser pass the
     * `frogger:ingest` hook before any transport.
     *
     * @default false
     */
    client?: boolean
    /** Apply the module's scrub rules to `data`. @default true */
    scrub?: boolean
    /**
     * This channel's own batching, over the module's `batch`. Its
     * `sortingWindowMs` then defaults to 0, so a row waits `maxAge` at most.
     */
    batch?: BatchOptions
}

export type ResolvedChannel = Required<Omit<ChannelOptions, 'batch'>> & Pick<ChannelOptions, 'batch'>

/**
 * Augment to type events by channel and name:
 *
 * ```ts
 * declare module 'nuxt-frogger' {
 *   interface FroggerChannels {
 *     audit: { 'clinician.bind': AuditRow }
 *   }
 * }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface FroggerChannels {}

export type ChannelName = (keyof FroggerChannels & string) | (string & {})

export type EventName<C> = C extends keyof FroggerChannels
    ? keyof FroggerChannels[C] & string
    : string

export type EventData<C, N> = C extends keyof FroggerChannels
    ? (N extends keyof FroggerChannels[C] ? FroggerChannels[C][N] : never)
    : unknown

/** One event on the wire and in a transport. */
export interface EventObject<TData = unknown> {
    /** uuidv7: a sort key, and the dedupe key for a retried batch. */
    id: string
    time: number
    channel: string
    name: string
    data: TData
    /** Absent when no request or span stood behind the event: never fabricated. */
    trace?: TraceContext
    source?: { name: string, version: string }
    session?: { id: string, sampled: boolean }
    user?: string
    route?: string
}

/** One batch of browser events, ready to post. */
export interface FroggerEventRequest {
    method: 'POST'
    /** Unset when the app has no `public.baseUrl`. */
    baseURL?: string
    body: string | object
    headers?: Record<string, string>
    keepalive: true
}

/** How an app posts its browser events itself, so they carry its sign-in. */
export interface FroggerEventSender {
    /** Read as each event is queued: events that answer differently never share a post. */
    scope?: () => string | undefined
    /** A rejection carrying `response.status` is retried or dropped on that status. */
    send: (path: string, request: FroggerEventRequest, scope: string | undefined) => unknown
    /** Read as the page goes, when nothing can be awaited. Headers make the post a keepalive fetch, never a beacon. */
    exitHeaders?: (scope: string | undefined) => Record<string, string> | undefined
}

export interface EventObjectBatch {
    events: EventObject[]
    app?: { name?: string, version?: string }
    resource?: FroggerResource
    session?: { id: string, sampled: boolean }
    meta?: {
        schema?: string
        time?: number
        processed?: true
        processChain?: string[]
        source?: string
        received?: { at: number, ip?: string }
    }
}

/** A destination for one or more channels, registered with `addChannelTransport`. */
export interface IFroggerChannelTransport<TData = any> {
    name: string
    /**
     * Take rows. On a `sync` channel this runs in the emitter's async context,
     * so a database write joins the open transaction. Rejecting reports failure.
     */
    deliver(events: EventObject<TData>[]): Promise<void> | void
    flush?(): Promise<void> | void
}

export interface ChannelTransportOptions {
    /**
     * `emit` rejects when this transport does, and no other transport then sees
     * the row. `sync` channels only.
     *
     * @default false
     */
    required?: boolean
}

export interface EmitOptions {
    /** Epoch ms, for something that happened before now. */
    time?: number
    user?: string
}

export interface EmitReceipt {
    id: string
    /**
     * Transports that had accepted the row when `emit` resolved: empty on a
     * `batch` channel. A caller that must not proceed unrecorded checks for its
     * own transport here, since one that was never registered cannot reject.
     */
    delivered: string[]
}

/** A row an app parsed itself and hands to `ingest`. */
export interface IngestRow {
    name: string
    data?: unknown
    id?: string
    time?: number
    trace?: TraceContext
    source?: { name: string, version: string }
    session?: { id: string, sampled: boolean }
    user?: string
    route?: string
}

export interface IngestOptions {
    /** Server-authoritative fields, written over whatever each row claims. */
    stamp?: {
        user?: string
        session?: { id: string, sampled: boolean }
        route?: string
    }
}

export interface IngestReceipt {
    accepted: number
    delivered: string[]
}

/** What the `frogger:ingest` Nitro hook receives, once per client channel. */
export interface FroggerIngestContext {
    event: H3Event
    channel: string
    /** Mutable: filter, replace or stamp. Throwing refuses the whole request. */
    rows: EventObject[]
}

declare module 'nitropack/types' {
    interface NitroRuntimeHooks {
        'frogger:ingest': (context: FroggerIngestContext) => void | Promise<void>
    }
}
