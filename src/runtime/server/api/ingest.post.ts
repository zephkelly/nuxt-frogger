import { createError, eventHandler } from 'h3'

import { getFroggerRateLimiter } from '../../rate-limiter'
import { type IngestKind, getIngestHandler } from '../utils/ingest-registry'
import { ingestLogBatch } from '../utils/log-ingest'
import { readIngestBody } from '../utils/read-ingest-body'

/**
 * One route for logs, metrics and channel events, told apart by the array the
 * batch carries, so its path says nothing about what it takes.
 */
export default eventHandler(async (event) => {
    // One budget for every kind (inert when the rateLimit subsystem is off).
    await getFroggerRateLimiter().check(event)

    const body = await readIngestBody(event, { code: 'FROGGER_BAD_BODY', message: 'Invalid batch body' })
    const batch = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>

    if (Array.isArray(batch.logs)) {
        ingestLogBatch(event, batch)
        return
    }

    const kind: IngestKind | undefined = Array.isArray(batch.metrics)
        ? 'metrics'
        : Array.isArray(batch.events) ? 'events' : undefined

    const handler = kind ? getIngestHandler(kind) : undefined
    if (!handler) {
        throw createError({
            statusCode: 400,
            statusMessage: 'This server does not take that batch',
            data: { error: 'FROGGER_BAD_BATCH' },
        })
    }

    await handler(event, batch)
})
