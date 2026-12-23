import type { EventObject } from '../../shared/types/channels'

/**
 * Captured events by memory-transport name, on `globalThis` so the server queue
 * and `nuxt-frogger/testing` read the same arrays across module graphs.
 */
const STORE: Map<string, EventObject[]> = (
    (globalThis as { __FROGGER_EVENT_STORE__?: Map<string, EventObject[]> })
        .__FROGGER_EVENT_STORE__ ??= new Map<string, EventObject[]>()
)

export function getEventStore(name: string): EventObject[] {
    let events = STORE.get(name)
    if (!events) {
        events = []
        STORE.set(name, events)
    }
    return events
}

/** Empties in place, so a held reference keeps pointing at the capture. */
export function clearEventStore(name?: string): void {
    if (name !== undefined) {
        const events = STORE.get(name)
        if (events) events.length = 0
        return
    }
    for (const events of STORE.values()) events.length = 0
}
