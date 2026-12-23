// @vitest-environment nuxt
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'

import type { EventObject, ResolvedChannel } from '../../src/runtime/shared/types/channels'
import type { ResolvedServerTransport } from '../../src/runtime/shared/types/transports'

const { useRuntimeConfigMock } = vi.hoisted(() => ({ useRuntimeConfigMock: vi.fn() }))

mockNuxtImport('useRuntimeConfig', () => useRuntimeConfigMock)

vi.mock('../../src/runtime/websocket/state/factory', () => ({
    createWebSocketStateKVLayer: vi.fn(() => ({})),
}))

import { addChannelTransport, froggerChannel } from '../../src/runtime/channels/server/channel'
import { ServerChannelService } from '../../src/runtime/channels/server/service'
import { ServerLogQueueService } from '../../src/runtime/server/services/server-log-queue'
import { getFroggerHealth, resetFroggerHealth } from '../../src/runtime/shared/utils/health'
import { resolveFroggerOptions } from '../../src/runtime/shared/utils/resolve-options'
import { RECOMMENDED_RULES } from '../../src/runtime/scrubber/recommended'
import {
    clearCapturedEvents,
    clearCapturedLogs,
    flushFrogger,
    getCapturedEvents,
    getCapturedLogs,
} from '../../src/testing'

const sync: ResolvedChannel = { delivery: 'sync', client: false, scrub: true }
const batched: ResolvedChannel = { delivery: 'batch', client: true, scrub: true }
const quick: ResolvedChannel = { ...batched, batch: { maxSize: 2, maxAge: 1000, sortingWindowMs: 0 } }

interface Setup {
    transports?: ResolvedServerTransport[]
    batch?: Record<string, unknown> | false
    scrub?: unknown
}

function setup({ transports = [], batch = false, scrub = false }: Setup = {}) {
    useRuntimeConfigMock.mockReturnValue({
        public: { frogger: { app: { name: 'my-app', version: '1.0.0' } } },
        frogger: {
            channels: { audit: sync, plain: { ...sync, scrub: false }, activity: batched, usage: quick },
            transports,
            batch,
            scrub,
        },
    })
    // @ts-expect-error - resetting the module singletons between cases
    ServerChannelService.instance = null
    // @ts-expect-error - same
    ServerLogQueueService.instance = null
}

const capture = (name: string, channels: string[]): ResolvedServerTransport =>
    ({ type: 'memory', name, channels })

const spy = (name: string, impl: (rows: EventObject[]) => unknown = () => {}) => {
    const deliver = vi.fn(async (rows: EventObject[]) => {
        await impl(rows)
    })
    return { name, deliver }
}

describe('event channels', () => {
    beforeEach(() => {
        resetFroggerHealth()
        clearCapturedEvents('cap')
        clearCapturedLogs('cap')
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        setup()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.useRealTimers()
    })

    it('delivers in the caller\'s async context, awaited before emit resolves', async () => {
        const context = new AsyncLocalStorage<string>()
        const seen: (string | undefined)[] = []
        addChannelTransport('audit', spy('db', async () => {
            await Promise.resolve()
            seen.push(context.getStore())
        }))

        const receipt = await context.run('tx-1', () => froggerChannel('audit').emit('bind', { a: 1 }))

        expect(seen).toEqual(['tx-1'])
        expect(receipt.delivered).toEqual(['db'])
    })

    it('rejects emit when a required transport fails, and gives nobody else the row', async () => {
        const other = spy('other')
        addChannelTransport('audit', spy('db', () => { throw new Error('down') }), { required: true })
        addChannelTransport('audit', other)

        await expect(froggerChannel('audit').emit('bind', {})).rejects.toThrow('down')
        expect(other.deliver).not.toHaveBeenCalled()
    })

    it('counts a failing optional transport without rejecting or losing the others', async () => {
        addChannelTransport('audit', spy('flaky', () => { throw new Error('down') }))
        addChannelTransport('audit', spy('good'))

        const receipt = await froggerChannel('audit').emit('bind', {})

        expect(receipt.delivered).toEqual(['good'])
        expect(getFroggerHealth().dropped.transportError).toBe(1)
    })

    it('stops delivering to a removed transport', async () => {
        const db = spy('db')
        addChannelTransport('audit', db)()

        await froggerChannel('audit').emit('bind', {})

        expect(db.deliver).not.toHaveBeenCalled()
    })

    it('refuses an unknown channel, and a required transport on a batched one', async () => {
        await expect(froggerChannel('nope').emit('x', {})).rejects.toThrow(/not configured/)
        expect(() => addChannelTransport('nope', spy('a'))).toThrow(/not configured/)
        expect(() => addChannelTransport('activity', spy('a'), { required: true })).toThrow(/required/)
    })

    it('feeds only the transports that list the channel, and keeps events out of the log stream', async () => {
        setup({ transports: [capture('cap', ['audit']), { type: 'memory', name: 'logs' }] })

        await froggerChannel('audit').emit('bind', { who: 'x' })
        await flushFrogger()

        expect(getCapturedEvents({ store: 'cap', name: 'bind' })).toMatchObject([
            { channel: 'audit', name: 'bind', data: { who: 'x' }, source: { name: 'my-app', version: '1.0.0' } },
        ])
        expect(getCapturedLogs({ name: 'logs' })).toHaveLength(0)
        expect(getCapturedLogs({ name: 'cap' })).toHaveLength(0)
    })

    it('scrubs data by the module rules unless the channel opts out', async () => {
        const scrub = resolveFroggerOptions({ scrub: { rules: [...RECOMMENDED_RULES] } }).scrub
        setup({ scrub, transports: [capture('cap', ['audit', 'plain'])] })
        const data = { password: 'hunter2' }

        await froggerChannel('audit').emit('a', data)
        await froggerChannel('plain').emit('b', data)

        const [scrubbed, raw] = getCapturedEvents({ store: 'cap' })
        expect((scrubbed!.data as typeof data).password).not.toBe('hunter2')
        expect((raw!.data as typeof data).password).toBe('hunter2')
        expect(data.password).toBe('hunter2')
    })

    it('takes rows the app parsed, skipping malformed ones and applying its stamp', async () => {
        setup({ transports: [capture('cap', ['audit'])] })

        const receipt = await froggerChannel('audit').ingest(
            [{ name: 'ok', data: {} }, { data: {} } as never],
            { stamp: { user: 'u-1' } },
        )

        expect(receipt.accepted).toBe(1)
        expect(getCapturedEvents({ store: 'cap' })).toMatchObject([{ name: 'ok', user: 'u-1' }])
    })

    it('queues a batched channel and retries only the transport that failed', async () => {
        vi.useFakeTimers()
        vi.spyOn(console, 'error').mockImplementation(() => {})
        setup({ batch: { maxSize: 100, maxAge: 10, sortingWindowMs: 0, retryOnFailure: true, maxRetries: 3, retryDelay: 1 } })
        const good = spy('good')
        let failures = 1
        const flaky = spy('flaky', () => {
            if (failures-- > 0) throw new Error('down')
        })
        addChannelTransport('activity', good)
        addChannelTransport('activity', flaky)

        const receipt = await froggerChannel('activity').emit('open', {})
        expect(receipt.delivered).toEqual([])
        expect(good.deliver).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(5000)

        expect(good.deliver).toHaveBeenCalledTimes(1)
        expect(flaky.deliver).toHaveBeenCalledTimes(2)
    })

    it('batches a channel by its own timer and size, not the module\'s', async () => {
        vi.useFakeTimers()
        setup({ batch: { maxSize: 100, maxAge: 60_000, sortingWindowMs: 3000 } })
        const usage = spy('usage')
        const activity = spy('activity')
        addChannelTransport('usage', usage)
        addChannelTransport('activity', activity)

        await froggerChannel('usage').emit('open', {})
        await froggerChannel('activity').emit('open', {})
        await vi.advanceTimersByTimeAsync(999)
        expect(usage.deliver).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(usage.deliver).toHaveBeenCalledTimes(1)

        await froggerChannel('usage').emit('a', {})
        await froggerChannel('usage').emit('b', {})
        await vi.advanceTimersByTimeAsync(0)
        expect(usage.deliver.mock.calls[1]![0].map(row => row.name)).toEqual(['a', 'b'])
        expect(activity.deliver).not.toHaveBeenCalled()
    })

    it('delivers a batch outside the context of the emit that armed it', async () => {
        vi.useFakeTimers()
        const context = new AsyncLocalStorage<string>()
        const seen: (string | undefined)[] = []
        const db = () => spy('db', () => { seen.push(context.getStore()) })

        addChannelTransport('usage', db())
        await context.run('request-1', () => froggerChannel('usage').emit('open', {}))
        await vi.advanceTimersByTimeAsync(1000)

        // With batching off a `batch` channel still answers before it delivers.
        addChannelTransport('activity', db())
        await context.run('request-2', () => froggerChannel('activity').emit('open', {}))
        await vi.advanceTimersByTimeAsync(0)

        expect(seen).toEqual([undefined, undefined])
    })

    it('flushes one channel on request, and refuses an unknown one', async () => {
        setup({ batch: { maxSize: 100, maxAge: 60_000, sortingWindowMs: 3000 } })
        const usage = spy('usage')
        const activity = spy('activity')
        addChannelTransport('usage', usage)
        addChannelTransport('activity', activity)
        await froggerChannel('usage').emit('open', {})
        await froggerChannel('activity').emit('open', {})

        await froggerChannel('usage').flush()

        expect(usage.deliver).toHaveBeenCalledTimes(1)
        expect(activity.deliver).not.toHaveBeenCalled()
        await expect(froggerChannel('nope').flush()).rejects.toThrow(/not configured/)
    })

    it('delivers one batch at a time, and a drain waits for the one under way', async () => {
        vi.useFakeTimers()
        const steps: string[] = []
        addChannelTransport('usage', spy('db', async (rows) => {
            const names = rows.map(row => row.name).join()
            steps.push(`start ${names}`)
            await new Promise(resolve => setTimeout(resolve, 500))
            steps.push(`end ${names}`)
        }))

        await froggerChannel('usage').emit('a', {})
        await vi.advanceTimersByTimeAsync(1000)
        for (const name of ['b', 'c', 'd']) await froggerChannel('usage').emit(name, {})
        await vi.advanceTimersByTimeAsync(100)
        expect(steps).toEqual(['start a'])

        const drained = ServerLogQueueService.getInstance().drain()
        await vi.advanceTimersByTimeAsync(2000)
        await drained

        expect(steps).toEqual(['start a', 'end a', 'start b,c,d', 'end b,c,d'])
    })

    it('empties batched channels when the log queue drains', async () => {
        setup({ batch: { maxSize: 100, maxAge: 60_000 } })
        const db = spy('db')
        addChannelTransport('activity', db)
        await froggerChannel('activity').emit('open', {})

        await ServerLogQueueService.getInstance().drain()

        expect(db.deliver).toHaveBeenCalledTimes(1)
    })
})
