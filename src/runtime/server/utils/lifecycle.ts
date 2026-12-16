/**
 * One `frogger.lifecycle` log when the server comes up and one as it shuts down, so a
 * collector can tell a deploy (stopping, then started) from a crash (started alone).
 */

export const LIFECYCLE_MESSAGE = 'frogger.lifecycle'

const SIGNALS = ['SIGTERM', 'SIGINT'] as const
/** Lets the async reporter hop enqueue the line before the drain. */
const ENQUEUE_MS = 50

export interface LifecycleOptions {
    logger: { info: (message: string, context?: object) => void }
    instanceId?: string
    version?: string
    drain: () => Promise<void>
    proc?: Pick<NodeJS.Process, 'pid' | 'once' | 'listenerCount' | 'kill'>
    /** False where nothing else handles the signals, so listening would get in the way. */
    watchSignals?: boolean
}

interface LifecycleHooks {
    hooks: { hook: (name: 'close', fn: () => Promise<void>) => unknown }
}

export function registerLifecycle(nitroApp: LifecycleHooks, opts: LifecycleOptions): void {
    const proc = opts.proc ?? process
    let signal: string | undefined

    if (opts.watchSignals !== false) {
        for (const name of SIGNALS) {
            proc.once(name, () => {
                signal = name
                // Nobody else listening means ours suppressed the default exit: send it again.
                if (proc.listenerCount(name) === 0) proc.kill(proc.pid, name)
            })
        }
    }

    const fields = (event: 'started' | 'stopping') => ({
        event,
        pid: proc.pid,
        ...(opts.instanceId ? { instanceId: opts.instanceId } : {}),
        ...(opts.version ? { version: opts.version } : {}),
    })

    opts.logger.info(LIFECYCLE_MESSAGE, fields('started'))

    nitroApp.hooks.hook('close', async () => {
        opts.logger.info(LIFECYCLE_MESSAGE, { ...fields('stopping'), ...(signal ? { signal } : {}) })
        await new Promise(resolve => setTimeout(resolve, ENQUEUE_MS))
        await opts.drain()
    })
}
