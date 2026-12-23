import type { H3Event } from 'h3'

import type { ResolvedRequestMetrics } from '../../shared/types/metric-options'
import type { TraceContext } from '../../../shared/types/trace-headers'

import { froggerMetrics } from './metrics'
import { ServerMetricsQueueService } from '../services/server-metrics-queue'
import { froggerInternal } from '../../../shared/utils/internal-log'
import { monotonicNow, elapsedMs } from '../../../shared/utils/now'
import { routePatternOf, isSelfRequest, HTTP_DURATION_BUCKETS } from '../../shared/utils/request-metrics'
import { createRequestAggregator, toSummaryMetric } from '../../shared/utils/request-aggregate'

export interface RequestMetricsHost {
    hooks: { hook: (name: any, handler: any) => unknown }
}

/** Times every request from Nitro's hooks, emitting a point each or a summary per window. */
export function registerRequestMetrics(
    nitroApp: RequestMetricsHost,
    requests: ResolvedRequestMetrics,
    ingestPath?: string,
): void {
    const aggregator = requests.aggregate ? createRequestAggregator() : null

    const record = (event: H3Event, start: number): void => {
        try {
            // Our own ingest: a metric about the metrics POST produces the next batch.
            if (isSelfRequest(event.path, ingestPath)) return

            const res = event.node?.res
            // A stream's duration is how long the client stayed, not how long the server took.
            if (String(res?.getHeader?.('content-type') ?? '').startsWith('text/event-stream')) return

            const method = event.method ?? 'GET'
            const status = res?.statusCode ?? 200
            const route = routePatternOf(event)
            const durationMs = elapsedMs(start)
            const traceContext = event.context.frogger as TraceContext | undefined

            if (aggregator) {
                // Preflights outnumber real requests on a cross-origin api and say nothing about it.
                if (method === 'OPTIONS') return
                aggregator.add({ time: Date.now(), method, route, status, durationMs, traceId: traceContext?.traceId })
                return
            }

            // Per-point mode drops what has no pattern: a raw path is one series per id.
            if (!route) return

            froggerMetrics.histogram('http.server.request.duration', durationMs / 1000, {
                unit: 'second',
                labels: {
                    'http.request.method': method,
                    'http.route': route,
                    'http.response.status_code': status,
                },
                // Advisory: nothing here aggregates, but a downstream that does should use OTel's.
                attr: { buckets: HTTP_DURATION_BUCKETS.join(',') },
                trace: traceContext?.traceId ? { traceId: traceContext.traceId, spanId: traceContext.spanId } : undefined,
            })
        }
        catch (err) {
            froggerInternal.error('Request metrics: failed to record', err)
        }
    }

    nitroApp.hooks.hook('request', (event: H3Event) => {
        // Monotonic: a wall-clock delta can go backwards across an NTP step.
        const start = monotonicNow()
        const res = event.node?.res
        // Nitro's error handler sends the response itself, so h3 skips `afterResponse` for every thrown error.
        if (typeof res?.once === 'function') res.once('finish', () => record(event, start))
        else event.context.froggerRequestStart = start
    })

    nitroApp.hooks.hook('afterResponse', (event: H3Event) => {
        const start = event.context.froggerRequestStart as number | undefined
        if (start !== undefined) record(event, start)
    })

    if (!aggregator || !requests.aggregate) return

    const flush = (): void => {
        for (const window of aggregator.flush()) {
            ServerMetricsQueueService.getInstance().enqueueMetric(toSummaryMetric(window))
        }
    }

    const timer = setInterval(flush, requests.aggregate.windowMs)
    timer.unref?.()

    nitroApp.hooks.hook('close', async () => {
        clearInterval(timer)
        flush()
        // The queue plugin's own close hook has already run, so drain again for these.
        await ServerMetricsQueueService.getInstance().drain()
    })
}
