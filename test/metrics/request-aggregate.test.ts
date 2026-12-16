import { describe, it, expect } from 'vitest'
import {
    createRequestAggregator,
    toSummaryMetric,
    REQUEST_SUMMARY_BOUNDS_MS,
    REQUEST_SUMMARY_METRIC,
    UNMATCHED_ROUTE,
    type RequestSample,
} from '../../src/runtime/metrics/shared/utils/request-aggregate'
import { resolveMetricsOptions } from '../../src/runtime/metrics/shared/utils/resolve-metrics'

const sample = (over: Partial<RequestSample> = {}): RequestSample => ({
    time: 60_000,
    method: 'GET',
    route: '/api/orders/:id',
    status: 200,
    durationMs: 20,
    ...over,
})

describe('request aggregator', () => {
    it('folds requests to one route into one histogram', () => {
        const aggregator = createRequestAggregator()
        for (const durationMs of [3, 5, 5.001, 800, 20000]) aggregator.add(sample({ durationMs }))

        const [window, ...rest] = aggregator.flush()
        expect(rest).toEqual([])
        expect(window!.summary).toMatchObject({ count: 5, sum: 20813.001, min: 3, max: 20000 })
        const counts = window!.summary.counts
        expect(counts).toHaveLength(REQUEST_SUMMARY_BOUNDS_MS.length + 1)
        // A bound is inclusive, and the last slot takes what is slower than every bound.
        expect(counts[0]).toBe(2)
        expect(counts[1]).toBe(1)
        expect(counts[REQUEST_SUMMARY_BOUNDS_MS.indexOf(1000)]).toBe(1)
        expect(counts.at(-1)).toBe(1)
        expect(counts.reduce((a, b) => a + b)).toBe(5)
    })

    it('keeps method, route, status class and minute apart', () => {
        const aggregator = createRequestAggregator()
        aggregator.add(sample())
        aggregator.add(sample({ method: 'POST' }))
        aggregator.add(sample({ route: '/api/users' }))
        aggregator.add(sample({ status: 503 }))
        aggregator.add(sample({ time: 120_000 }))
        aggregator.add(sample({ status: 204 }))

        const windows = aggregator.flush()
        expect(windows).toHaveLength(5)
        expect(windows[0]!.summary.count).toBe(2)
        expect(windows.map(w => w.statusClass)).toContain('5xx')
    })

    it('keeps the three slowest requests as exemplars, slowest first', () => {
        const aggregator = createRequestAggregator()
        for (const durationMs of [10, 900, 30, 500, 700]) {
            aggregator.add(sample({ durationMs, traceId: `trace-${durationMs}` }))
        }

        expect(aggregator.flush()[0]!.summary.exemplars.map(e => [e.durationMs, e.traceId, e.status])).toEqual([
            [900, 'trace-900', 200],
            [700, 'trace-700', 200],
            [500, 'trace-500', 200],
        ])
    })

    it('counts unmatched requests together and folds unknown methods', () => {
        const aggregator = createRequestAggregator()
        aggregator.add(sample({ route: undefined, method: 'PROPFIND', status: 404 }))
        aggregator.add(sample({ route: undefined, method: 'BREW', status: 404 }))

        const windows = aggregator.flush()
        expect(windows).toHaveLength(1)
        expect(windows[0]).toMatchObject({ route: UNMATCHED_ROUTE, method: '_OTHER', statusClass: '4xx' })
    })

    it('starts empty after a flush', () => {
        const aggregator = createRequestAggregator()
        aggregator.add(sample())
        aggregator.flush()
        expect(aggregator.flush()).toEqual([])
    })

    it('builds a metric point a downstream can tell from a duration', () => {
        const aggregator = createRequestAggregator()
        aggregator.add(sample({ durationMs: 10 }))
        aggregator.add(sample({ durationMs: 30 }))

        expect(toSummaryMetric(aggregator.flush()[0]!)).toMatchObject({
            time: 60_000,
            name: REQUEST_SUMMARY_METRIC,
            kind: 'histogram',
            unit: 'millisecond',
            value: 20,
            env: 'server',
            labels: {
                'http.request.method': 'GET',
                'http.route': '/api/orders/:id',
                'http.response.status_class': '2xx',
            },
            summary: { count: 2 },
        })
    })
})

describe('metrics.requests.aggregate', () => {
    const requestsOf = (requests: unknown) => {
        const resolved = resolveMetricsOptions({ requests: requests as never })
        return resolved && resolved.requests
    }

    it('is off unless asked for', () => {
        expect(requestsOf(true)).toEqual({ aggregate: false })
        expect(requestsOf({ aggregate: false })).toEqual({ aggregate: false })
    })

    it('takes a window, never shorter than a second', () => {
        expect(requestsOf({ aggregate: true })).toEqual({ aggregate: { windowMs: 10000 } })
        expect(requestsOf({ aggregate: { windowMs: 5 } })).toEqual({ aggregate: { windowMs: 1000 } })
        expect(requestsOf({ aggregate: { windowMs: 30000 } })).toEqual({ aggregate: { windowMs: 30000 } })
    })
})
