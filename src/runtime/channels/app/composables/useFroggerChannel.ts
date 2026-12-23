import { useNuxtApp } from '#imports'

import type { ChannelName, EmitOptions, EventData, EventName, EventObject, FroggerEventSender } from '../../../shared/types/channels'
import { useFroggerConfig } from '../../../shared/utils/use-frogger-config'
import { resolveSession } from '../../../shared/session'
import { uuidv7 } from '../../../shared/utils/uuid'
import { froggerInternal } from '../../../shared/utils/internal-log'
import { getEventQueue } from '../get-event-queue'

export interface ClientFroggerChannel<C> {
    /** Queue one event. It passes the server's `frogger:ingest` hook before any transport. */
    emit<N extends EventName<C> & string>(name: N, data: EventData<C, N>, options?: Pick<EmitOptions, 'time'>): void
}

const warned = new Set<string>()

/** Post event batches through the app's own fetch, so they carry its sign-in. Does nothing on the server. */
export function setFroggerEventSender(sender: FroggerEventSender): void {
    if (import.meta.server) return
    getEventQueue(useNuxtApp()).setSender(sender)
}

export function useFroggerChannel<C extends ChannelName>(channel: C): ClientFroggerChannel<C> {
    const nuxtApp = useNuxtApp()

    return {
        emit(name, data, options = {}) {
            // A render is not something a person did, and the server has `froggerChannel`.
            if (import.meta.server) return

            if (!useFroggerConfig().channels?.includes(channel)) {
                if (!warned.has(channel)) {
                    warned.add(channel)
                    froggerInternal.always.warn(
                        `Channel "${channel}" takes no events from a browser. Set \`client: true\` on it in \`frogger.channels\`.`,
                    )
                }
                return
            }

            const route = currentRoute(nuxtApp)
            const queue = getEventQueue(nuxtApp)
            queue.setSession(resolveSession(1))

            const event: EventObject = {
                id: uuidv7(),
                time: options.time ?? Date.now(),
                channel,
                name,
                data,
                ...(route ? { route } : {}),
            }
            queue.add(event)
        },
    }
}

/** The route's pattern, never its filled path, which can carry ids. */
function currentRoute(nuxtApp: object): string | undefined {
    const { $router } = nuxtApp as {
        $router?: { currentRoute?: { value?: { matched?: { path: string }[] } } }
    }
    return $router?.currentRoute?.value?.matched?.at(-1)?.path
}
