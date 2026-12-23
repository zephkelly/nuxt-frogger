import { defineNuxtPlugin } from '#app'

import { getEventQueue } from '../get-event-queue'

/** Send whatever is queued as the page goes. */
export default defineNuxtPlugin({
    name: 'frogger:channels',
    setup(nuxtApp) {
        if (!import.meta.client || typeof window === 'undefined') return

        const drain = () => {
            try {
                getEventQueue(nuxtApp).exitFlush()
            }
            catch {
                // The page is unloading; there is nothing left to recover to.
            }
        }

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') drain()
        })
        window.addEventListener('pagehide', drain)
    },
})
