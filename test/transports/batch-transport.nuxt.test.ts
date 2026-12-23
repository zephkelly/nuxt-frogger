// @vitest-environment nuxt
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'

import type { IFroggerTransport } from '../../src/runtime/logger/_transports/types'
import type { LoggerObject } from '../../src/runtime/shared/types/log'

const { useRuntimeConfigMock } = vi.hoisted(() => ({
    useRuntimeConfigMock: vi.fn(),
}))

mockNuxtImport('useRuntimeConfig', () => useRuntimeConfigMock)

import { BatchTransport, type BatchTransportOptions } from '../../src/runtime/logger/_transports/batch-transport'
import { getFroggerHealth, resetFroggerHealth } from '../../src/runtime/shared/utils/health'

function row(msg: string, time: number, lvl = 3): LoggerObject {
    return {
        id: msg,
        time,
        lvl,
        sev: 9,
        type: 'info',
        msg,
        ctx: {},
        env: 'server',
        trace: { traceId: 'trace-a', spanId: 'span-a' },
    }
}

function sink(name = 'sink'): IFroggerTransport & { batches: string[][], failures: number } {
    const transport = {
        name,
        transportId: name,
        batches: [] as string[][],
        failures: 0,
        log() {},
        async logBatch(logs: LoggerObject[]) {
            if (transport.failures > 0) {
                transport.failures--
                throw new Error(`${name} is down`)
            }
            transport.batches.push(logs.map(l => l.msg))
        },
    }
    return transport
}

function batcher(downstream: IFroggerTransport[], options: Omit<BatchTransportOptions, 'downstreamTransporters'> = {}) {
    return new BatchTransport({
        downstreamTransporters: downstream,
        maxSize: 100,
        maxAge: 1000,
        sortingWindowMs: 100,
        retryOnFailure: true,
        maxRetries: 2,
        retryDelay: 50,
        ...options,
    })
}

beforeEach(() => {
    useRuntimeConfigMock.mockReturnValue({ public: { frogger: {} }, frogger: {} })
    vi.useFakeTimers({ now: 10_000 })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    resetFroggerHealth()
})

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe('BatchTransport', () => {
    it('delivers in time order after maxAge', async () => {
        const down = sink()
        const batch = batcher([down])

        batch.logBatch([row('second', 9_002), row('first', 9_001)])
        expect(down.batches).toEqual([])

        await vi.advanceTimersByTimeAsync(1000)

        expect(down.batches).toEqual([['first', 'second']])
        expect(getFroggerHealth()).toMatchObject({ enqueued: 2, delivered: 2 })
    })

    it('flushes at once when maxSize is reached by rows past the sorting window', async () => {
        const down = sink()
        const batch = batcher([down], { maxSize: 2 })

        batch.logBatch([row('a', 9_000), row('b', 9_001)])
        await vi.advanceTimersByTimeAsync(0)

        expect(down.batches).toEqual([['a', 'b']])
    })

    it('holds a row inside the sorting window for the next flush', async () => {
        const down = sink()
        const batch = batcher([down])

        batch.log(row('old', 9_000))
        batch.log(row('fresh', 10_950))
        await vi.advanceTimersByTimeAsync(1000)
        expect(down.batches).toEqual([['old']])

        await vi.advanceTimersByTimeAsync(200)
        expect(down.batches).toEqual([['old'], ['fresh']])
    })

    it('drops the oldest rows past maxQueueSize', async () => {
        const down = sink()
        const batch = batcher([down], { maxQueueSize: 2 })

        batch.logBatch([row('a', 9_000), row('b', 9_001), row('c', 9_002)])
        await vi.advanceTimersByTimeAsync(1000)

        expect(down.batches).toEqual([['b', 'c']])
        expect(getFroggerHealth().dropped.overflow).toBe(1)
    })

    it('filters rows outside the levels allow-list', async () => {
        const down = sink()
        const batch = batcher([down], { levels: [0] })

        batch.logBatch([row('info', 9_000, 3), row('error', 9_001, 0)])
        await vi.advanceTimersByTimeAsync(1000)

        expect(down.batches).toEqual([['error']])
    })

    it('retries a failed flush until it lands', async () => {
        const down = sink()
        down.failures = 2
        const batch = batcher([down])

        batch.log(row('a', 9_000))
        await vi.advanceTimersByTimeAsync(2000)

        expect(down.batches).toEqual([['a']])
        expect(getFroggerHealth().dropped.retriesExhausted).toBe(0)
    })

    it('drops a batch once its retries are exhausted', async () => {
        const down = sink()
        down.failures = 10
        const batch = batcher([down])

        batch.log(row('a', 9_000))
        await vi.advanceTimersByTimeAsync(5000)

        expect(down.batches).toEqual([])
        expect(getFroggerHealth().dropped.retriesExhausted).toBe(1)
    })

    it('drops at once when retries are off', async () => {
        const down = sink()
        down.failures = 1
        const batch = batcher([down], { retryOnFailure: false })

        batch.log(row('a', 9_000))
        await vi.advanceTimersByTimeAsync(5000)

        expect(down.batches).toEqual([])
        expect(getFroggerHealth().dropped.retriesExhausted).toBe(1)
    })

    it('drains everything, sorting window included', async () => {
        const down = sink()
        const batch = batcher([down])

        batch.log(row('fresh', 10_000))
        await batch.drain()

        expect(down.batches).toEqual([['fresh']])
    })

    it('runs a custom onFlush in place of the downstream fan-out', async () => {
        const onFlush = vi.fn().mockResolvedValue(undefined)
        const batch = batcher([], { onFlush })

        batch.log(row('a', 9_000))
        await vi.advanceTimersByTimeAsync(1000)

        expect(onFlush).toHaveBeenCalledTimes(1)
    })

    it('sends to a downstream added after construction and stops after removal', async () => {
        const first = sink('first')
        const late = sink('late')
        const batch = batcher([first])

        batch.addDownstreamTransporter(late)
        batch.log(row('a', 9_000))
        await vi.advanceTimersByTimeAsync(1000)
        batch.removeDownstreamTransporter(late)
        batch.log(row('b', 9_001))
        await vi.advanceTimersByTimeAsync(1000)

        expect(first.batches).toEqual([['a'], ['b']])
        expect(late.batches).toEqual([['a']])
    })
})
