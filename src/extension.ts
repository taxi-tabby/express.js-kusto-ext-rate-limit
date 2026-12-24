import type { Request, RequestHandler } from 'express';
import { Counters, RouteNames, type Counter } from './counters';
import { createLimiter } from './limiter';
import { Log } from './log';
import {
    checkDefaults,
    fail,
    resolveOptions,
    type RateLimitDefaults,
    type RateLimitMiddlewareOptions,
    type ResolvedOptions,
} from './options';
import { limitRoutes } from './routeScope';
import { StoreGuard } from './storeGuard';
import { memoryStore } from './stores/memory';
import { toBuiltInStore, type BuiltInStore, type RateLimitStore } from './stores/store';
import type { KustoExtension } from './types';

export interface RateLimitExtensionOptions {
    /**
     * Where requests are counted. Default: `memoryStore()`, which counts per process. Pass
     * `redisStore({...})` to share the counts between processes, or a function that returns any
     * store made for `express-rate-limit` 6 or later.
     */
    store?: RateLimitStore;
    /** Values for limits that do not set their own. */
    defaults?: RateLimitDefaults;
    /**
     * How long a request waits for the store, in milliseconds, before `onStoreError` applies.
     * Default 1000, at most 60,000. The memory store answers at once.
     */
    storeTimeoutMs?: number;
}

export interface RateLimitExtension extends KustoExtension {
    /**
     * An Express middleware for `middleware.ts`, an injectable used with `WITH()`, or `app.use()`.
     * It is one counter wherever it is mounted: all routes behind it share the limit.
     */
    middleware(options: RateLimitMiddlewareOptions): RequestHandler;
}

/** How long the check at startup waits before it warns. Connecting may take a few round trips. */
const STARTUP_CHECK_MS = 10_000;

/**
 * Creates the extension. Export it as the default of `src/app/extensions/rateLimit.ts`; the
 * framework then adds `router.RATE_LIMIT(options, routes)`.
 */
export function rateLimit(options: RateLimitExtensionOptions = {}): RateLimitExtension {
    for (const name of Object.keys(options)) {
        if (!['store', 'defaults', 'storeTimeoutMs'].includes(name)) {
            fail('rateLimit()', `unknown option "${name}". Limits such as "max" and "windowMs" go in "defaults".`);
        }
    }
    const { storeTimeoutMs = 1000 } = options;
    if (!Number.isSafeInteger(storeTimeoutMs) || storeTimeoutMs < 1 || storeTimeoutMs > 60_000) {
        fail('rateLimit()', `"storeTimeoutMs" must be an integer from 1 to 60000, got ${String(storeTimeoutMs)}.`);
    }

    const defaults = checkDefaults(options.defaults ?? {});
    // Only when it was left out: a store that turned out null must not become per-process counting.
    const store = toBuiltInStore(options.store === undefined ? memoryStore() : options.store);
    const log = new Log();
    store.useLog?.(log);

    const guard = store.canFail ? new StoreGuard(storeTimeoutMs, log, store) : undefined;
    const counters = new Counters(store);
    const routeNames = new RouteNames();
    const counted = new WeakMap<Request, Set<string>>();
    const waited = new WeakSet<Request>();

    const create = (resolved: ResolvedOptions, openCounter: () => Counter): RequestHandler =>
        createLimiter({ options: resolved, openCounter, guard, counted, waited, log });

    return {
        name: '@expressjs-kusto/rate-limit',

        routerMethods: {
            RATE_LIMIT(ctx, limitOptions: unknown, routes: unknown) {
                const resolved = resolveOptions('RATE_LIMIT', limitOptions, defaults, store.canFail);
                const { name, windowMs } = resolved;
                if (name !== undefined) counters.checkName('RATE_LIMIT', name, resolved);

                limitRoutes(ctx, routes, (method, path) => {
                    if (name !== undefined) return create(resolved, () => counters.open('name', name, windowMs));
                    const nameOf = routeNames.claim(ctx, method, path);
                    return create(resolved, () => counters.open('route', nameOf(), windowMs));
                });
            },
        },

        middleware(limitOptions) {
            const resolved = resolveOptions('middleware()', limitOptions, defaults, store.canFail);
            const { name, windowMs } = resolved;
            if (name === undefined) {
                fail(
                    'middleware()',
                    '"name" is required. A middleware is one counter for everything it is mounted on; ' +
                        'use router.RATE_LIMIT() for a counter per route.',
                );
            }
            counters.checkName('middleware()', name, resolved);
            return create(resolved, () => counters.open('name', name, windowMs));
        },

        onInit(ctx) {
            log.use(ctx.log);
            checkAtStartup(store, log);
        },

        onBuild(ctx) {
            const connection = store.connection?.();
            if (connection === undefined || connection === 'idle') return;
            ctx.log.Warn(
                '[kusto-rate-limit] The store client connects as soon as the activation file is loaded. The build ' +
                    'loads that file too and cannot finish while a connection is open. Create an ioredis client ' +
                    'with { lazyConnect: true }, and do not call connect() yourself.',
            );
        },
    };
}

/** Connects before the first request and reports a wrong address at boot. Does not delay the boot. */
function checkAtStartup(store: BuiltInStore, log: Log): void {
    if (store.ping === undefined) return;
    const warn = (reason: string): void =>
        log.once(
            'Warn',
            'not-reachable',
            `The store is not reachable: ${reason}. Until it is, limits follow their "onStoreError".`,
        );
    const timer = setTimeout(() => warn(`no answer within ${STARTUP_CHECK_MS / 1000} s`), STARTUP_CHECK_MS);
    timer.unref();
    store.ping().then(
        () => clearTimeout(timer),
        (error: unknown) => {
            clearTimeout(timer);
            warn(error instanceof Error ? error.message : String(error));
        },
    );
}
