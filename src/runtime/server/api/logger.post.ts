import { eventHandler } from 'h3'

import { getFroggerRateLimiter } from '../../rate-limiter';
import { readIngestBody } from '../utils/read-ingest-body';
import { ingestLogBatch } from '../utils/log-ingest';



export default eventHandler(async (event) => {
    await getFroggerRateLimiter().check(event);

    const batch = await readIngestBody(event, {
        code: 'FROGGER_BAD_BODY',
        message: 'Invalid log batch body',
    });

    ingestLogBatch(event, batch);
});
