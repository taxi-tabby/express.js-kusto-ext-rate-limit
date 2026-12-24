import type { ClientRateLimitInfo } from 'express-rate-limit';
import type { Log } from '../log';
import type { BuiltInStore, CounterStore } from './store';

export interface MemoryStoreOptions {
    /** Most clients remembered at once, over all limits together. Default 100,000. */
    maxKeys?: number;
}

/** One client in one window. Entries form a list from the oldest to the newest. */
interface Entry {
    readonly key: string;
    readonly resetAt: number;
    hits: number;
    next?: Entry;
}

/** Most expired entries one request clears away. More than one, so clearing outruns filling. */
const SWEEP = 32;

/**
 * Counts in the memory of this process. Every process (cluster worker, container, server) has its
 * own counts; use a shared store when that is not enough.
 */
export function memoryStore({ maxKeys = 100_000 }: MemoryStoreOptions = {}): MemoryStore {
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
        throw new Error(`[kusto-rate-limit] memoryStore: "maxKeys" must be an integer of at least 1, got ${maxKeys}.`);
    }
    return new MemoryStore(maxKeys);
}

export class MemoryStore implements BuiltInStore {
    readonly canFail = false;
    private readonly counters: MemoryCounter[] = [];
    private log?: Log;

    constructor(private readonly maxKeys: number) {}

    /** Clients remembered right now, over all limits together. */
    get size(): number {
        return this.counters.reduce((total, counter) => total + counter.size, 0);
    }

    useLog(log: Log): void {
        this.log = log;
    }

    open({ windowMs }: { windowMs: number }): CounterStore {
        const counter = new MemoryCounter(windowMs, () => this.makeRoom());
        this.counters.push(counter);
        return counter;
    }

    /** Called before an entry is added. */
    private makeRoom(): void {
        if (this.size < this.maxKeys) return;
        const now = performance.now();
        let most = this.counters[0] as MemoryCounter;
        for (const counter of this.counters) {
            counter.dropExpired(now);
            if (counter.size > most.size) most = counter;
        }
        if (this.size < this.maxKeys) return;

        // Take from the counter that holds the most. A flood of new clients on one route then pushes
        // out its own entries and leaves the limits of all other routes intact.
        most.dropOldest();
        this.log?.sometimes(
            'Warn',
            'memory-full',
            `The memory store is full (${this.maxKeys} clients). The oldest counts are being forgotten, so ` +
                'some clients start over early. Raise "maxKeys" or use a Redis store.',
        );
    }
}

/**
 * The counts of one limit. All its windows are equally long, so the oldest entry is always the next
 * to expire, and looking at the head of the list is enough: no timers and no scans.
 */
class MemoryCounter implements CounterStore {
    /** Entries in the list. Bounds the memory in use, so it also counts entries already replaced. */
    size = 0;
    private readonly byKey = new Map<string, Entry>();
    private oldest?: Entry;
    private newest?: Entry;

    constructor(
        private readonly windowMs: number,
        private readonly makeRoom: () => void,
    ) {}

    async increment(key: string): Promise<ClientRateLimitInfo> {
        // A clock that never jumps: setting the system time must not lengthen anybody's window.
        const now = performance.now();
        let entry = this.byKey.get(key);
        if (entry === undefined || entry.resetAt <= now) {
            this.dropExpired(now);
            this.makeRoom();
            entry = this.add(key, now + this.windowMs);
        }
        entry.hits += 1;
        return { totalHits: entry.hits, resetTime: new Date(Date.now() + entry.resetAt - now) };
    }

    dropExpired(now: number): void {
        for (let i = 0; i < SWEEP && this.oldest !== undefined && this.oldest.resetAt <= now; i++) {
            this.dropOldest();
        }
    }

    dropOldest(): void {
        const entry = this.oldest;
        if (entry === undefined) return;
        this.oldest = entry.next;
        if (this.oldest === undefined) this.newest = undefined;
        // The client may already have a newer entry further down the list.
        if (this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key);
        this.size -= 1;
    }

    private add(text: string, resetAt: number): Entry {
        // An exact copy. JavaScript keeps a text that was cut out of a longer one, e.g. of a header, as
        // a reference to it, so the whole header would stay in memory for as long as the entry.
        const key = Buffer.from(text, 'utf16le').toString('utf16le');
        const entry: Entry = { key, resetAt, hits: 0 };
        if (this.newest === undefined) this.oldest = entry;
        else this.newest.next = entry;
        this.newest = entry;
        this.byKey.set(key, entry);
        this.size += 1;
        return entry;
    }
}
