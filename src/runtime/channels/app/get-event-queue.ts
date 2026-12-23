import { EventQueue } from './queue'

const EVENT_QUEUE_KEY = '$froggerEventQueue'

/** One queue per Nuxt app, built on first use so no emit can precede it. */
export function getEventQueue(nuxtApp: object): EventQueue {
    const app = nuxtApp as { [EVENT_QUEUE_KEY]?: EventQueue }
    return app[EVENT_QUEUE_KEY] ??= new EventQueue()
}
