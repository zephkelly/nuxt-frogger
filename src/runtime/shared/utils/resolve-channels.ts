import type { BatchOptions } from '../types/batch'
import type { ChannelOptions, ResolvedChannel } from '../types/channels'
import { RESERVED_CHANNELS } from '../types/channels'
import type { IngestConfig, ResolvedIngest } from '../types/module-options'
import {
    DEFAULT_INGEST_ENDPOINT,
    DEFAULT_LOGGING_ENDPOINT,
} from '../types/module-options'

const CHANNEL_NAME = /^[a-z][a-z0-9_-]*$/

/**
 * Normalise the `channels` option. A bad entry throws rather than being skipped:
 * a channel carries records an app is relying on, so a build that quietly left
 * one out would lose them with no signal. `batch` is what a channel's own
 * batching fills in from.
 */
export function resolveChannels(
    channels: Record<string, ChannelOptions> | undefined,
    batch: BatchOptions = {},
): Record<string, ResolvedChannel> {
    const resolved: Record<string, ResolvedChannel> = {}

    for (const [name, options] of Object.entries(channels ?? {})) {
        if (!CHANNEL_NAME.test(name)) {
            throw new Error(`Frogger channel "${name}" is not a valid name: use lowercase letters, digits, "-" and "_".`)
        }
        if (RESERVED_CHANNELS.includes(name)) {
            throw new Error(`Frogger channel name "${name}" is reserved.`)
        }

        const delivery = options?.delivery ?? 'batch'
        if (delivery !== 'sync' && delivery !== 'batch') {
            throw new Error(`Frogger channel "${name}" has delivery "${delivery}": use 'sync' or 'batch'.`)
        }

        resolved[name] = {
            delivery,
            client: options?.client ?? false,
            scrub: options?.scrub ?? true,
            ...(options?.batch ? { batch: { ...batch, sortingWindowMs: 0, ...options.batch } } : {}),
        }
    }

    return resolved
}

/**
 * Normalise `ingest`. `false` means no combined route: nothing was asked for and
 * no browser emits on a channel.
 */
export function resolveIngest(
    ingest: IngestConfig | undefined,
    channels: Record<string, ResolvedChannel>,
): ResolvedIngest | false {
    const hasClientChannel = Object.values(channels).some(channel => channel.client)
    if (ingest === undefined && !hasClientChannel) return false

    const path = ingest?.path ?? DEFAULT_INGEST_ENDPOINT
    if (!path.startsWith('/') || path.startsWith('//')) {
        throw new Error(`Frogger ingest.path "${path}" must be a path on this app, starting with "/".`)
    }

    return {
        path,
        encode: ingest?.encode ?? false,
        // Only a configured `ingest` moves logs and metrics off their own routes.
        shared: ingest !== undefined,
    }
}

/**
 * Where a client queue posts. `false` disables it; an endpoint the app chose
 * wins; otherwise the default route gives way to a configured ingest path.
 */
export function resolveClientEndpoint(
    configured: string | false | undefined,
    fallback: string,
    ingest: ResolvedIngest | false,
): string | false {
    if (configured === false) return false
    if (configured !== undefined && configured !== fallback) return configured
    if (ingest && ingest.shared) return ingest.path
    return fallback
}

export function resolveLogEndpoint(
    configured: string | false | undefined,
    ingest: ResolvedIngest | false,
): string | false {
    return resolveClientEndpoint(configured, DEFAULT_LOGGING_ENDPOINT, ingest)
}
