// @vitest-environment nuxt
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'

import type { LoggerObject } from '../../src/runtime/shared/types/log'
import type { LoggerObjectBatch } from '../../src/runtime/shared/types/batch'

const { useRuntimeConfigMock } = vi.hoisted(() => ({
    useRuntimeConfigMock: vi.fn(),
}))

mockNuxtImport('useRuntimeConfig', () => useRuntimeConfigMock)

import { LogQueueService } from '../../src/runtime/app/services/log-queue'
import { decodeBody, isEncodedBody } from '../../src/runtime/shared/utils/codec'
import { RECOMMENDED_RULES } from '../../src/runtime/scrubber/recommended'
import { resolveFroggerOptions } from '../../src/runtime/shared/utils/resolve-options'

const INGEST = '/api/q'

function makeLog(msg: string, ctx: Record<string, unknown> = {}): LoggerObject {
    return {
        id: `id-${msg}`,
        time: Date.now(), lvl: 3, type: 'log', msg, ctx, env: 'client',
        trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
    } as unknown as LoggerObject
}

function setConfig(publicFrogger: Record<string, unknown> = {}) {
    useRuntimeConfigMock.mockReturnValue({
        public: {
            frogger: {
                serverModule: true,
                app: 'test-app',
                endpoint: INGEST,
                baseUrl: '',
                ingest: { path: INGEST, encode: true, shared: true },
                batch: { maxSize: 100, maxAge: 60_000 },
                scrub: false,
                transports: [],
                ...publicFrogger,
            },
        },
    })
}

let beaconMock: ReturnType<typeof vi.fn>
let postMock: ReturnType<typeof vi.fn>

beforeEach(() => {
    beaconMock = vi.fn().mockReturnValue(true)
    postMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('navigator', { sendBeacon: beaconMock })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
    vi.stubGlobal('$fetch', postMock)
})

afterEach(() => {
    vi.unstubAllGlobals()
    useRuntimeConfigMock.mockReset()
})

const encoded = () => new Promise(resolve => setTimeout(resolve, 50))
const messages = async (body: string) => (isEncodedBody(body)
    ? await decodeBody<LoggerObjectBatch>(body)
    : JSON.parse(body) as LoggerObjectBatch).logs.map(log => log.msg)

describe('LogQueueService with an encoding ingest route', () => {
    it('posts the batch encoded, as text', async () => {
        setConfig()
        const queue = new LogQueueService()
        queue.enqueueLog(makeLog('one'))

        await queue.flush()

        const [url, request] = postMock.mock.calls[0]!
        expect(url).toBe(INGEST)
        expect(request.headers).toEqual({ 'content-type': 'text/plain;charset=UTF-8' })
        expect(await messages(request.body)).toEqual(['one'])
    })

    it('posts plain JSON to an endpoint that is not the ingest path', async () => {
        setConfig({ endpoint: '/elsewhere' })
        const queue = new LogQueueService()
        queue.enqueueLog(makeLog('one'))

        await queue.flush()

        expect(postMock.mock.calls[0]![1].body.logs).toHaveLength(1)
    })

    it('keeps a client transport plain', async () => {
        setConfig({ transports: [{ type: 'http', name: 'other', endpoint: '/other', baseUrl: '' }] })
        const queue = new LogQueueService()
        queue.enqueueLog(makeLog('one'))

        await queue.flush()

        const bodies = Object.fromEntries(postMock.mock.calls.map(([url, request]) => [url, request.body]))
        expect(bodies['/other'].logs).toHaveLength(1)
        expect(isEncodedBody(bodies[INGEST])).toBe(true)
    })

    it('leaves a channel-only client transport out of the log fan-out', async () => {
        setConfig({ transports: [{ type: 'http', name: 'other', endpoint: '/other', baseUrl: '', channels: ['audit'] }] })
        const queue = new LogQueueService()
        queue.enqueueLog(makeLog('one'))

        await queue.flush()

        expect(postMock.mock.calls.map(call => call[0])).toEqual([INGEST])
    })

    it('beacons the bytes it encoded as the queue filled, then what came after as JSON', async () => {
        setConfig()
        const queue = new LogQueueService()
        queue.enqueueLog(makeLog('early'))
        await encoded()
        // Queued in the same tick as the exit, so no encode has covered it.
        queue.enqueueLog(makeLog('late'))

        queue.exitFlush()

        const bodies = beaconMock.mock.calls.map(call => call[1] as string)
        expect(bodies.map(isEncodedBody)).toEqual([true, false])
        expect(await Promise.all(bodies.map(messages))).toEqual([['early'], ['late']])
    })

    it('scrubs the encoded copy and leaves the queued row for the send to scrub', async () => {
        const { scrub } = resolveFroggerOptions({ scrub: { rules: [...RECOMMENDED_RULES] } })
        setConfig({ scrub })
        const queue = new LogQueueService()
        const log = makeLog('secret', { password: 'hunter2' })
        queue.enqueueLog(log)
        await encoded()

        expect(log.ctx.password).toBe('hunter2')
        queue.exitFlush()

        const batch = await decodeBody<LoggerObjectBatch>(beaconMock.mock.calls[0]![1] as string)
        expect(batch.logs[0]!.ctx.password).not.toBe('hunter2')
    })
})
