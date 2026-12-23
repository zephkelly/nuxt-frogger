import type { BatchOptions } from '../types/batch'

import { froggerInternal } from '../utils/internal-log'
import { recordDelivered, recordDropped, recordEnqueued } from '../utils/health'
import { backoffDelay } from '../utils/backoff'

export interface BatchBufferOptions<T> extends BatchOptions {
    /** Names this buffer in diagnostics and drop reasons. */
    label: string
    /** Epoch ms of an item: the buffer's order and its sorting window. */
    timeOf: (item: T) => number
    /** Deliver one batch. A rejection is retried. */
    send: (items: T[]) => Promise<void>
    /** Deliver again after `error`. Defaults to `send`. */
    resend?: (items: T[], error: unknown) => Promise<void>
    /** A false drops the batch as rejected instead of retrying it. */
    isRetryable?: (error: unknown) => boolean
    /** A wait the destination asked for, in ms, used over the computed backoff. */
    retryAfter?: (error: unknown) => number | undefined
}

interface PendingRetry<T> {
    attempts: number
    items: T[]
}

/**
 * The one batching core: a time-ordered buffer with a ceiling, a flush on size
 * or age, bounded retry and a drain. The log transport, the channel pipelines
 * and the client event queue are all instances of it.
 */
export class BatchBuffer<T> {
    private items: T[] = []
    private timer: ReturnType<typeof setTimeout> | null = null
    private flushing: boolean = false
    private retries: Map<string, PendingRetry<T>> = new Map()
    private flushPromise: Promise<void> = Promise.resolve()

    /** `options` is read on every use, so an owner may change it after this. */
    constructor(private readonly options: BatchBufferOptions<T>) {}

    get size(): number {
        return this.items.length
    }

    /** Everything not yet delivered, oldest first, without removing it. */
    pending(): T[] {
        const retrying = [...this.retries.values()].flatMap(retry => retry.items)
        return [...retrying, ...this.items]
    }

    /**
     * Remove and return everything not yet delivered, cancelling retries. For a
     * page exit, where the caller sends it some other way.
     */
    takeAll(): T[] {
        const taken = this.pending()

        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
        this.items = []
        this.retries.clear()

        return taken
    }

    add(items: T[]): void {
        if (items.length === 0) return

        for (const item of items) {
            this.insertSorted(item)
        }

        recordEnqueued(items.length)
        this.enforceCeiling()

        if (this.options.maxSize && this.items.length >= this.options.maxSize) {
            this.handleMaxSizeReached()
            return
        }

        this.scheduleFlush()
    }

    async flush(): Promise<void> {
        if (this.flushing) return

        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }

        if (this.items.length === 0) return

        this.flushing = true

        try {
            const cutoff = Date.now() - this.sortingWindow()
            const due = this.items.filter(item => this.options.timeOf(item) <= cutoff)

            if (due.length === 0) {
                this.scheduleFlush(this.sortingWindow())
                return
            }

            this.items = this.items.filter(item => this.options.timeOf(item) > cutoff)

            const batchId = `batch-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`

            try {
                await this.options.send(due)
                recordDelivered(due.length)
                this.retries.delete(batchId)
            }
            catch (error) {
                froggerInternal.error(`${this.options.label}: failed to flush batch ${batchId}:`, error)

                if (this.options.isRetryable && !this.options.isRetryable(error)) {
                    this.dropRejected(due, error)
                }
                else if (this.options.retryOnFailure) {
                    this.handleFailure(batchId, due, error)
                }
                else {
                    froggerInternal.error(`${this.options.label}: dropped ${due.length} records after a failed flush`)
                    recordDropped('retriesExhausted', due.length, `${this.options.label}: retries are disabled`)
                }
            }
        }
        finally {
            this.flushing = false

            if (this.items.length > 0) {
                this.scheduleFlush(Math.min(this.maxAge(), this.sortingWindow() || this.maxAge()))
            }
        }
    }

    async forceFlush(): Promise<void> {
        await this.flushPromise
        return this.flush()
    }

    /**
     * Deliver EVERYTHING buffered, ignoring the sorting window: on a shutdown or
     * crash path "wait for stragglers" means "lose the batch". Items leave the
     * buffer before sending, so a scheduled flush cannot send them twice.
     */
    async drain(): Promise<void> {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }

        await this.flushPromise.catch(() => {})

        if (this.items.length === 0) return

        const due = this.items
        this.items = []

        try {
            await this.options.send(due)
        }
        catch (error) {
            froggerInternal.error(`${this.options.label}: failed to drain ${due.length} records:`, error)
        }
    }

    private maxAge(): number {
        return this.options.maxAge ?? 15_000
    }

    private sortingWindow(): number {
        return this.options.sortingWindowMs ?? 0
    }

    private insertSorted(item: T): void {
        const time = this.options.timeOf(item)
        let left = 0
        let right = this.items.length

        while (left < right) {
            const mid = Math.floor((left + right) / 2)
            if (this.options.timeOf(this.items[mid]!) <= time) {
                left = mid + 1
            }
            else {
                right = mid
            }
        }

        this.items.splice(left, 0, item)
    }

    private handleMaxSizeReached(): void {
        const now = Date.now()
        const cutoff = now - this.sortingWindow()

        if (this.items.some(item => this.options.timeOf(item) <= cutoff)) {
            this.scheduleFlush(0)
            return
        }

        const oldest = this.options.timeOf(this.items[0]!)
        this.scheduleFlush(Math.max(0, oldest + this.sortingWindow() - now))
    }

    /**
     * Shed load rather than growing without bound: `maxSize` only SCHEDULES a
     * flush, so a dead destination would otherwise grow the buffer until the
     * process died. Oldest first, as every buffer here does.
     */
    private enforceCeiling(): void {
        const ceiling = this.options.maxQueueSize
        if (!ceiling || this.items.length <= ceiling) return

        const overflow = this.items.length - ceiling
        this.items.splice(0, overflow)

        recordDropped('overflow', overflow, `${this.options.label} exceeded maxQueueSize (${ceiling})`)
    }

    private dropRejected(items: T[], error: unknown): void {
        froggerInternal.error(`${this.options.label}: ${items.length} records rejected, not retrying:`, error)
        recordDropped('rejected4xx', items.length, `${this.options.label}: the destination rejected the batch`)
    }

    private handleFailure(batchId: string, items: T[], error: unknown): void {
        const attempts = this.retries.get(batchId)?.attempts ?? 0
        const maxRetries = this.options.maxRetries ?? 5

        if (attempts >= maxRetries) {
            froggerInternal.error(`${this.options.label}: maximum retry attempts (${maxRetries}) reached for batch ${batchId}. Dropping ${items.length} records.`)
            this.retries.delete(batchId)
            recordDropped('retriesExhausted', items.length, `${this.options.label}: batch ${batchId} exhausted ${maxRetries} retries`)
            return
        }

        // Each pending retry pins its batch in a timer closure, so a destination
        // that never recovers is bounded here as the buffer is above.
        const maxConcurrent = this.options.maxConcurrentRetries
        if (maxConcurrent && this.retries.size >= maxConcurrent && !this.retries.has(batchId)) {
            const oldest = this.retries.keys().next().value
            if (oldest !== undefined) {
                this.retries.delete(oldest)
                recordDropped('overflow', 0, `abandoned retry for batch ${oldest}: too many concurrent retries`)
            }
        }

        this.retries.set(batchId, { attempts: attempts + 1, items })

        const delay = this.options.retryAfter?.(error)
            ?? backoffDelay(attempts, { baseMs: this.options.retryDelay ?? 1000 })

        froggerInternal.warn(`${this.options.label}: retry #${attempts + 1} for batch ${batchId} in ${delay}ms`)

        setTimeout(async () => {
            if (!this.retries.has(batchId)) return

            try {
                await (this.options.resend
                    ? this.options.resend(items, error)
                    : this.options.send(items))
                froggerInternal.debug(`${this.options.label}: retry of batch ${batchId} succeeded`)
                this.retries.delete(batchId)
            }
            catch (retryError) {
                froggerInternal.error(`${this.options.label}: retry of batch ${batchId} failed:`, retryError)

                if (this.options.isRetryable && !this.options.isRetryable(retryError)) {
                    this.retries.delete(batchId)
                    this.dropRejected(items, retryError)
                    return
                }
                this.handleFailure(batchId, items, retryError)
            }
        }, delay)
    }

    private scheduleFlush(delay: number = this.maxAge()): void {
        if (this.flushing || (this.timer !== null && delay === this.maxAge())) return

        if (this.timer !== null) {
            clearTimeout(this.timer)
            this.timer = null
        }

        this.timer = setTimeout(() => {
            this.timer = null
            this.flushPromise = this.flushPromise.then(() => this.flush())
        }, delay)
    }
}
