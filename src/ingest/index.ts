/**
 * `nuxt-frogger/ingest`: the combined ingest route's body, for an app route that
 * takes the same batches under its own rules. The module's route is this with
 * no options.
 *
 * ```ts
 * import { handleIngestBatch } from 'nuxt-frogger/ingest'
 *
 * export default eventHandler(event => handleIngestBatch(event, {
 *     transformBatch: (batch, event) => ({ ...batch, app: { name: 'app-web' } }),
 * }))
 * ```
 *
 * Only a Nitro server bundle can load it: its runtime files resolve extensionless
 * imports and `#imports`, as the module's own runtime does.
 */

// Explicit `.js`: the specifier crosses out of this build entry, so mkdist
// leaves it verbatim and it must already resolve under the consumer's bundler.
export { handleIngestBatch } from '../runtime/server/utils/ingest-route.js'
export { ingestLogBatch } from '../runtime/server/utils/log-ingest.js'
export { readIngestBody, MAX_INGEST_BYTES } from '../runtime/server/utils/read-ingest-body.js'
export { validateLogBatch, INGEST_LIMITS } from '../runtime/server/utils/validate-log-batch.js'
export type { IngestLogOptions } from '../runtime/server/utils/log-ingest.js'
export type { LoggerObjectBatch } from '../runtime/shared/types/batch.js'
export type { LoggerObject } from '../runtime/shared/types/log.js'
