import { AsyncLocalStorage } from 'node:async_hooks'

import type {
    ChannelName,
    ChannelTransportOptions,
    EventObject,
    IFroggerChannelTransport,
    ResolvedChannel,
} from '../../shared/types/channels'
import type { BatchOptions } from '../../shared/types/batch'
import { takesChannel } from '../../shared/types/transports'

import { useFroggerServerConfig } from '../../shared/utils/use-frogger-config'
import { BatchBuffer } from '../../shared/queue/batch-buffer'
import { LogScrubber } from '../../scrubber'
import { froggerInternal } from '../../shared/utils/internal-log'
import { recordDropped } from '../../shared/utils/health'
import { normalizeContextErrors } from '../../shared/utils/normalize-errors'
import { registerBeforeDrain } from '../../shared/utils/drain-registry'
import { ServerLogQueueService } from '../../server/services/server-log-queue'
import { declarativeSink } from './declarative'

interface Registered {
    transport: IFroggerChannelTransport
    required: boolean
}

/** Some transports of a batch failed; the retry goes to those alone. */
class FanOutError extends Error {
    constructor(readonly failed: IFroggerChannelTransport[], reason: unknown) {
        super(`${failed.map(t => t.name).join(', ')} failed: ${messageOf(reason)}`)
        this.name = 'FanOutError'
    }
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

async function fanOut(transports: IFroggerChannelTransport[], rows: EventObject[]): Promise<void> {
    const results = await Promise.allSettled(transports.map(async t => t.deliver(rows)))
    const failed = transports.filter((_, i) => results[i]?.status === 'rejected')
    if (failed.length === 0) return

    const first = results.find(r => r.status === 'rejected') as PromiseRejectedResult
    throw new FanOutError(failed, first.reason)
}

/**
 * Delivery for every event channel. A `sync` channel awaits its registered
 * transports in the emitter's own async context; a `batch` channel queues.
 */
export class ServerChannelService {
    private static instance: ServerChannelService | null = null

    private readonly channels: Record<string, ResolvedChannel>
    private readonly batch: BatchOptions | false
    private readonly scrubber: LogScrubber | null
    private readonly registered = new Map<string, Registered[]>()
    private readonly direct = new Map<string, IFroggerChannelTransport[]>()
    private readonly background = new Map<string, IFroggerChannelTransport[]>()
    private readonly buffers = new Map<string, BatchBuffer<EventObject>>()
    private readonly unrouted = new Set<string>()

    // A batch holds many requests' rows, so it is never delivered in the context
    // of the one whose emit armed the timer: a write would join its transaction.
    private readonly outsideRequest = AsyncLocalStorage.snapshot()

    private constructor() {
        const config = useFroggerServerConfig()
        this.channels = config.channels ?? {}
        this.batch = config.batch ?? false
        this.scrubber = config.scrub ? new LogScrubber(config.scrub) : null

        this.buildDeclarativeSinks()
        registerBeforeDrain(() => this.drain())
    }

    static getInstance(): ServerChannelService {
        ServerChannelService.instance ??= new ServerChannelService()
        return ServerChannelService.instance
    }

    /** The channel's options; throws for one that is not configured. */
    channel(name: string): ResolvedChannel {
        const channel = this.channels[name]
        if (!channel) {
            throw new Error(`Frogger channel "${name}" is not configured. Add it to \`frogger.channels\`.`)
        }
        return channel
    }

    addTransport(
        name: string,
        transport: IFroggerChannelTransport,
        options: ChannelTransportOptions = {},
    ): () => void {
        const channel = this.channel(name)
        const required = options.required ?? false

        if (required && channel.delivery !== 'sync') {
            throw new Error(`Frogger channel "${name}" is batched, so "${transport.name}" cannot be required: emit does not wait for it.`)
        }

        const list = this.registered.get(name) ?? []
        const entry = { transport, required }
        list.push(entry)
        this.registered.set(name, list)

        return () => {
            const index = list.indexOf(entry)
            if (index > -1) list.splice(index, 1)
        }
    }

    /** Deliver rows on one channel, answering who had accepted them. */
    async publish(name: string, rows: EventObject[]): Promise<string[]> {
        const channel = this.channel(name)
        if (rows.length === 0) return []

        const prepared = rows.map(row => this.prepare(channel, row))

        if (channel.delivery === 'sync') return this.deliverNow(name, prepared)

        if (this.sinks(name).length === 0) {
            this.warnUnrouted(name)
            return []
        }
        this.queue(name, prepared, () => this.sinks(name))
        return []
    }

    /** Send what one channel has queued now, the sorting window included. */
    async flush(name: string): Promise<void> {
        this.channel(name)
        await this.buffers.get(name)?.drain()
    }

    /** Send everything queued, the sorting window included. */
    async drain(): Promise<void> {
        await Promise.allSettled([...this.buffers.values()].map(buffer => buffer.drain()))

        const flushable = [...this.background.values()].flat()
            .concat([...this.registered.values()].flat().map(r => r.transport))
        await Promise.allSettled([...new Set(flushable)].map(async t => t.flush?.()))
    }

    private buildDeclarativeSinks(): void {
        const transports = useFroggerServerConfig().transports ?? []
        const logQueue = ServerLogQueueService.getInstance()

        transports.forEach((entry, index) => {
            for (const name of Object.keys(this.channels)) {
                if (!takesChannel(entry, name)) continue

                const sink = declarativeSink(entry, logQueue.getConfiguredTransport(index))
                if (!sink) continue

                const target = sink.background ? this.background : this.direct
                target.set(name, [...(target.get(name) ?? []), sink.transport])
            }
        })
    }

    private sinks(name: string): IFroggerChannelTransport[] {
        return [
            ...(this.registered.get(name) ?? []).map(r => r.transport),
            ...(this.direct.get(name) ?? []),
            ...(this.background.get(name) ?? []),
        ]
    }

    private prepare(channel: ResolvedChannel, row: EventObject): EventObject {
        let { data } = normalizeContextErrors({ data: row.data })
        if (channel.scrub && this.scrubber) {
            data = this.scrubber.scrubRecord({ data }).value.data
        }
        return { ...row, data }
    }

    private async deliverNow(name: string, rows: EventObject[]): Promise<string[]> {
        const registered = this.registered.get(name) ?? []
        const direct = this.direct.get(name) ?? []
        const background = this.background.get(name) ?? []
        const delivered: string[] = []

        // Required first and one at a time: a rejection leaves every other
        // destination without the row, as the action it records will not happen.
        for (const { transport, required } of registered) {
            if (!required) continue
            await transport.deliver(rows)
            delivered.push(transport.name)
        }

        const optional = registered.filter(r => !r.required).map(r => r.transport).concat(direct)
        await Promise.all(optional.map(async (transport) => {
            try {
                await transport.deliver(rows)
                delivered.push(transport.name)
            }
            catch (error) {
                this.reportLoss(name, transport.name, rows, error)
            }
        }))

        if (background.length > 0) {
            this.queue(name, rows, () => this.background.get(name) ?? [])
        }
        else if (registered.length === 0 && direct.length === 0) {
            this.warnUnrouted(name)
        }

        return delivered
    }

    private queue(name: string, rows: EventObject[], targets: () => IFroggerChannelTransport[]): void {
        const batch = this.channel(name).batch ?? this.batch
        const send = (to: IFroggerChannelTransport[], due: EventObject[]) =>
            this.outsideRequest(() => fanOut(to, due))

        if (batch === false) {
            void send(targets(), rows).catch(error => this.reportLoss(name, 'fan-out', rows, error))
            return
        }

        let buffer = this.buffers.get(name)
        if (!buffer) {
            buffer = new BatchBuffer<EventObject>({
                ...batch,
                label: `channel "${name}"`,
                timeOf: row => row.time,
                send: due => send(targets(), due),
                resend: (due, error) => send(error instanceof FanOutError ? error.failed : targets(), due),
            })
            this.buffers.set(name, buffer)
        }
        buffer.add(rows)
    }

    /** Names and the message only: a row, or an error object, may carry personal data. */
    private reportLoss(channel: string, transport: string, rows: EventObject[], error: unknown): void {
        const names = [...new Set(rows.map(row => row.name))].join(', ')
        const reason = messageOf(error)

        recordDropped('transportError', rows.length, `channel "${channel}": ${transport} failed`)
        froggerInternal.always.warn(`Channel "${channel}": transport "${transport}" lost ${rows.length} row(s) of ${names}: ${reason}`)
    }

    private warnUnrouted(name: string): void {
        if (this.unrouted.has(name)) return
        this.unrouted.add(name)
        froggerInternal.always.warn(
            `Channel "${name}" has no transport, so its events go nowhere. `
            + `List it in a transport's \`channels\`, or register one with addChannelTransport('${name}', ...).`,
        )
    }
}

/** Register a destination for one channel. Returns a function that removes it. */
export function addChannelTransport<TData = unknown>(
    channel: ChannelName,
    transport: IFroggerChannelTransport<TData>,
    options?: ChannelTransportOptions,
): () => void {
    return ServerChannelService.getInstance().addTransport(channel, transport, options)
}
