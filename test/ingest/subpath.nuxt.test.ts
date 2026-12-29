// @vitest-environment nuxt
import { describe, it, expect, vi } from 'vitest'

// As in the route tests: the rate limiter's KV layer is unresolvable outside a booted Nuxt.
vi.mock('../../src/runtime/rate-limiter', () => ({
    getFroggerRateLimiter: () => ({ check: async () => {} }),
}))
vi.mock('../../src/runtime/websocket/state/factory', () => ({
    createWebSocketStateKVLayer: vi.fn(() => ({})),
}))

import * as ingest from '../../src/ingest'

describe('nuxt-frogger/ingest', () => {
    it('exposes the route body an app route calls, with the log path and body reader beside it', () => {
        expect(typeof ingest.handleIngestBatch).toBe('function')
        expect(typeof ingest.ingestLogBatch).toBe('function')
        expect(typeof ingest.validateLogBatch).toBe('function')
        expect(typeof ingest.readIngestBody).toBe('function')
        expect(ingest.MAX_INGEST_BYTES).toBeGreaterThan(0)
        expect(ingest.INGEST_LIMITS.maxLogsPerBatch).toBeGreaterThan(0)
    })
})
