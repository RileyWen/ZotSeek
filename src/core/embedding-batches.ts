/** Bounded request pool. Results preserve input order regardless of completion order. */
export async function embedBatches<T>(items: T[], options: {
    batchSize: number;
    concurrency: number;
    embed: (items: T[], signal: AbortSignal) => Promise<number[][]>;
    checkpoint: () => Promise<void>;
    progress: (completed: number) => Promise<void>;
}): Promise<number[][]> {
    if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || !Number.isInteger(options.concurrency) || options.concurrency < 1)
        throw new Error('Batch size and concurrency must be positive integers');
    const AC = typeof AbortController !== 'undefined' ? AbortController : (globalThis as any).Zotero?.getMainWindow?.()?.AbortController;
    const controller = AC ? new AC() : { signal: undefined, abort() { } };
    const output: number[][] = new Array(items.length);
    let next = 0, completed = 0, failure: unknown;
    let callbacks = Promise.resolve();
    const report = () => { callbacks = callbacks.then(async () => { await options.checkpoint(); await options.progress(completed); }); return callbacks; };
    let stopped = false;
    let watchdog: ReturnType<typeof setTimeout>;
    const poll = async () => {
        if (stopped)
            return;
        try {
            await options.checkpoint();
        }
        catch (e) {
            failure ||= e;
            controller.abort();
        }
        if (!stopped)
            watchdog = setTimeout(poll, 250);
    };
    watchdog = setTimeout(poll, 250);
    const work = async () => {
        while (!failure) {
            try {
                await options.checkpoint();
                if (failure)
                    return;
                const start = next;
                next += options.batchSize;
                if (start >= items.length)
                    return;
                const group = items.slice(start, start + options.batchSize);
                const vectors = await options.embed(group, controller.signal);
                if (vectors.length !== group.length)
                    throw new Error('Incomplete embedding batch');
                vectors.forEach((v, i) => { output[start + i] = v; });
                completed += group.length;
                await report();
            }
            catch (e) {
                failure ||= e;
                controller.abort();
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(options.concurrency, Math.ceil(items.length / options.batchSize)) }, work));
    stopped = true;
    clearTimeout(watchdog);
    if (failure)
        throw failure;
    return output;
}
