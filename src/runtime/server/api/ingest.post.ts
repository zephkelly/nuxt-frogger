import { eventHandler } from 'h3'

import { handleIngestBatch } from '../utils/ingest-route'

/**
 * One route for logs, metrics and channel events, told apart by the array the
 * batch carries, so its path says nothing about what it takes.
 */
export default eventHandler(event => handleIngestBatch(event))
