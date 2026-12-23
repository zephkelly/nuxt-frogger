import { type H3Event, H3Error, getHeader, createError } from 'h3'

import type { MetricObjectBatch } from '../../shared/types/metric-batch'
import { ServerMetricsQueueService } from '../services/server-metrics-queue'
import { froggerInternal } from '../../../shared/utils/internal-log'
import { safeRequestIp } from '../../../server/utils/read-bounded-body'

/**
 * Detect a circular metrics-processing chain (same convention as the log
 * ingest route: a duplicate in `meta.processChain`, or a batch older than 10
 * minutes indicating a retry loop).
 */
function detectMetricsLoop(batch: MetricObjectBatch): { isLoop: boolean; reason?: string } {
    if (!batch.meta) return { isLoop: false }

    const chain = batch.meta.processChain
    if (chain && chain.length > 0) {
        const chainSet = new Set(chain)
        if (chainSet.size !== chain.length) {
            return { isLoop: true, reason: 'Circular metrics processing chain detected' }
        }
    }

    if (batch.meta.time) {
        const age = Date.now() - batch.meta.time
        if (age > 600000) {
            return { isLoop: true, reason: `Metrics older than 10 minutes (${Math.round(age / 1000)}s) - possible retry loop` }
        }
    }

    return { isLoop: false }
}

/** Accept a parsed metric batch, from the metrics route or the combined one. */
export function ingestMetricBatch(event: H3Event, parsed: unknown): void {
    const batch = parsed as MetricObjectBatch

    try {
        if (!batch || !Array.isArray(batch.metrics)) {
            throw createError({
                statusCode: 400,
                statusMessage: 'Invalid metrics batch',
                data: { error: 'FROGGER_METRICS_BAD_BODY' },
            })
        }

        const loop = detectMetricsLoop(batch)
        if (loop.isLoop) {
            froggerInternal.error(`🚨 METRICS LOOP DETECTED: ${loop.reason}`)
            throw createError({
                statusCode: 400,
                statusMessage: 'Metrics loop detected',
                data: { error: 'FROGGER_METRICS_LOOP_DETECTED', reason: loop.reason },
            })
        }

        // Stamp the raw User-Agent server-side (UA parsing / geo is deferred to
        // Phase 3 - zero new deps here). Rides the batch envelope, never a point.
        const ua = getHeader(event, 'user-agent')
        if (ua) {
            batch.context = { ...batch.context, ua }
        }

        batch.meta = {
            ...batch.meta,
            received: { at: Date.now(), ip: safeRequestIp(event) },
        }

        ServerMetricsQueueService.getInstance().enqueueBatch(batch)
    }
    catch (error: unknown) {
        if (error instanceof H3Error) {
            throw error
        }
        throw createError({
            statusCode: 500,
            statusMessage: 'Internal Server Error',
        })
    }
}
