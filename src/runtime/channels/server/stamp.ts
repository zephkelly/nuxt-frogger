import type { H3Event } from 'h3'
import { useEvent } from 'nitropack/runtime/internal/context'

import type { EventObject } from '../../shared/types/channels'
import type { TraceContext } from '../../shared/types/trace-headers'
import { getActiveLogger } from '../../logger/active-context.server'
import { traceFromLogger } from '../../shared/utils/trace-of'
import { routePatternOf } from '../../shared/utils/route-pattern'

export type EventStamp = Pick<EventObject, 'trace' | 'session' | 'route'>

/**
 * What the current request and span say about an event: the open span's trace,
 * else the request's, else none. A task or startup emit gets no invented trace.
 */
export function serverEventStamp(): EventStamp {
    let event: H3Event | undefined
    try {
        event = useEvent()
    }
    catch {
        event = undefined
    }

    const active = getActiveLogger()
    const activeTrace = active ? traceFromLogger(active) : undefined
    const requestTrace = event?.context?.frogger as TraceContext | undefined

    const trace = activeTrace?.spanId
        ? { traceId: activeTrace.traceId, spanId: activeTrace.spanId, flags: activeTrace.flags }
        : requestTrace?.traceId
            ? { traceId: requestTrace.traceId, spanId: requestTrace.spanId, flags: requestTrace.flags }
            : undefined

    const session = event?.context?.froggerSession as EventObject['session'] | undefined
    const route = event ? routePatternOf(event) : undefined

    return {
        ...(trace ? { trace } : {}),
        ...(session ? { session } : {}),
        ...(route ? { route } : {}),
    }
}
