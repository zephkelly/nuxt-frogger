import { type H3Event, createError } from 'h3'

import type { EventObject, EventObjectBatch, FroggerIngestContext } from '../../shared/types/channels'
import { froggerInternal } from '../../shared/utils/internal-log'
import { recordDropped } from '../../shared/utils/health'
import { EVENT_LIMITS, normalizeRow } from '../shared/normalize-row'
import { ServerChannelService } from './service'

export interface IngestHooks {
    callHook: (name: 'frogger:ingest', context: FroggerIngestContext) => unknown
}

const refuse = (code: string, message: string) =>
    createError({ statusCode: 400, statusMessage: message, data: { error: code } })

/**
 * Accept a browser's event batch: validate, group by channel, let `frogger:ingest`
 * judge every channel, and only then deliver any of them.
 */
export async function ingestEventBatch(event: H3Event, input: unknown, hooks: IngestHooks): Promise<void> {
    const batch = input as EventObjectBatch

    if (!batch || !Array.isArray(batch.events)) {
        throw refuse('FROGGER_BAD_BATCH', '`events` must be an array')
    }
    if (batch.events.length > EVENT_LIMITS.maxEventsPerBatch) {
        throw refuse('FROGGER_BATCH_TOO_LARGE', `A batch carries at most ${EVENT_LIMITS.maxEventsPerBatch} events`)
    }

    const chain = batch.meta?.processChain
    if (chain && new Set(chain).size !== chain.length) {
        throw refuse('FROGGER_LOOP_DETECTED', 'Logging loop detected')
    }

    const service = ServerChannelService.getInstance()
    const origin = batch.app?.name ? { name: batch.app.name, version: batch.app.version ?? '' } : undefined
    const groups = new Map<string, EventObject[]>()
    let closed = 0

    for (let i = 0; i < batch.events.length; i++) {
        const raw = batch.events[i] as { channel?: unknown } | undefined
        const name = typeof raw?.channel === 'string' ? raw.channel : ''
        // A browser never sends a user, so one that arrives is forged: the guard stamps it.
        const row = normalizeRow(name, raw && { source: origin, session: batch.session, ...raw, user: undefined })
        if (!row) throw refuse('FROGGER_BAD_EVENT', `events[${i}] is not an event`)

        // Dropped, not refused: an older build emitting on a channel since closed
        // to browsers must not lose the rows it sends beside those.
        if (!isClientChannel(service, name)) {
            closed++
            continue
        }

        const group = groups.get(name) ?? []
        group.push(row)
        groups.set(name, group)
    }

    if (closed > 0) {
        recordDropped('rejected4xx', closed, 'events on a channel browsers may not emit on')
        froggerInternal.warn(`Dropped ${closed} events on channels that are not configured with \`client: true\`.`)
    }

    const judged: FroggerIngestContext[] = []
    for (const [channel, rows] of groups) {
        const context: FroggerIngestContext = { event, channel, rows }
        await hooks.callHook('frogger:ingest', context)
        judged.push(context)
    }

    for (const { channel, rows } of judged) {
        await service.publish(channel, rows.map(row => ({ ...row, channel })))
    }
}

function isClientChannel(service: ServerChannelService, name: string): boolean {
    try {
        return service.channel(name).client
    }
    catch {
        return false
    }
}
