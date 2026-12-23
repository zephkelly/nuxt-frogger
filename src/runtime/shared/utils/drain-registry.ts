/**
 * Work to finish before the log queue drains: a pipeline that writes through a
 * log transport has to be empty before that transport is closed. A registry so
 * the logger tree imports nothing of theirs.
 */
type Drain = () => Promise<void>

// On `globalThis`, like the health counters: one set across module graphs.
const drains: Set<Drain> = (
    (globalThis as { __FROGGER_DRAINS__?: Set<Drain> }).__FROGGER_DRAINS__ ??= new Set<Drain>()
)

export function registerBeforeDrain(drain: Drain): () => void {
    drains.add(drain)
    return () => drains.delete(drain)
}

export async function runBeforeDrain(): Promise<void> {
    await Promise.allSettled([...drains].map(drain => drain()))
}
