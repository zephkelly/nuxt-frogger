import { createServer, type Server } from 'node:http'
import { fetchNodeRequestHandler } from 'node-mock-http'
import type { AddressInfo } from 'node:net'
import { createApp, createError, createRouter, defineEventHandler, send, setResponseHeader, toNodeListener, type H3Event } from 'h3'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import type { MetricObject } from '../../src/runtime/metrics/shared/types/metric'
import type { ResolvedRequestMetrics } from '../../src/runtime/metrics/shared/types/metric-options'
import { resetMetricRegistry } from '../../src/runtime/metrics/shared/api/registry'

const state = vi.hoisted(() => ({
    enqueued: [] as unknown[],
    drains: 0,
}))

vi.mock('../../src/runtime/metrics/server/services/server-metrics-queue', () => ({
    ServerMetricsQueueService: {
        getInstance: () => ({
            enqueueMetric: (metric: unknown) => state.enqueued.push(metric),
            drain: async () => { state.drains++ },
        }),
    },
}))

const { registerRequestMetrics } = await import('../../src/runtime/metrics/server/utils/request-recorder')

type Hook = (...args: unknown[]) => unknown

let server: Server
let listener: ReturnType<typeof toNodeListener>
let origin: string
let hooks: Map<string, Hook[]>

const callHook = async (name: string, ...args: unknown[]) => {
    for (const hook of hooks.get(name) ?? []) await hook(...args)
}

/** h3 wired the way Nitro wires it, including an error handler that sends the response itself. */
async function boot(requests: ResolvedRequestMetrics) {
    state.enqueued = []
    state.drains = 0
    hooks = new Map()
    registerRequestMetrics(
        { hooks: { hook: (name: string, fn: Hook) => hooks.set(name, [...(hooks.get(name) ?? []), fn]) } },
        requests,
    )

    const app = createApp({
        onRequest: (event: H3Event) => callHook('request', event),
        onAfterResponse: (event: H3Event) => callHook('afterResponse', event),
        onError: (error, event) => send(event, JSON.stringify({ statusCode: error.statusCode })),
    })
    const router = createRouter()
    router.get('/api/orders/:id', defineEventHandler(() => ({ ok: true })))
    router.options('/api/orders/:id', defineEventHandler(() => ''))
    router.get('/api/boom', defineEventHandler(() => {
        throw createError({ statusCode: 500 })
    }))
    router.get('/api/denied', defineEventHandler(() => {
        throw createError({ statusCode: 403 })
    }))
    router.get('/api/_frogger/logs', defineEventHandler(() => ''))
    router.get('/api/stream', defineEventHandler((event) => {
        setResponseHeader(event, 'content-type', 'text/event-stream')
        return 'data: hi\n\n'
    }))
    app.use(router)

    for (let i = 0; i < 260; i++) router.get(`/api/many/${i}`, defineEventHandler(() => 'ok'))

    listener = toNodeListener(app)
    server = createServer(listener)
    await new Promise<void>(resolve => server.listen(0, resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const hit = async (path: string, init?: RequestInit) => {
    await (await fetch(`${origin}${path}`, init)).text()
    // `finish` fires just after the client has the body.
    await new Promise(resolve => setTimeout(resolve, 5))
}

/** How Nitro serves its own `$fetch` calls: no socket, mock request and response. */
const internalFetch = (path: string) => fetchNodeRequestHandler(listener, `http://localhost${path}`)

const metrics = () => state.enqueued as MetricObject[]

beforeEach(() => resetMetricRegistry())
afterEach(async () => {
    await callHook('close')
    await new Promise(resolve => server.close(resolve))
})

describe('request metrics plugin: one point per request', () => {
    it('records a request once, under its route pattern', async () => {
        await boot({ aggregate: false })
        await hit('/api/orders/42')
        expect(metrics()).toHaveLength(1)
        expect(metrics()[0]!.labels).toMatchObject({ 'http.route': '/api/orders/:id', 'http.response.status_code': 200 })
    })

    it('records requests whose handler threw, where afterResponse never fires', async () => {
        await boot({ aggregate: false })
        await hit('/api/boom')
        await hit('/api/denied')
        expect(metrics().map(m => m.labels!['http.response.status_code'])).toEqual([500, 403])
    })

    it('ignores its own ingest routes and event streams', async () => {
        await boot({ aggregate: false })
        await hit('/api/_frogger/logs')
        await hit('/api/stream')
        expect(metrics()).toEqual([])
    })

    it('drops a request no route matched', async () => {
        await boot({ aggregate: false })
        await hit('/nope/123')
        expect(metrics()).toEqual([])
    })

    it('records an internal call made without a socket', async () => {
        await boot({ aggregate: false })
        await internalFetch('/api/orders/7')
        await internalFetch('/api/boom')
        expect(metrics().map(m => m.labels!['http.response.status_code'])).toEqual([200, 500])
    })
})

describe('request metrics plugin: summaries', () => {
    it('sends nothing until the window closes, then one point per route and status class', async () => {
        await boot({ aggregate: { windowMs: 60_000 } })
        await hit('/api/orders/1')
        await hit('/api/orders/2')
        await hit('/api/boom')
        await hit('/nope/123')
        await hit('/api/orders/1', { method: 'OPTIONS' })
        expect(metrics()).toEqual([])

        await callHook('close')
        const points = metrics().map(m => [m.name, m.labels!['http.route'], m.labels!['http.response.status_class'], m.summary!.count])
        expect(points).toEqual([
            ['http.server.request.summary', '/api/orders/:id', '2xx', 2],
            ['http.server.request.summary', '/api/boom', '5xx', 1],
            ['http.server.request.summary', '(unmatched)', '4xx', 1],
        ])
        expect(state.drains).toBe(1)
    })

    it('keeps every route of a large api apart, past the registry cap', async () => {
        await boot({ aggregate: { windowMs: 60_000 } })
        for (let i = 0; i < 260; i++) await internalFetch(`/api/many/${i}`)
        await callHook('close')
        expect(new Set(metrics().map(m => m.labels!['http.route'])).size).toBe(260)
    })

    it('flushes on its timer', async () => {
        await boot({ aggregate: { windowMs: 30 } })
        await hit('/api/orders/1')
        await new Promise(resolve => setTimeout(resolve, 80))
        expect(metrics()).toHaveLength(1)
    })
})
