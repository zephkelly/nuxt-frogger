import type {
    ChannelName,
    EmitOptions,
    EmitReceipt,
    EventData,
    EventName,
    EventObject,
    EventObjectBatch,
    IngestOptions,
    IngestReceipt,
    IngestRow,
} from '../../shared/types/channels'

import { useFroggerConfig } from '../../shared/utils/use-frogger-config'
import { parseAppInfoConfig } from '../../app-info/parse'
import { uuidv7 } from '../../shared/utils/uuid'
import { froggerInternal } from '../../shared/utils/internal-log'
import { recordDropped } from '../../shared/utils/health'
import { normalizeRow } from '../shared/normalize-row'
import { serverEventStamp } from './stamp'
import { ServerChannelService } from './service'

export { addChannelTransport } from './service'

export interface FroggerChannel<C> {
    /**
     * Record one event. On a `sync` channel this resolves once the registered
     * transports have it, and rejects if a `required` one does.
     */
    emit<N extends EventName<C> & string>(name: N, data: EventData<C, N>, options?: EmitOptions): Promise<EmitReceipt>
    /** Hand on rows the app parsed itself, through the same delivery. */
    ingest(batch: IngestRow[] | EventObjectBatch, options?: IngestOptions): Promise<IngestReceipt>
    /** Deliver everything this channel has queued, without waiting for its batch. */
    flush(): Promise<void>
}

function appSource(): EventObject['source'] {
    const { isSet, name, version } = parseAppInfoConfig(useFroggerConfig().app)
    return isSet ? { name: name || 'unknown', version: version || 'unknown' } : undefined
}

export function froggerChannel<C extends ChannelName>(channel: C): FroggerChannel<C> {
    return {
        async emit(name, data, options = {}) {
            const service = ServerChannelService.getInstance()
            const source = appSource()

            const row: EventObject = {
                id: uuidv7(),
                time: options.time ?? Date.now(),
                channel,
                name,
                data,
                ...(source ? { source } : {}),
                ...serverEventStamp(),
                ...(options.user ? { user: options.user } : {}),
            }

            return { id: row.id, delivered: await service.publish(channel, [row]) }
        },

        async ingest(batch, options = {}) {
            const service = ServerChannelService.getInstance()
            service.channel(channel)

            const input: unknown[] = Array.isArray(batch) ? batch : batch.events
            const envelope = Array.isArray(batch) ? undefined : batch
            const origin = envelope?.app?.name
                ? { name: envelope.app.name, version: envelope.app.version ?? '' }
                : appSource()

            const rows: EventObject[] = []
            for (const item of input) {
                const row = normalizeRow(channel, item)
                if (!row) continue

                row.source ??= origin
                row.session ??= envelope?.session
                rows.push({ ...row, ...options.stamp })
            }

            const refused = input.length - rows.length
            if (refused > 0) {
                recordDropped('rejected4xx', refused, `channel "${channel}": ${refused} malformed rows handed to ingest`)
                froggerInternal.warn(`Channel "${channel}": skipped ${refused} malformed rows handed to ingest.`)
            }

            return { accepted: rows.length, delivered: await service.publish(channel, rows) }
        },

        async flush() {
            await ServerChannelService.getInstance().flush(channel)
        },
    }
}
