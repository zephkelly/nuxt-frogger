/**
 * OTel's standard HTTP server duration buckets, in seconds. Adopted verbatim so
 * nothing downstream needs a translation table.
 */
export const HTTP_DURATION_BUCKETS = [
    0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
] as const

/** Frogger's own routes. Instrumenting them is a feedback loop. */
const SELF_ROUTE_PREFIX = '/api/_frogger/'

export function isSelfRequest(path: string | undefined, ingestPath?: string): boolean {
    if (!path) return false
    return path.startsWith(SELF_ROUTE_PREFIX) || path.split('?')[0] === ingestPath
}

export { routePatternOf } from '../../../shared/utils/route-pattern'
