import { RedisStore, type SendCommandFn } from 'rate-limit-redis';
import type { Options } from 'express-rate-limit';
import type { Log } from '../log';
import type { BuiltInStore, CounterStore } from './store';

/** The parts of an `ioredis` client that are used. */
export interface IoRedisClient {
    readonly status: string;
    connect(): Promise<unknown>;
    call(command: string, ...args: string[]): Promise<unknown>;
    on(event: 'error', listener: (error: Error) => void): unknown;
    once(event: 'ready', listener: () => void): unknown;
}

/** The parts of a `redis` (node-redis) client that are used. */
export interface NodeRedisClient {
    readonly isOpen: boolean;
    readonly isReady: boolean;
    connect(): Promise<unknown>;
    sendCommand(args: string[]): Promise<unknown>;
    on(event: 'error', listener: (error: Error) => void): unknown;
    once(event: 'ready' | 'end', listener: () => void): unknown;
}

export interface RedisStoreOptions {
    /**
     * A client made with `ioredis` or `redis`. It is connected when it is first needed, so create it
     * without connecting: `new Redis(url, { lazyConnect: true })` or `createClient({ url })`.
     */
    client?: IoRedisClient | NodeRedisClient;
    /**
     * Instead of `client`, for any other library: sends one command and resolves to the reply. It
     * should fail while there is no connection; a queued command counts its request late.
     */
    sendCommand?: (...args: string[]) => Promise<unknown>;
    /**
     * Starts every key in Redis, e.g. `'my-api:'`. Applications that share a Redis need different
     * prefixes: their routes often have the same names, and they would count each other's requests.
     */
    prefix: string;
}

/** Unlike the library's `decrement()`, this creates no key when the window has ended: it would never expire. */
const TAKE_BACK = 'if redis.call("PTTL", KEYS[1]) > 0 then redis.call("DECR", KEYS[1]) end';

/** Counts in Redis, for all processes that use the same Redis and `prefix`. */
export function redisStore(options: RedisStoreOptions): BuiltInStore {
    const { client, sendCommand, prefix } = options ?? {};
    if (typeof prefix !== 'string' || prefix === '') {
        refuse('"prefix" is required, e.g. \'my-api:\'. Applications with the same prefix share their counts.');
    }
    if ((client === undefined) === (sendCommand === undefined)) {
        refuse('pass either "client" (an ioredis or redis client) or "sendCommand".');
    }
    const redis = sendCommand === undefined ? connectionOf(client) : { send: sendCommand };
    // A RedisStore knows one window length, and the counter's name is part of the key.
    const stores = new Map<number, RedisStore>();

    return {
        canFail: true,
        useLog: (log) => redis.useLog?.(log),
        connection: () => redis.connection?.(),
        connected: () => redis.connected?.(),
        ping: async () => {
            await redis.connected?.();
            return redis.send('PING');
        },
        open({ windowMs }): CounterStore {
            const store = stores.get(windowMs) ?? new RedisStore({ prefix, sendCommand: redis.send as SendCommandFn });
            if (!stores.has(windowMs)) {
                // Loads the scripts. If that fails, they are loaded again when they are needed.
                store.init({ windowMs } as Options).catch(() => {});
                stores.set(windowMs, store);
            }
            return {
                increment: (key) => store.increment(key),
                async decrement(key) {
                    await redis.send('EVAL', TAKE_BACK, '1', prefix + key);
                },
            };
        },
    };
}

interface Connection extends Pick<BuiltInStore, 'connection' | 'connected' | 'useLog'> {
    send(...args: string[]): Promise<unknown>;
}

function connectionOf(client: unknown): Connection {
    if (isCluster(client)) {
        refuse(
            'cluster clients are not supported directly, because scripts and keys must reach the right node. Pass ' +
                'rateLimit({ store: () => new RedisStore({ sendCommandCluster, prefix }) }) with the RedisStore of ' +
                'the "rate-limit-redis" package.',
        );
    }
    if (isIoRedis(client)) {
        // 'wait': created with lazyConnect. 'end': closed for good, so there is nothing to wait for.
        const connection = () =>
            client.status === 'ready'
                ? 'ready'
                : client.status === 'wait' || client.status === 'end'
                  ? 'idle'
                  : 'connecting';
        const connected = whenReady(client, () => client.status === 'wait');
        return {
            send: (command, ...args) => client.call(command as string, ...args),
            connection,
            connected: () => (client.status === 'ready' || client.status === 'end' ? undefined : connected()),
            useLog: (log) => reportErrors(client, log),
        };
    }
    if (isNodeRedis(client)) {
        // The application has closed it, e.g. to shut down. Opening it again would keep the process from
        // ending. A client that has only given up is opened again when it is needed.
        let closed = false;
        client.once('end', () => {
            closed = true;
        });
        const connected = whenReady(client, () => !client.isOpen);
        return {
            send: (...args) => client.sendCommand(args),
            connection: () => (client.isReady ? 'ready' : client.isOpen ? 'connecting' : 'idle'),
            connected: () => (client.isReady || (closed && !client.isOpen) ? undefined : connected()),
            useLog: (log) => reportErrors(client, log),
        };
    }
    return refuse(
        '"client" is neither an ioredis nor a redis client, as made by new Redis() and createClient(). For a pool, ' +
            'a sentinel or another library pass "sendCommand".',
    );
}

/**
 * Waits for the connection here rather than in the client's own queue. The client would keep the
 * commands of requests that have long been answered, and count them all once Redis is back.
 */
function whenReady(client: IoRedisClient | NodeRedisClient, mustConnect: () => boolean): () => Promise<unknown> {
    let connecting: Promise<unknown> | undefined;
    let ready: Promise<unknown> | undefined;
    return () => {
        if (mustConnect()) {
            connecting ??= client.connect().finally(() => {
                connecting = undefined;
            });
        }
        if (connecting !== undefined) return connecting;
        // The client is connecting by itself, or the application has told it to.
        ready ??= new Promise<void>((resolve) => client.once('ready', resolve)).finally(() => {
            ready = undefined;
        });
        return ready;
    };
}

/** Without a listener, an `error` ends the process with `redis` and fills the console with `ioredis`. */
function reportErrors(client: IoRedisClient | NodeRedisClient, log: Log): void {
    client.on('error', (error) => {
        log.sometimes('Error', 'redis-client', `Redis client: ${error?.message || String(error)}`);
    });
}

const has = (value: unknown, name: string, type: string): boolean =>
    typeof (value as Record<string, unknown> | null | undefined)?.[name] === type;

/** `ioredis` clusters say so; `redis` clusters have `getSlotMaster`/`nodeClient`. */
const isCluster = (client: unknown): boolean =>
    (client as { isCluster?: unknown } | undefined)?.isCluster === true ||
    has(client, 'nodeClient', 'function') ||
    has(client, 'getSlotRandomNode', 'function');

const isIoRedis = (client: unknown): client is IoRedisClient =>
    has(client, 'call', 'function') && has(client, 'status', 'string') && has(client, 'on', 'function');

/** A pool has no `isReady`, and the `sendCommand` of a sentinel takes another argument first. */
const isNodeRedis = (client: unknown): client is NodeRedisClient =>
    has(client, 'sendCommand', 'function') &&
    has(client, 'isOpen', 'boolean') &&
    has(client, 'isReady', 'boolean') &&
    has(client, 'connect', 'function') &&
    has(client, 'on', 'function') &&
    !has(client, 'getSentinelNode', 'function');

function refuse(problem: string): never {
    throw new Error(`[kusto-rate-limit] redisStore: ${problem}`);
}
