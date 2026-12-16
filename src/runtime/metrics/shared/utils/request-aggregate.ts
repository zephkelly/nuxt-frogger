import type { MetricObject, RequestExemplar, RequestSummary } from '../types/metric'
import { uuidv7 } from '../../../shared/utils/uuid'

export const REQUEST_SUMMARY_METRIC = 'http.server.request.summary'

/** Upper bucket bounds in milliseconds; `counts` has one extra slot for anything slower. */
export const REQUEST_SUMMARY_BOUNDS_MS = [5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 10000]

export const UNMATCHED_ROUTE = '(unmatched)'

const MAX_EXEMPLARS = 3
/** A request line can carry any token as its method, and each one would be its own series. */
const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])

export interface RequestSample {
    time: number
    method: string
    route: string | undefined
    status: number
    durationMs: number
    traceId?: string
}

export interface RequestWindow {
    /** When the first request of this window finished. */
    time: number
    method: string
    route: string
    statusClass: string
    summary: RequestSummary
}

const roundMs = (ms: number): number => Math.round(ms * 1000) / 1000

function bucketOf(durationMs: number): number {
    const index = REQUEST_SUMMARY_BOUNDS_MS.findIndex(bound => durationMs <= bound)
    return index === -1 ? REQUEST_SUMMARY_BOUNDS_MS.length : index
}

function keepSlowest(exemplars: RequestExemplar[], next: RequestExemplar): void {
    exemplars.push(next)
    exemplars.sort((a, b) => b.durationMs - a.durationMs)
    if (exemplars.length > MAX_EXEMPLARS) exemplars.length = MAX_EXEMPLARS
}

/** Folds requests into one histogram per minute, method, route and status class. */
export function createRequestAggregator() {
    let windows = new Map<string, RequestWindow>()

    return {
        add(sample: RequestSample): void {
            const method = KNOWN_METHODS.has(sample.method) ? sample.method : '_OTHER'
            const route = sample.route ?? UNMATCHED_ROUTE
            const statusClass = `${Math.floor(sample.status / 100)}xx`
            const durationMs = roundMs(sample.durationMs)
            // The minute is part of the key so a point never straddles two rollup rows.
            const key = `${Math.floor(sample.time / 60_000)} ${method} ${statusClass} ${route}`

            let window = windows.get(key)
            if (!window) {
                window = {
                    time: sample.time,
                    method,
                    route,
                    statusClass,
                    summary: {
                        count: 0,
                        sum: 0,
                        min: durationMs,
                        max: durationMs,
                        bounds: [...REQUEST_SUMMARY_BOUNDS_MS],
                        counts: new Array(REQUEST_SUMMARY_BOUNDS_MS.length + 1).fill(0),
                        exemplars: [],
                    },
                }
                windows.set(key, window)
            }

            const { summary } = window
            summary.count++
            summary.sum = roundMs(summary.sum + durationMs)
            summary.min = Math.min(summary.min, durationMs)
            summary.max = Math.max(summary.max, durationMs)
            summary.counts[bucketOf(durationMs)]!++

            const exemplar: RequestExemplar = { time: sample.time, durationMs, status: sample.status }
            if (sample.traceId) exemplar.traceId = sample.traceId
            keepSlowest(summary.exemplars, exemplar)
        },

        flush(): RequestWindow[] {
            const flushed = [...windows.values()]
            windows = new Map()
            return flushed
        },
    }
}

/** Built by hand: the registry's label cap would fold a large api's routes into an overflow series. */
export function toSummaryMetric(window: RequestWindow): MetricObject {
    return {
        id: uuidv7(),
        time: window.time,
        name: REQUEST_SUMMARY_METRIC,
        kind: 'histogram',
        value: roundMs(window.summary.sum / window.summary.count),
        unit: 'millisecond',
        env: 'server',
        labels: {
            'http.request.method': window.method,
            'http.route': window.route,
            'http.response.status_class': window.statusClass,
        },
        summary: window.summary,
    }
}
