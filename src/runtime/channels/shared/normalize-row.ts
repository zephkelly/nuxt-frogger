import type { EventObject } from '../../shared/types/channels'
import type { TraceContext } from '../../shared/types/trace-headers'
import { uuidv7 } from '../../shared/utils/uuid'
import { INGEST_LIMITS } from '../../server/utils/validate-log-batch'

/** Ceilings on a row from outside the process. */
export const EVENT_LIMITS = {
    maxEventsPerBatch: 1000,
    maxNameLength: 200,
    maxIdLength: 64,
    maxDataBytes: 32 * 1024,
} as const

const isObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value)

const shortString = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined

const isTrace = (value: unknown): value is TraceContext =>
    isObject(value) && typeof value.traceId === 'string' && typeof value.spanId === 'string'

const isSource = (value: unknown): value is { name: string, version: string } =>
    isObject(value) && typeof value.name === 'string' && typeof value.version === 'string'

const isSession = (value: unknown): value is { id: string, sampled: boolean } =>
    isObject(value) && !!shortString(value.id, EVENT_LIMITS.maxIdLength) && typeof value.sampled === 'boolean'

/**
 * Turn an untrusted row into an `EventObject` on `channel`, or `null` when it
 * cannot be one. `time` is clamped rather than refused: a device whose clock
 * woke up wrong still did the thing.
 */
export function normalizeRow(channel: string, input: unknown, now: number = Date.now()): EventObject | null {
    if (!isObject(input)) return null
    const row = input

    const name = shortString(row.name, EVENT_LIMITS.maxNameLength)
    if (!name) return null

    const data = row.data === undefined ? {} : row.data
    if ((JSON.stringify(data)?.length ?? 0) > EVENT_LIMITS.maxDataBytes) return null

    const time = typeof row.time === 'number' && Number.isFinite(row.time) ? row.time : now

    const event: EventObject = {
        id: shortString(row.id, EVENT_LIMITS.maxIdLength) ?? uuidv7(),
        time: Math.min(
            Math.max(time, now - INGEST_LIMITS.maxClockSkewPastMs),
            now + INGEST_LIMITS.maxClockSkewFutureMs,
        ),
        channel,
        name,
        data,
    }

    if (isTrace(row.trace)) event.trace = row.trace
    if (isSource(row.source)) event.source = row.source
    if (isSession(row.session)) event.session = row.session
    const user = shortString(row.user, EVENT_LIMITS.maxNameLength)
    if (user) event.user = user
    const route = shortString(row.route, EVENT_LIMITS.maxNameLength * 2)
    if (route) event.route = route

    return event
}
