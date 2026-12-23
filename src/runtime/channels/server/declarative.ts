import type { EventObject, IFroggerChannelTransport } from '../../shared/types/channels'
import type { ResolvedServerTransport } from '../../shared/types/transports'
import type { IFroggerTransport } from '../../logger/_transports/types'

import { FileTransport } from '../../logger/_transports/file-transport'
import { HttpTransport } from '../../logger/_transports/http-transport'
import { StdoutTransport } from '../../logger/_transports/stdout-transport'
import { toLogRow } from '../shared/to-log-row'
import { getEventStore } from './event-store'

export interface DeclarativeSink {
    transport: IFroggerChannelTransport
    /** Network and disk: fed from a buffer, so `emit` never waits on them. */
    background: boolean
}

/**
 * A declarative `transports` entry as a channel destination. It shares the
 * instance the log queue built, so one file has one writer.
 */
export function declarativeSink(
    entry: ResolvedServerTransport,
    instance: IFroggerTransport | undefined,
): DeclarativeSink | null {
    if (entry.type === 'memory') {
        return {
            background: false,
            transport: {
                name: entry.name,
                deliver: (events: EventObject[]) => {
                    getEventStore(entry.name).push(...events)
                },
            },
        }
    }

    if (instance instanceof StdoutTransport) {
        return {
            background: false,
            transport: { name: entry.name, deliver: events => instance.writeRows(events) },
        }
    }

    if (instance instanceof FileTransport) {
        return {
            background: true,
            transport: {
                name: entry.name,
                deliver: events => instance.writeRows(events),
                flush: () => instance.flush(),
            },
        }
    }

    if (instance instanceof HttpTransport && entry.type === 'http') {
        const asLogs = entry.eventsAs === 'logs' || entry.shape === 'otlp-logs'
        return {
            background: true,
            transport: {
                name: entry.name,
                deliver: events => asLogs
                    ? instance.logBatch(events.map(toLogRow))
                    : instance.eventBatch(events),
            },
        }
    }

    return null
}
