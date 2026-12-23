// @vitest-environment nuxt
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'
import { createHooks } from 'hookable'

import type { FroggerIngestContext } from '../../src/runtime/shared/types/channels'
import type { LoggerObject } from '../../src/runtime/shared/types/log'

const { useRuntimeConfigMock, rawBodyMock } = vi.hoisted(() => ({
    useRuntimeConfigMock: vi.fn(),
    rawBodyMock: vi.fn(),
}))

mockNuxtImport('useRuntimeConfig', () => useRuntimeConfigMock)

vi.mock('h3', async (importOriginal) => {
    const actual = await importOriginal<typeof import('h3')>()
    return { ...actual, getHeader: vi.fn(() => undefined) }
})

vi.mock('../../src/runtime/rate-limiter', () => ({
    getFroggerRateLimiter: () => ({ check: vi.fn() }),
}))

vi.mock('../../src/runtime/server/utils/read-bounded-body', () => ({
    readBoundedRawBody: rawBodyMock,
    safeRequestIp: () => '203.0.113.7',
}))

vi.mock('../../src/runtime/websocket/state/factory', () => ({
    createWebSocketStateKVLayer: vi.fn(() => ({})),
}))

import ingestHandler from '../../src/runtime/server/api/ingest.post'
import { registerIngestHandler } from '../../src/runtime/server/utils/ingest-registry'
import { ingestEventBatch } from '../../src/runtime/channels/server/ingest'
import { ServerChannelService } from '../../src/runtime/channels/server/service'
import { ServerLogQueueService } from '../../src/runtime/server/services/server-log-queue'
import { encodeBody } from '../../src/runtime/shared/utils/codec'
import {
    clearCapturedEvents,
    clearCapturedLogs,
    flushFrogger,
    getCapturedEvents,
    getCapturedLogs,
} from '../../src/testing'

const hooks = createHooks<{ 'frogger:ingest': (context: FroggerIngestContext) => void }>()
const metrics = vi.fn()

registerIngestHandler('events', (event, batch) => ingestEventBatch(event, batch, hooks))
registerIngestHandler('metrics', metrics)

const send = (raw: string) => {
    rawBodyMock.mockResolvedValue(raw)
    return (ingestHandler as unknown as (event: unknown) => Promise<unknown>)({})
}
const post = (batch: unknown) => send(JSON.stringify(batch))

const log = (): LoggerObject => ({
    id: 'e0000000-0000-7000-8000-000000000001',
    time: Date.now(),
    lvl: 3,
    sev: 9,
    type: 'info',
    msg: 'hello',
    ctx: {},
    env: 'client',
    trace: { traceId: 'trace-a', spanId: 'span-a' },
})

const event = (channel: string, name = 'opened') => ({ id: `${channel}-${name}`, time: Date.now(), channel, name, data: {} })

describe('combined ingest route', () => {
    beforeEach(() => {
        hooks.removeAllHooks()
        metrics.mockClear()
        clearCapturedEvents('cap')
        clearCapturedLogs('cap')
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        useRuntimeConfigMock.mockReturnValue({
            public: { frogger: { app: { name: 'my-app', version: '1.0.0' } } },
            frogger: {
                batch: false,
                scrub: false,
                channels: {
                    activity: { delivery: 'sync', client: true, scrub: true },
                    usage: { delivery: 'sync', client: true, scrub: true },
                    audit: { delivery: 'sync', client: false, scrub: true },
                },
                transports: [{ type: 'memory', name: 'cap', channels: ['log', 'activity', 'usage', 'audit'] }],
            },
        })
        // @ts-expect-error - resetting the module singletons between cases
        ServerChannelService.instance = null
        // @ts-expect-error - same
        ServerLogQueueService.instance = null
        ServerLogQueueService.getInstance()
    })

    it.each([
        ['plain', async (batch: object) => JSON.stringify(batch)],
        ['encoded', (batch: object) => encodeBody(batch)],
    ])('takes a %s log batch', async (_form, serialise) => {
        await send(await serialise({ logs: [log()] }))
        await flushFrogger()

        expect(getCapturedLogs({ name: 'cap' })).toHaveLength(1)
    })

    it('hands a metric batch to the metrics pipeline', async () => {
        await post({ metrics: [] })

        expect(metrics).toHaveBeenCalledTimes(1)
    })

    it('lets the guard hook stamp each channel\'s rows before any transport', async () => {
        hooks.hook('frogger:ingest', (context) => {
            context.rows = context.rows.map(row => ({ ...row, user: `${context.channel}-user` }))
        })

        await post({ events: [event('activity'), event('usage')] })

        expect(getCapturedEvents({ store: 'cap' }).map(e => e.user)).toEqual(['activity-user', 'usage-user'])
    })

    it('ignores a user the browser claims, and a session that is not one', async () => {
        await post({ events: [{ ...event('activity'), user: 'someone-else' }], session: { id: 7 } })

        const [row] = getCapturedEvents({ store: 'cap' })
        expect(row).not.toHaveProperty('user')
        expect(row).not.toHaveProperty('session')
    })

    it('delivers nothing when the guard refuses any channel', async () => {
        hooks.hook('frogger:ingest', (context) => {
            if (context.channel === 'usage') throw Object.assign(new Error('no session'), { statusCode: 401 })
        })

        await expect(post({ events: [event('activity'), event('usage')] })).rejects.toThrow('no session')
        expect(getCapturedEvents({ store: 'cap' })).toHaveLength(0)
    })

    it('drops rows for a channel browsers may not emit on, keeping the rest', async () => {
        const guard = vi.fn()
        hooks.hook('frogger:ingest', guard)

        await post({ events: [event('audit'), event('nope'), event('activity')] })

        expect(getCapturedEvents({ store: 'cap' }).map(e => e.channel)).toEqual(['activity'])
        expect(guard).toHaveBeenCalledTimes(1)
    })

    it.each([
        ['an event with no name', JSON.stringify({ events: [{ channel: 'activity' }] }), 400],
        ['an unknown batch', JSON.stringify({ things: [] }), 400],
        ['not JSON', 'nonsense', 400],
        ['a broken envelope', 'f1.!!!', 400],
    ])('refuses %s', async (_case, raw, statusCode) => {
        await expect(send(raw)).rejects.toMatchObject({ statusCode })
    })

    it('refuses a body that inflates past the size cap', async () => {
        const bomb = await encodeBody({ logs: [], pad: 'a'.repeat(2 * 1024 * 1024) })

        await expect(send(bomb)).rejects.toMatchObject({ statusCode: 413 })
    })
})
