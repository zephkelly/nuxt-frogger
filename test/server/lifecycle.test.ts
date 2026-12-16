import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { registerLifecycle, LIFECYCLE_MESSAGE } from '../../src/runtime/server/utils/lifecycle'

function setup(over: { watchSignals?: boolean } = {}) {
    const calls: string[] = []
    const logger = { info: vi.fn((_message: string, context?: object) => calls.push(`log:${(context as { event: string }).event}`)) }
    const emitter = new EventEmitter()
    const proc = Object.assign(emitter, { pid: 42, kill: vi.fn() }) as unknown as NodeJS.Process
    let close: (() => Promise<void>) | undefined
    const drain = vi.fn(async () => { calls.push('drain') })
    registerLifecycle(
        { hooks: { hook: (_name, fn) => { close = fn } } },
        { logger, drain, proc, instanceId: 'i-1', version: '2.0.0', ...over },
    )
    return { logger, proc, emitter, drain, calls, close: () => close!() }
}

describe('lifecycle logs', () => {
    it('says it started, with the process and build identity', () => {
        const { logger } = setup()
        expect(logger.info).toHaveBeenCalledWith(LIFECYCLE_MESSAGE, { event: 'started', pid: 42, instanceId: 'i-1', version: '2.0.0' })
    })

    it('says it is stopping, names the signal and drains after the line', async () => {
        const { logger, emitter, calls, close, proc } = setup()
        emitter.on('SIGINT', () => {})
        emitter.emit('SIGINT')
        await close()
        expect(logger.info).toHaveBeenLastCalledWith(LIFECYCLE_MESSAGE, { event: 'stopping', pid: 42, instanceId: 'i-1', version: '2.0.0', signal: 'SIGINT' })
        expect(calls).toEqual(['log:started', 'log:stopping', 'drain'])
        expect(proc.kill).not.toHaveBeenCalled()
    })

    it('re-sends a signal nothing else was listening for, so the process still exits', () => {
        const { emitter, proc } = setup()
        emitter.emit('SIGTERM')
        expect(proc.kill).toHaveBeenCalledWith(42, 'SIGTERM')
    })

    it('leaves signals alone when asked to', () => {
        const { emitter } = setup({ watchSignals: false })
        expect(emitter.listenerCount('SIGTERM')).toBe(0)
    })
})
