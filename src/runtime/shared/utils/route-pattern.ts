import type { H3Event } from 'h3'

/**
 * The MATCHED ROUTE PATTERN for a request (`/orders/[id]`), or `undefined`.
 *
 * Never the raw path. `/orders/1`, `/orders/2`, ... are one series with a
 * pattern and one series EACH without it, and a metrics backend does not
 * recover from that. When no pattern is available the caller drops the
 * measurement; a partial signal beats an unbounded one.
 */
export function routePatternOf(event: H3Event): string | undefined {
    const matched = (event.context as { matchedRoute?: { path?: string } } | undefined)?.matchedRoute?.path
    if (typeof matched === 'string' && matched.length > 0) return matched

    return undefined
}
