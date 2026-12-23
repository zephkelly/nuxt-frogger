import type { H3Event } from 'h3'

/** The batch kinds the combined ingest route hands on. Logs it takes itself. */
export type IngestKind = 'metrics' | 'events'

export type IngestHandler = (event: H3Event, batch: unknown) => Promise<void> | void

/**
 * Filled by each subsystem's server plugin, so the route never imports a
 * subsystem the app has not turned on.
 */
const handlers = new Map<IngestKind, IngestHandler>()

export function registerIngestHandler(kind: IngestKind, handler: IngestHandler): void {
    handlers.set(kind, handler)
}

export function getIngestHandler(kind: IngestKind): IngestHandler | undefined {
    return handlers.get(kind)
}
