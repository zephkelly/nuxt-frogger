import type { EventObject, EventObjectBatch, FroggerEventRequest, FroggerEventSender } from '../../shared/types/channels'
import { EVENT_BATCH_SCHEMA } from '../../shared/types/channels'
import type { BatchOptions } from '../../shared/types/batch'
import type { FroggerPublicRuntimeConfig } from '../../shared/types/runtime-config'

import { parseAppInfoConfig } from '../../app-info/parse'
import { BatchBuffer } from '../../shared/queue/batch-buffer'
import { PreEncoder } from '../../shared/queue/pre-encoder'
import { useFroggerConfig } from '../../shared/utils/use-frogger-config'
import { BEACON_MAX_BYTES, encodedBody, encodesPost, sendOnExit } from '../../shared/utils/ingest-send'
import { chunkByCaps } from '../../shared/utils/split-batch'
import { retryAfterMs } from '../../shared/utils/backoff'
import { recordDropped } from '../../shared/utils/health'
import { froggerInternal } from '../../shared/utils/internal-log'

/** Room left in an exit body for the envelope around the events. */
const ENVELOPE_BYTES = 1024

function statusOf(error: unknown): number | undefined {
    return (error as { response?: { status?: number } } | undefined)?.response?.status
}

/** The events of one sender scope, which leave together and retry together. */
interface Lane {
    buffer: BatchBuffer<EventObject>
    preEncoder: PreEncoder<EventObject> | null
}

/** The browser's event queue, posting to the app's own ingest route alone. */
export class EventQueue {
    private readonly ingest: FroggerPublicRuntimeConfig['ingest']
    private readonly baseUrl: string
    private readonly app: { name?: string, version?: string }
    /** A static app with no relay has nowhere to post. */
    private readonly reachable: boolean
    private readonly batch: BatchOptions | null
    private readonly lanes = new Map<string | undefined, Lane>()
    private sender: FroggerEventSender | undefined
    private session: { id: string, sampled: boolean } | undefined

    constructor() {
        const config = useFroggerConfig()
        const { isSet, name, version } = parseAppInfoConfig(config.app)

        this.ingest = config.ingest
        this.baseUrl = config.baseUrl || ''
        this.app = isSet ? { name, version } : { name: 'unknown', version: 'unknown' }
        this.reachable = !!this.ingest && (config.serverModule || !!config.baseUrl)
        this.batch = config.batch === false ? null : config.batch ?? {}
    }

    setSession(session: { id: string, sampled: boolean }): void {
        this.session = session
    }

    setSender(sender: FroggerEventSender): void {
        this.sender = sender
    }

    add(event: EventObject): void {
        if (!this.reachable) {
            recordDropped('rejected4xx', 1, 'client events have no ingest route to post to')
            return
        }

        const scope = this.sender?.scope?.()

        if (!this.batch) {
            void this.send([event], scope).catch((error) => {
                froggerInternal.warn(`Event "${event.name}" was not delivered:`, error)
            })
            return
        }

        const lane = this.laneFor(scope, this.batch)
        lane.buffer.add([event])
        lane.preEncoder?.refresh()
    }

    async flush(): Promise<void> {
        await Promise.all([...this.lanes.values()].map(lane => lane.buffer.drain()))
    }

    /** Hand everything unsent to the browser. A second call finds nothing. */
    exitFlush(): void {
        for (const [scope, lane] of this.lanes) {
            const events = lane.buffer.takeAll()
            if (events.length === 0 || !this.ingest) continue

            const ready = lane.preEncoder?.take(events)
            const url = this.baseUrl.replace(/\/$/, '') + this.ingest.path
            const headers = this.sender?.exitHeaders?.(scope)

            if (ready?.body) sendOnExit(url, ready.body, { encoded: true, headers })

            const plain = ready?.body ? ready.rest : events
            for (const chunk of chunkByCaps(plain, { maxBytes: BEACON_MAX_BYTES }, BEACON_MAX_BYTES - ENVELOPE_BYTES)) {
                sendOnExit(url, JSON.stringify(this.buildBatch(chunk)), { headers })
            }
        }
    }

    private laneFor(scope: string | undefined, batch: BatchOptions): Lane {
        const existing = this.lanes.get(scope)
        if (existing) return existing

        const buffer = new BatchBuffer<EventObject>({
            ...batch,
            // One tab emits in order, so there are no stragglers to wait for.
            sortingWindowMs: 0,
            retryOnFailure: batch.retryOnFailure ?? true,
            label: 'client events',
            timeOf: event => event.time,
            send: events => this.send(events, scope),
            isRetryable: (error) => {
                const status = statusOf(error)
                return status === undefined || status === 429 || status < 400 || status >= 500
            },
            retryAfter: retryAfterMs,
        })

        const preEncoder = this.ingest && encodesPost(this.ingest, this.ingest.path)
            ? new PreEncoder<EventObject>(() => buffer.pending(), events => this.buildBatch(events))
            : null

        const lane = { buffer, preEncoder }
        this.lanes.set(scope, lane)
        return lane
    }

    private buildBatch(events: EventObject[]): EventObjectBatch {
        return {
            events,
            app: this.app,
            session: this.session,
            meta: { schema: EVENT_BATCH_SCHEMA, time: Date.now() },
        }
    }

    private async send(events: EventObject[], scope: string | undefined): Promise<void> {
        const path = this.ingest!.path
        const batch = this.buildBatch(events)
        const request: FroggerEventRequest = {
            method: 'POST',
            ...(encodesPost(this.ingest, path) ? await encodedBody(batch) : { body: batch }),
            ...(this.baseUrl ? { baseURL: this.baseUrl } : {}),
            keepalive: true,
        }

        if (this.sender) await this.sender.send(path, request, scope)
        else await $fetch(path, request)
    }
}
