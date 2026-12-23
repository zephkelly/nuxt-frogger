//@ts-ignore
import { defineNitroPlugin } from '#imports'

import { registerIngestHandler } from '../../../server/utils/ingest-registry'
import { ServerChannelService } from '../service'
import { ingestEventBatch } from '../ingest'

/**
 * Build the channel service at boot and hand it browser batches. Draining rides
 * the log queue's: see the drain registry.
 */
//@ts-ignore
export default defineNitroPlugin((nitroApp) => {
    ServerChannelService.getInstance()
    registerIngestHandler('events', (event, batch) => ingestEventBatch(event, batch, nitroApp.hooks))
})
