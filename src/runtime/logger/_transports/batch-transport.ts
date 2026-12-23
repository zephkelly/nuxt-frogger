import { defu } from 'defu';
import { useFroggerConfig } from '../../shared/utils/use-frogger-config';

import { BaseTransport } from './base-transport';
import type { BatchOptions } from '../../shared/types/batch';
import type { LoggerObject } from '../../shared/types/log';
import type { SpanObject } from '../../shared/types/span';
import type { IFroggerTransport } from './types';

import { uuidv7 } from '../../shared/utils/uuid';
import { froggerInternal } from '../../shared/utils/internal-log';
import { BatchBuffer } from '../../shared/queue/batch-buffer';



export interface BatchTransportOptions extends BatchOptions {
    downstreamTransporters?: IFroggerTransport[];

    levels?: number[];

    onFlush?: (logs: LoggerObject[]) => Promise<void>;

    addTransport?: (reporter: IFroggerTransport) => void;
    removeTransport?: (reporter: IFroggerTransport) => void;
    getTransporters?: () => IFroggerTransport[];
    clearTransporters?: () => void;

    getTransporterIds?: () => string[];

    /**
     * Completed spans to attach to the next flush. A getter rather than a
     * buffer of its own: the queue owns the span buffer, and duplicating it
     * here would mean two places that can disagree about what has been sent.
     */
    getPendingSpans?: () => SpanObject[];
}

/**
 * A flush where some downstreams succeeded and others did not.
 *
 * Carries the failed set so the retry re-delivers to those alone, rather than
 * re-sending to destinations that already stored the batch.
 */
export class PartialFlushError extends Error {
    constructor(public readonly failed: IFroggerTransport[]) {
        super(`${failed.length} downstream transport(s) failed: ${failed.map(t => t.name).join(', ')}`)
        this.name = 'PartialFlushError'
    }
}

/**
 * Transport that batches logs before passing them downstream
 */
export class BatchTransport extends BaseTransport<Required<BatchTransportOptions>> {
    public readonly name = 'FroggerBatchReporter';
    public readonly transportId: string;

    protected options: Required<BatchTransportOptions>;
    private readonly buffer: BatchBuffer<LoggerObject>;

    constructor(options: BatchTransportOptions) {
        super();
        this.transportId = `frogger-batcher-${uuidv7()}`;

        const config = useFroggerConfig()

        const defaultOptions: BatchTransportOptions = {
            downstreamTransporters: [],
            onFlush: async (logs) => {
                if (this.options.downstreamTransporters.length === 0) {
                    return;
                }

                // Spans ride the same flush as the logs they bracket, so a
                // reader sees a span and its rows in one envelope.
                const spans = this.options.getPendingSpans?.() ?? [];

                const promises = this.options.downstreamTransporters.map(async (reporter) => {
                    try {
                        await reporter.logBatch(logs, spans);
                    }
                    catch (err) {
                        froggerInternal.error(`Error in downstream reporter ${reporter.name}:`, err);
                        throw err;
                    }
                });

                await Promise.all(promises);
            }
        };

        this.options = defu(options, defaultOptions, config.batch) as Required<BatchTransportOptions>;

        this.buffer = new BatchBuffer<LoggerObject>({
            ...this.options,
            label: 'BatchTransport',
            timeOf: log => log.time,
            send: logs => this.options.onFlush(logs),
            resend: (logs, error) => this.retryFailedOnly(
                logs,
                error instanceof PartialFlushError ? error.failed : undefined,
            ),
        });
    }

    log(logObj: LoggerObject): void {
        this.buffer.add(this.processLogs([logObj]));
    }

    override logBatch(logs: LoggerObject[]): void {
        if (logs.length === 0) {
            return;
        }

        const processedLogs = this.processLogs(logs);
        if (processedLogs.length === 0) {
            froggerInternal.debug('All logs in batch were filtered out');
            return;
        }

        this.buffer.add(processedLogs);
    }

    private processLogs(logs: LoggerObject[]): LoggerObject[] {
        const levels = this.options.levels;
        if (!levels || levels.length === 0) return logs;

        return logs.filter(log => levels.includes(log.lvl));
    }

    // Downstream transporters ------------------------------------------------
    public addDownstreamTransporter(reporter: IFroggerTransport): void {
        this.options.downstreamTransporters.push(reporter);
    }

    public removeDownstreamTransporter(reporter: IFroggerTransport): void {
        this.options.downstreamTransporters = this.options.downstreamTransporters.filter(r => r !== reporter);
    }

    public getDownstreamTransporters(): IFroggerTransport[] {
        return this.options.downstreamTransporters;
    }

    public clearDownstreamTransporters(): void {
        this.options.downstreamTransporters = [];
    }

    // Flush handling ------------------------------------------------------

    /**
     * Deliver a batch to a specific subset of downstreams, or through the
     * configured `onFlush` when the failure did not name any (a custom
     * `onFlush`, which owns its own fan-out).
     */
    private async retryFailedOnly(logs: LoggerObject[], failed: IFroggerTransport[] | undefined): Promise<void> {
        if (!failed) {
            await this.options.onFlush(logs);
            return;
        }

        const results = await Promise.allSettled(failed.map(t => t.logBatch(logs)));
        const stillFailing = failed.filter((_, i) => results[i]?.status === 'rejected');

        if (stillFailing.length > 0) {
            throw new PartialFlushError(stillFailing);
        }
    }

    override async flush(): Promise<void> {
        await this.buffer.flush();
    }

    override async forceFlush(): Promise<void> {
        await this.buffer.forceFlush();
    }

    /** Flush EVERYTHING buffered, ignoring the sorting window. */
    async drain(): Promise<void> {
        await this.buffer.drain();
    }
}

export function createBatchTransport(
    downstreamTransporters: IFroggerTransport[],
    options: Omit<BatchTransportOptions, 'onFlush' | 'downstreamTransporters' | 'addDownstreamReporter' | 'removeDownstreamReporter' | 'getDownstreamReporters'> = {}
): BatchTransport {
    return new BatchTransport({
        ...options,
        downstreamTransporters
    });
}
