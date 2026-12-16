//@ts-ignore
import { defineNitroPlugin } from '#imports'

import { useFroggerServerConfig } from '../../../shared/utils/use-frogger-config'
import { registerRequestMetrics } from '../utils/request-recorder'

/**
 * Per-request instrumentation: route pattern, status and duration, without
 * every handler having to wrap itself in `frogger.span()`.
 */
//@ts-ignore
export default defineNitroPlugin((nitroApp) => {
    const requests = useFroggerServerConfig().metrics?.requests
    if (requests) registerRequestMetrics(nitroApp, requests)
})
