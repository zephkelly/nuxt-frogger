import type { EventObject, EventObjectBatch } from '../../shared/types/channels'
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

/** The browser's event queue, posting to the app's own ingest route alone. */
export class EventQueue {
    private readonly ingest: FroggerPublicRuntimeConfig['ingest']
    private readonly baseUrl: string
    private readonly app: { name?: string, version?: string }
    /** A static app with no relay has nowhere to post. */
    private readonly reachable: boolean
    private readonly buffer: BatchBuffer<EventObject> | null = null
    private readonly preEncoder: PreEncoder<EventObject> | null = null
    private session: { id: string, sampled: boolean } | undefined

    constructor() {
        const config = useFroggerConfig()
        const { isSet, name, version } = parseAppInfoConfig(config.app)

        this.ingest = config.ingest
        this.baseUrl = config.baseUrl || ''
        this.app = isSet ? { name, version } : { name: 'unknown', version: 'unknown' }
        this.reachable = !!this.ingest && (config.serverModule || !!config.baseUrl)

        if (config.batch === false) return

        const batch: BatchOptions = config.batch ?? {}
        this.buffer = new BatchBuffer<EventObject>({
            ...batch,
            // One tab emits in order, so there are no stragglers to wait for.
            sortingWindowMs: 0,
            retryOnFailure: batch.retryOnFailure ?? true,
            label: 'client events',
            timeOf: event => event.time,
            send: events => this.send(events),
            isRetryable: (error) => {
                const status = statusOf(error)
                return status === undefined || status === 429 || status < 400 || status >= 500
            },
            retryAfter: retryAfterMs,
        })

        if (this.ingest && encodesPost(this.ingest, this.ingest.path)) {
            this.preEncoder = new PreEncoder(
                () => this.buffer!.pending(),
                events => this.buildBatch(events),
            )
        }
    }

    setSession(session: { id: string, sampled: boolean }): void {
        this.session = session
    }

    add(event: EventObject): void {
        if (!this.reachable) {
            recordDropped('rejected4xx', 1, 'client events have no ingest route to post to')
            return
        }

        if (!this.buffer) {
            void this.send([event]).catch((error) => {
                froggerInternal.warn(`Event "${event.name}" was not delivered:`, error)
            })
            return
        }

        this.buffer.add([event])
        this.preEncoder?.refresh()
    }

    async flush(): Promise<void> {
        await this.buffer?.drain()
    }

    /** Hand everything unsent to the browser. A second call finds nothing. */
    exitFlush(): void {
        const events = this.buffer?.takeAll() ?? []
        if (events.length === 0 || !this.ingest) return

        const ready = this.preEncoder?.take(events)
        const url = this.baseUrl.replace(/\/$/, '') + this.ingest.path

        if (ready?.body) sendOnExit(url, ready.body, { encoded: true })

        const plain = ready?.body ? ready.rest : events
        for (const chunk of chunkByCaps(plain, { maxBytes: BEACON_MAX_BYTES }, BEACON_MAX_BYTES - ENVELOPE_BYTES)) {
            sendOnExit(url, JSON.stringify(this.buildBatch(chunk)))
        }
    }

    private buildBatch(events: EventObject[]): EventObjectBatch {
        return {
            events,
            app: this.app,
            session: this.session,
            meta: { schema: EVENT_BATCH_SCHEMA, time: Date.now() },
        }
    }

    private async send(events: EventObject[]): Promise<void> {
        const path = this.ingest!.path
        const batch = this.buildBatch(events)
        const request = encodesPost(this.ingest, path) ? await encodedBody(batch) : { body: batch }

        await $fetch(path, {
            baseURL: this.baseUrl || undefined,
            method: 'POST',
            ...request,
            keepalive: true,
        })
    }
}
