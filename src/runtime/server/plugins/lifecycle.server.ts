import { defineNitroPlugin } from 'nitropack/runtime'
import { useFroggerServerConfig } from '../../shared/utils/use-frogger-config'
import { getServerResource } from '../../shared/utils/resolve-resource'
import { ServerLogQueueService } from '../services/server-log-queue'
import { getFrogger } from '../utils/get-frogger'
import { registerLifecycle } from '../utils/lifecycle'

export default defineNitroPlugin((nitroApp) => {
    // Dev reloads and prerender passes are not the server starting.
    if (import.meta.dev || import.meta.prerender) return

    const resource = getServerResource(useFroggerServerConfig()?.resource)
    registerLifecycle(nitroApp, {
        logger: getFrogger(),
        instanceId: resource['service.instance.id'],
        version: resource['service.version'],
        drain: () => ServerLogQueueService.getInstance().drain(),
        watchSignals: !process.env.NITRO_SHUTDOWN_DISABLED,
    })
})
