import type { MetricContext } from './metric-batch'
import type { FroggerResource } from '../../../shared/types/resource'

/**
 * The metrics subsystem's raw event type. Deliberately shares ZERO types with
 * the logging pipeline's {@link LoggerObject}: a metric is a trace-linked
 * measurement, never a log with a numeric field.
 *
 * The whole subsystem stores raw, per-event deltas and aggregates on read
 * (percentiles/bucketing are computed by whatever consumes the JSON-lines
 * file or the downstream store) - nothing here is ever pre-aggregated into a
 * series at ingest, which is the cardinality/`metric→trace`-severing footgun
 * that killed Sentry's pre-aggregated custom metrics.
 *
 * The one exception is opt-in: `metrics.requests.aggregate` folds request
 * timings into {@link RequestSummary} points, keeping the slowest as exemplars.
 */

/** Locked at definition - never inferred, never changed after the fact. */
export type MetricKind = 'counter' | 'gauge' | 'histogram'

/**
 * Indexed dimensions only: low-cardinality values safe to build a series index
 * on (a web-vital `rating`, a route *pattern*). NEVER ids, urls or free-form
 * user input - those belong in {@link MetricObject.attr}.
 */
export type MetricLabels = Record<string, string | number | boolean>

/** One of the slowest requests behind a summary point. */
export interface RequestExemplar {
    /** Epoch milliseconds the request finished. */
    time: number
    durationMs: number
    status: number
    traceId?: string
}

/** A latency histogram over many requests. All durations are milliseconds. */
export interface RequestSummary {
    count: number
    sum: number
    min: number
    max: number
    /** Upper bucket bounds; `counts` has one more entry, for anything slower than the last. */
    bounds: number[]
    counts: number[]
    exemplars: RequestExemplar[]
}

export interface MetricObject {
    /**
     * uuidv7, minted where the point is constructed and preserved across relay
     * hops. Time-ordered, so it doubles as a sort and dedupe key for a batch
     * retried after a lost response.
     */
    id: string

    /** Epoch milliseconds the measurement was taken. */
    time: number

    /** Dot-namespaced metric name, e.g. `web.vital.lcp`. */
    name: string

    /** The metric kind, locked at the point the metric is defined. */
    kind: MetricKind

    /** The measured value (a raw delta for histograms, never a running sum). */
    value: number

    /**
     * Base unit, following the OTel/Prometheus base-unit convention:
     * `'second'`, `'byte'`, or `''` (unitless, e.g. CLS).
     */
    unit?: string

    /**
     * Indexed dimensions ONLY (rating, route pattern). Every distinct label
     * combination is a distinct series on read, so this stays bounded and
     * low-cardinality by construction - ids/urls/deltas go in {@link attr}.
     */
    labels?: MetricLabels

    /** Which side, and which phase, produced the measurement. */
    env: 'ssr' | 'csr' | 'client' | 'server'

    /**
     * Origin app (name + version), stamped from the batch envelope's `app` at
     * ingest - the same idiom as `log.source`. A relay re-batches under its own
     * identity, so downstream attribution reads this, never the outer batch.
     */
    source?: { name: string; version: string }

    /**
     * Device/network envelope, denormalised from the batch's `context` onto
     * each point at ingest so it survives the bare-array transport contract.
     * Collected and transmitted once per batch; never part of {@link labels}.
     */
    context?: MetricContext

    /** Session identity + sampling decision, denormalised like {@link context}. */
    session?: { id: string; sampled: boolean }

    /**
     * Correlation id for the acting user, mirroring the log pipeline's
     * `ctx.user` convention. A top-level field and explicitly NOT a label:
     * every distinct label combination is a series, so a user id in
     * {@link labels} would multiply the series count by the user count.
     */
    user?: string

    /**
     * Exemplar pointer to the trace this measurement belongs to - a pointer,
     * not a log. The referenced trace's logs may not exist (a sampled-out
     * session still emits metrics), so consumers must treat this as a
     * best-effort link, never a foreign key.
     */
    trace?: { traceId: string; spanId?: string }

    /**
     * Deployment identity, denormalised from the batch envelope at ingest like
     * {@link context}.
     */
    resource?: FroggerResource

    /**
     * Non-indexed detail: high-cardinality fields carried for a single event
     * but never indexed into a series (the web-vital instance `id`, the raw
     * `delta`, `navigationType`).
     */
    attr?: Record<string, string | number | boolean>

    /** Present on `http.server.request.summary` points only; `value` is then the mean. */
    summary?: RequestSummary
}
