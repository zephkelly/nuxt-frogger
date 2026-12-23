import { eventHandler } from 'h3'

import { getFroggerRateLimiter } from '../../../rate-limiter'
import { readIngestBody } from '../../../server/utils/read-ingest-body'
import { ingestMetricBatch } from '../utils/metric-ingest'



export default eventHandler(async (event) => {
    // Shares the log ingest's per-IP rate-limit budget (inert when the
    // rateLimit subsystem is off) - a metrics burst counts against the same
    // window as logs, which is the right trade at web-vitals volume.
    await getFroggerRateLimiter().check(event)

    const batch = await readIngestBody(event, {
        code: 'FROGGER_METRICS_BAD_BODY',
        message: 'Invalid metrics batch body',
    })

    ingestMetricBatch(event, batch)
})
