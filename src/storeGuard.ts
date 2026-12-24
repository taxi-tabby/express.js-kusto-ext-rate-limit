import type { Log } from './log';
import type { BuiltInStore } from './stores/store';

/** The store did not count a request. What happens to the request is the limit's `onStoreError`. */
export class StoreUnavailable extends Error {
    /** @param waited Whether the request has waited in vain. Otherwise it was told at once. */
    constructor(readonly waited = false) {
        super();
    }
}

/** Requests that may wait at the same time for a store that is down, in each of the two lines. */
const MAX_WAITING = 5;

/** Failed keys to remember. When more fail, so many clients are asking that others are among them. */
const MAX_FAILED_KEYS = 100;

/** How long the event loop has to be running before a missing answer is the store's fault. */
const GRACE_MS = 50;

/**
 * Keeps a store that is slow or down from holding up requests.
 *
 * A store that fails counts as down when it has not answered anything for `timeoutMs`. From then on
 * only a few requests at a time ask it, and the others are told right away that it is unavailable.
 * The first answer ends that. So an outage does not slow down every request, and the limits are back
 * as soon as the store is.
 *
 * A store can also fail for some keys only, like a cluster that has lost a node. As long as it
 * answers others, all requests go on asking it, and only those that belong to that node suffer. When
 * none of the others has asked for a while, it counts as down all the same. The clients of the lost
 * node must not take every place then, so keys that have failed wait in a line of their own, each
 * with one request at a time.
 */
export class StoreGuard {
    private down = false;
    private readonly line = new Set<unknown>();
    private readonly lineOfFailed = new Set<unknown>();
    private readonly failedKeys = new Set<string>();
    private answeredAt = -Infinity;
    private problem = '';
    private reported = false;

    constructor(
        private readonly timeoutMs: number,
        private readonly log: Log,
        private readonly store: Pick<BuiltInStore, 'connection' | 'connected'>,
    ) {}

    /**
     * Runs the command that counts a request under `key`, and `undo` in case it succeeds only after
     * the request has been told that it failed.
     */
    async run<T>(key: string, command: () => Promise<T> | T, undo?: (result: T) => unknown): Promise<T> {
        const hasFailed = this.failedKeys.has(key);
        const line = hasFailed ? this.lineOfFailed : this.line;
        const place = hasFailed ? key : {};
        const isFull = line.has(place) || line.size >= MAX_WAITING;
        if (this.down && (isFull || this.store.connection?.() === 'connecting')) {
            this.report();
            throw new StoreUnavailable();
        }
        let timer: NodeJS.Timeout | undefined;
        let tooLate = false;
        const answer = async (): Promise<T> => {
            await this.store.connected?.();
            if (tooLate) throw new StoreUnavailable();
            const result = await command();
            if (tooLate) await undo?.(result);
            return result;
        };
        const timeout = new Promise<never>((_resolve, reject) => {
            // While something else blocks the process, no command leaves and no answer is read, but
            // the time goes on. So its last part begins only when the event loop is running again,
            // and what has arrived by its end is read first.
            const grace = Math.min(GRACE_MS, this.timeoutMs / 2);
            const giveUp = (): void => {
                tooLate = true;
                reject(new Error(`no answer within ${this.timeoutMs} ms`));
            };
            timer = setTimeout(() => {
                timer = setTimeout(() => setImmediate(giveUp), grace);
            }, this.timeoutMs - grace);
        });

        line.add(place);
        try {
            const result = await Promise.race([answer(), timeout]);
            this.succeeded(key);
            return result;
        } catch (error) {
            this.failed(key, error);
            throw new StoreUnavailable(tooLate);
        } finally {
            line.delete(place);
            clearTimeout(timer);
        }
    }

    private failed(key: string, error: unknown): void {
        if (this.failedKeys.size >= MAX_FAILED_KEYS) this.failedKeys.clear();
        this.failedKeys.add(key);
        if (performance.now() - this.answeredAt >= this.timeoutMs) this.down = true;
        this.problem = error instanceof Error ? error.message : String(error);
        this.report();
    }

    /** Called for every request that is not counted, so a long outage is logged however it began. */
    private report(): void {
        const written = this.log.sometimes(
            'Error',
            'store-failed',
            `The store failed: ${this.problem}. Requests it does not count follow the "onStoreError" of their limits.`,
        );
        this.reported ||= written;
    }

    private succeeded(key: string): void {
        this.failedKeys.delete(key);
        this.answeredAt = performance.now();
        if (!this.down) return;
        this.down = false;
        if (this.reported) this.log.write('Info', 'The store answers again.');
        this.reported = false;
    }
}
