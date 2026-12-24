import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import type { Log } from '../log';

/** What is counted: one named limit with one window length. */
export interface CounterInfo {
    name: string;
    windowMs: number;
}

/** What a limit asks of a store. */
export interface CounterStore {
    /** Counts a request and says how many there have been. */
    increment(key: string): Promise<ClientRateLimitInfo> | ClientRateLimitInfo;
    /** Takes one back. Only needed where counting can fail. */
    decrement?(key: string): Promise<void> | void;
}

/** What `memoryStore()` and `redisStore()` return. */
export interface BuiltInStore {
    /** Whether counting can fail, i.e. whether limits have to say what happens then. */
    readonly canFail: boolean;
    open(counter: CounterInfo): CounterStore;
    /** Called once by `rateLimit()`. */
    useLog?(log: Log): void;
    /** Of the client behind the store, when that is known. */
    connection?(): 'idle' | 'connecting' | 'ready' | undefined;
    /** Connects if need be. Returns nothing to wait for when the store can be asked right away. */
    connected?(): Promise<unknown> | undefined;
    /** Resolves once the store has answered. */
    ping?(): Promise<unknown>;
}

/**
 * Makes a store of the kind `express-rate-limit` uses. Called once for every counter. The keys the
 * store receives already contain the counter's name, so counters stay apart whatever it returns.
 */
export type StoreFactory = (counter: CounterInfo) => Store;

export type RateLimitStore = BuiltInStore | StoreFactory;

export function toBuiltInStore(store: RateLimitStore): BuiltInStore {
    if (typeof store !== 'function') {
        if (typeof store?.open === 'function') return store;
        throw new Error(
            '[kusto-rate-limit] "store" must be memoryStore(), redisStore({...}), or a function that returns ' +
                'an express-rate-limit store.',
        );
    }
    const windows = new WeakMap<Store, number>();
    return {
        canFail: true,
        open(counter) {
            const opened = store(counter);
            if (typeof opened?.increment !== 'function') {
                throw new Error('[kusto-rate-limit] the "store" function returned no express-rate-limit store.');
            }
            const known = windows.get(opened);
            if (known !== undefined && known !== counter.windowMs) {
                // A store learns one window length in init(); a second one would overwrite the first.
                throw new Error(
                    `[kusto-rate-limit] the "store" function returned the same store for windows of ${known} ms ` +
                        `and ${counter.windowMs} ms. Return a new store for each call.`,
                );
            }
            if (known === undefined) {
                windows.set(opened, counter.windowMs);
                // A failure here shows up again, and is handled, when the store is asked to count.
                const init = async () => opened.init?.({ windowMs: counter.windowMs } as Options);
                init().catch(() => {});
            }
            return opened;
        },
    };
}
