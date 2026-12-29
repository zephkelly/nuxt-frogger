import { createError, type H3Event } from 'h3'

import { getFroggerRateLimiter } from '../../rate-limiter'
import { type IngestKind, getIngestHandler } from './ingest-registry'
import { type IngestLogOptions, ingestLogBatch } from './log-ingest'
import { readIngestBody } from './read-ingest-body'

/**
 * The combined ingest route's body: logs, metrics and channel events, told apart
 * by the array the batch carries. The module's route calls it with no options;
 * an app route that takes browser batches passes a transform. The options reach
 * log batches only.
 */
export async function handleIngestBatch(event: H3Event, options: IngestLogOptions = {}): Promise<void> {
    // One budget for every kind (inert when the rateLimit subsystem is off).
    await getFroggerRateLimiter().check(event)

    const body = await readIngestBody(event, { code: 'FROGGER_BAD_BODY', message: 'Invalid batch body' })
    const batch = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>

    if (Array.isArray(batch.logs)) {
        ingestLogBatch(event, batch, options)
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
}
