import type { EventObject } from '../../shared/types/channels'
import type { LoggerObject } from '../../shared/types/log'
import { levelOf, severityOf } from '../../shared/types/log'

/**
 * An event as a log row, for a receiver that takes log batches only. The data is
 * nested under `ctx.data` so its keys are never mistaken for the reserved ones a
 * receiver lifts out of `ctx` (`user`, `route`, `error`, `message`).
 */
export function toLogRow(event: EventObject): LoggerObject {
    return {
        id: event.id,
        time: event.time,
        lvl: levelOf('info'),
        sev: severityOf('info'),
        type: 'info',
        kind: 'event',
        msg: event.name,
        ctx: { channel: event.channel, data: event.data },
        env: 'server',
        ...(event.source ? { source: event.source } : {}),
        ...(event.trace ? { trace: event.trace } : {}),
        ...(event.session ? { session: event.session } : {}),
        ...(event.user ? { user: event.user } : {}),
        ...(event.route ? { route: event.route } : {}),
    } as LoggerObject
}
