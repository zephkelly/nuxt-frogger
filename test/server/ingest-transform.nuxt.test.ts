// @vitest-environment nuxt
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'

import type { LoggerObject } from '../../src/runtime/shared/types/log'
import type { LoggerObjectBatch } from '../../src/runtime/shared/types/batch'
import type { ResolvedServerTransport } from '../../src/runtime/shared/types/transports'

const { useRuntimeConfigMock, rawBodyMock, getHeaderMock, rateLimitCheckMock } = vi.hoisted(() => ({
    useRuntimeConfigMock: vi.fn(),
    rawBodyMock: vi.fn(),
    getHeaderMock: vi.fn(),
    rateLimitCheckMock: vi.fn(),
}))

mockNuxtImport('useRuntimeConfig', () => useRuntimeConfigMock)

vi.mock('h3', async (importOriginal) => {
    const actual = await importOriginal<typeof import('h3')>()
    return { ...actual, getHeader: getHeaderMock }
})

// The route's rate limiter reaches useStorage through its KV layer, which is
// unresolvable here; its own behaviour is covered by the rate-limiter specs.
vi.mock('../../src/runtime/rate-limiter', () => ({
    getFroggerRateLimiter: () => ({ check: rateLimitCheckMock }),
}))

vi.mock('../../src/runtime/server/utils/read-bounded-body', () => ({
    readBoundedRawBody: rawBodyMock,
    safeRequestIp: () => '203.0.113.7',
}))

vi.mock('../../src/runtime/websocket/state/factory', () => ({
    createWebSocketStateKVLayer: vi.fn(() => ({})),
}))

import { handleIngestBatch } from '../../src/runtime/server/utils/ingest-route'
import { ServerLogQueueService } from '../../src/runtime/server/services/server-log-queue'
import { getCapturedLogs, clearCapturedLogs, flushFrogger } from '../../src/testing'

const memoryEntry = (name = 'cap'): ResolvedServerTransport => ({ type: 'memory', name })

function setConfig(transports: ResolvedServerTransport[]) {
    useRuntimeConfigMock.mockReturnValue({
        public: {
            frogger: {
                app: { name: 'my-app', version: '1.0.0' },
                resource: { 'service.name': 'my-app', 'deployment.environment': 'test' },
            },
        },
        frogger: {
            batch: false,
            scrub: false,
            transports,
            resource: { 'service.name': 'my-app', 'deployment.environment': 'test' },
        },
    })
}

function freshQueue() {
    // @ts-expect-error - resetting the module singleton between cases
    ServerLogQueueService.instance = null
    return ServerLogQueueService.getInstance()
}

function makeLog(overrides: Partial<LoggerObject> = {}): LoggerObject {
    return {
        id: 'e0000000-0000-7000-8000-000000000002',
        time: Date.now(),
        lvl: 3,
        sev: 9,
        type: 'info',
        msg: 'from a browser',
        ctx: {},
        env: 'client',
        trace: { traceId: 'trace-b', spanId: 'span-b' },
        ...overrides,
    }
}

// What a browser claims about itself: a source it should not name, and a channel only the api writes.
const browserBatch = (): LoggerObjectBatch => ({
    logs: [makeLog({ source: { name: 'spoofed-app', version: '9.9.9' }, user: 'someone-else', ctx: { channel: 'audit' } })],
    app: { name: 'spoofed-app' },
    meta: { schema: 'frogger.logs/1' },
})

describe('the batch transform on the ingest route', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        clearCapturedLogs('cap')
        rateLimitCheckMock.mockResolvedValue(undefined)
        getHeaderMock.mockReturnValue(undefined)
        setConfig([memoryEntry()])
        freshQueue()
    })

    it('queues the rows as the transform rewrote them, without the channel the browser named', async () => {
        const transformBatch = vi.fn((batch: LoggerObjectBatch): LoggerObjectBatch => ({
            ...batch,
            app: { name: 'app-web', version: '1.0.0' },
            user: 'pub-1',
            logs: batch.logs.map(log => ({
                ...log,
                source: { name: 'app-web', version: '1.0.0' },
                user: 'pub-1',
                ctx: Object.fromEntries(Object.entries(log.ctx).filter(([key]) => key !== 'channel')),
            })),
        }))
        rawBodyMock.mockResolvedValue(JSON.stringify(browserBatch()))

        await handleIngestBatch({} as never, { transformBatch })
        await flushFrogger()

        expect(transformBatch).toHaveBeenCalledOnce()
        const [row] = getCapturedLogs({ name: 'cap' })
        expect(row!.source?.name).toBe('app-web')
        expect(row!.user).toBe('pub-1')
        expect(row!.ctx.channel).toBeUndefined()
    })

    it('never rewrites a batch the loop check refused', async () => {
        getHeaderMock.mockImplementation((_e: unknown, name: string) => {
            if (name === 'x-frogger-processed') return 'true'
            if (name === 'x-frogger-reporter-id') return 'frogger-http-abc'
            if (name === 'x-frogger-source') return 'my-app'
            return undefined
        })
        rawBodyMock.mockResolvedValue(JSON.stringify({
            logs: [makeLog()],
            app: { name: 'my-app' },
            meta: { processed: true, processChain: ['frogger-http-abc'], time: Date.now() },
        }))
        const transformBatch = vi.fn((batch: LoggerObjectBatch) => batch)

        await expect(handleIngestBatch({} as never, { transformBatch })).rejects.toMatchObject({ statusCode: 400 })
        expect(transformBatch).not.toHaveBeenCalled()
    })

    it('leaves a metrics or events batch to its own handler, never to the transform', async () => {
        rawBodyMock.mockResolvedValue(JSON.stringify({ metrics: [] }))
        const transformBatch = vi.fn((batch: LoggerObjectBatch) => batch)

        // No metrics handler is registered in this test, so the route refuses the kind.
        await expect(handleIngestBatch({} as never, { transformBatch })).rejects.toMatchObject({ statusCode: 400 })
        expect(transformBatch).not.toHaveBeenCalled()
    })
})
