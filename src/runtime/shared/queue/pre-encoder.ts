import { encodeBody } from '../utils/codec'

/**
 * Keeps encoded bytes for the front of a queue as it fills, because a page exit
 * cannot await a compressor.
 */
export class PreEncoder<T> {
    private ready: { items: T[], body: string } | null = null
    private running = false
    private stale = false

    constructor(
        private readonly pending: () => T[],
        private readonly envelope: (items: T[]) => object,
    ) {}

    /** Call after the queue grows. One encode runs at a time. */
    refresh(): void {
        if (this.running) {
            this.stale = true
            return
        }
        void this.run()
    }

    /**
     * The bytes covering the front of `items`, and what they leave over. Matched
     * by reference, so rows since sent or dropped are never sent again.
     */
    take(items: T[]): { body?: string, rest: T[] } {
        const ready = this.ready
        this.ready = null

        if (!ready || ready.items.some((item, i) => item !== items[i])) return { rest: items }

        return { body: ready.body, rest: items.slice(ready.items.length) }
    }

    private async run(): Promise<void> {
        this.running = true

        try {
            do {
                this.stale = false
                const items = [...this.pending()]
                if (items.length === 0) break

                this.ready = { items, body: await encodeBody(this.envelope(items)) }
            } while (this.stale)
        }
        catch {
            // The exit path sends plain JSON instead.
            this.ready = null
        }
        finally {
            this.running = false
        }
    }
}
