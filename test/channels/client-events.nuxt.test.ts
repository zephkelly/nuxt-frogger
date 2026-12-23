// @vitest-environment nuxt
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'
import { useNuxtApp } from '#imports'

import type { EventObject, EventObjectBatch } from '../../src/runtime/shared/types/channels'

const { useRuntimeConfigMock } = vi.hoisted(() => ({
    useRuntimeConfigMock: vi.fn(),
}))

mockNuxtImport('useRuntimeConfig', () => useRuntimeConfigMock)

import { EventQueue } from '../../src/runtime/channels/app/queue'
import { useFroggerChannel } from '../../src/runtime/channels/app/composables/useFroggerChannel'
import { decodeBody, isEncodedBody } from '../../src/runtime/shared/utils/codec'

const INGEST = '/api/q'

function setConfig(publicFrogger: Record<string, unknown> = {}) {
    useRuntimeConfigMock.mockReturnValue({
        app: { baseURL: '/' },
        public: {
            frogger: {
                serverModule: true,
                app: 'test-app',
                baseUrl: '',
                ingest: { path: INGEST, encode: false, shared: false },
                channels: ['activity'],
                batch: { maxSize: 100, maxAge: 20, maxRetries: 3, retryDelay: 1 },
                ...publicFrogger,
            },
        },
    })
}

const event = (name: string): EventObject => ({ id: name, time: Date.now(), channel: 'activity', name, data: { n: 1 } })

let beaconMock: ReturnType<typeof vi.fn>
let postMock: ReturnType<typeof vi.fn>

beforeEach(() => {
    beaconMock = vi.fn().mockReturnValue(true)
    postMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('navigator', { sendBeacon: beaconMock })
    vi.stubGlobal('$fetch', postMock)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    delete (useNuxtApp() as unknown as Record<string, unknown>).$froggerEventQueue
})

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const wait = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms))
const names = (batch: EventObjectBatch) => batch.events.map(e => e.name)

describe('client event queue', () => {
    it('posts queued events together to the ingest route', async () => {
        setConfig()
        const queue = new EventQueue()
        queue.add(event('a'))
        queue.add(event('b'))

        await wait()

        expect(postMock).toHaveBeenCalledTimes(1)
        const [url, request] = postMock.mock.calls[0]!
        expect(url).toBe(INGEST)
        expect(names(request.body)).toEqual(['a', 'b'])
    })

    it('encodes when the route asks for it', async () => {
        setConfig({ ingest: { path: INGEST, encode: true, shared: true } })
        const queue = new EventQueue()
        queue.add(event('a'))

        await wait()

        expect(names(await decodeBody(postMock.mock.calls[0]![1].body))).toEqual(['a'])
    })

    it('retries a server failure and drops a rejected batch', async () => {
        setConfig()
        postMock.mockRejectedValueOnce({ response: { status: 500 } })
        const queue = new EventQueue()
        queue.add(event('a'))
        await wait(150)
        expect(postMock).toHaveBeenCalledTimes(2)

        postMock.mockClear()
        postMock.mockRejectedValue({ response: { status: 401 } })
        queue.add(event('b'))
        await wait(150)
        expect(postMock).toHaveBeenCalledTimes(1)
    })

    it('hands encoded bytes to the browser on exit, once', async () => {
        setConfig({
            ingest: { path: INGEST, encode: true, shared: true },
            batch: { maxSize: 100, maxAge: 60_000 },
        })
        const queue = new EventQueue()
        queue.add(event('early'))
        await wait(50)
        queue.add(event('late'))

        queue.exitFlush()
        queue.exitFlush()

        const bodies = beaconMock.mock.calls.map(call => call[1] as string)
        expect(bodies.map(isEncodedBody)).toEqual([true, false])
        expect(names(await decodeBody(bodies[0]!))).toEqual(['early'])
        expect(names(JSON.parse(bodies[1]!))).toEqual(['late'])
    })

    it('posts nothing from a static app with no relay', async () => {
        setConfig({ serverModule: false })
        const queue = new EventQueue()
        queue.add(event('a'))

        await wait()

        expect(postMock).not.toHaveBeenCalled()
    })
})

describe('useFroggerChannel', () => {
    it('emits an event with a session on a client channel', async () => {
        setConfig()
        useFroggerChannel('activity').emit('opened', { screen: 'home' })

        await wait()

        const batch = postMock.mock.calls[0]![1].body as EventObjectBatch
        expect(batch.events).toMatchObject([{ channel: 'activity', name: 'opened', data: { screen: 'home' } }])
        expect(batch.session?.id).toBeTruthy()
        expect(batch.events[0]).not.toHaveProperty('user')
    })

    it('sends nothing on a channel browsers may not emit on', async () => {
        setConfig()
        useFroggerChannel('audit').emit('bind', {})

        await wait()

        expect(postMock).not.toHaveBeenCalled()
    })
})
