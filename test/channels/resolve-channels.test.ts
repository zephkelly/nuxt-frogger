import { describe, it, expect } from 'vitest'

import {
    resolveChannels,
    resolveClientEndpoint,
    resolveIngest,
} from '../../src/runtime/shared/utils/resolve-channels'
import { resolveFroggerOptions } from '../../src/runtime/shared/utils/resolve-options'
import { takesChannel } from '../../src/runtime/shared/types/transports'
import { fileTransport, memoryTransport, observeTransport } from '../../src/runtime/shared/transports/factories'
import {
    DEFAULT_INGEST_ENDPOINT,
    DEFAULT_LOGGING_ENDPOINT,
} from '../../src/runtime/shared/types/module-options'

describe('resolveChannels', () => {
    it('defaults to a batched, server-only, scrubbed channel', () => {
        expect(resolveChannels({ usage: {} })).toEqual({
            usage: { delivery: 'batch', client: false, scrub: true },
        })
    })

    it.each(['log', 'metric', 'Audit', 'with space', ''])('refuses the name %j', (name) => {
        expect(() => resolveChannels({ [name]: {} })).toThrow(/channel/i)
    })

    it('refuses an unknown delivery', () => {
        expect(() => resolveChannels({ a: { delivery: 'later' as 'sync' } })).toThrow(/delivery/)
    })
})

describe('resolveIngest', () => {
    const serverOnly = resolveChannels({ audit: { delivery: 'sync' } })
    const browser = resolveChannels({ activity: { client: true } })

    it('adds no route for a config with neither ingest nor a client channel', () => {
        expect(resolveIngest(undefined, serverOnly)).toBe(false)
    })

    it('gives a client channel the default route without moving logs onto it', () => {
        expect(resolveIngest(undefined, browser)).toEqual({
            path: DEFAULT_INGEST_ENDPOINT, encode: false, shared: false,
        })
    })

    it('moves logs and metrics only when ingest is configured', () => {
        expect(resolveIngest({ path: '/api/q', encode: true }, {})).toEqual({
            path: '/api/q', encode: true, shared: true,
        })
    })

    it.each(['api/q', '//evil.example', 'https://evil.example'])('refuses the path %j', (path) => {
        expect(() => resolveIngest({ path }, {})).toThrow(/ingest\.path/)
    })

    it('keeps a disabled or custom endpoint over the ingest path', () => {
        const ingest = resolveIngest({ path: '/api/q' }, {})

        expect(resolveClientEndpoint(false, DEFAULT_LOGGING_ENDPOINT, ingest)).toBe(false)
        expect(resolveClientEndpoint('/mine', DEFAULT_LOGGING_ENDPOINT, ingest)).toBe('/mine')
        expect(resolveClientEndpoint(undefined, DEFAULT_LOGGING_ENDPOINT, ingest)).toBe('/api/q')
        expect(resolveClientEndpoint(DEFAULT_LOGGING_ENDPOINT, DEFAULT_LOGGING_ENDPOINT, ingest)).toBe('/api/q')
    })
})

describe('resolveFroggerOptions with channels and ingest', () => {
    it('points logs and metrics at the ingest path', () => {
        const resolved = resolveFroggerOptions({ ingest: { path: '/api/q' }, metrics: true })

        expect(resolved.public.endpoint).toBe('/api/q')
        expect(resolved.metrics && resolved.metrics.public.endpoint).toBe('/api/q')
    })

    it('keeps the old routes when only channels are configured', () => {
        const resolved = resolveFroggerOptions({ channels: { activity: { client: true } }, metrics: true })

        expect(resolved.public.endpoint).toBe(DEFAULT_LOGGING_ENDPOINT)
    })

    it('gives a transport logs only, unless it lists channels', () => {
        const resolved = resolveFroggerOptions({
            channels: { audit: {} },
            transports: [
                memoryTransport({ name: 'logs' }),
                memoryTransport({ name: 'audit', channels: ['audit'] }),
                fileTransport({ channels: ['audit'] }),
            ],
        })
        const [logs, audit, file] = resolved.transports.server

        expect([takesChannel(logs!, 'log'), takesChannel(logs!, 'audit')]).toEqual([true, false])
        expect([takesChannel(audit!, 'log'), takesChannel(audit!, 'audit')]).toEqual([false, true])
        expect([takesChannel(file!, 'log'), takesChannel(file!, 'audit')]).toEqual([false, true])
    })

    it('has observe take channel rows as log rows', () => {
        const resolved = resolveFroggerOptions({
            channels: { audit: {} },
            transports: [
                { ...observeTransport({ url: 'https://observe.example', key: 'k' }), channels: ['log', 'audit'] },
            ],
        })

        expect(resolved.transports.server[0]).toMatchObject({ eventsAs: 'logs', channels: ['log', 'audit'] })
    })
})
