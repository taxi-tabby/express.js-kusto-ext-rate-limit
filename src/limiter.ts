import type { Request, RequestHandler } from 'express';
import { rateLimit as expressRateLimit, type ClientRateLimitInfo, type RateLimitInfo } from 'express-rate-limit';
import { clientKey } from './clientKey';
import type { Counter } from './counters';
import type { Log } from './log';
import type { ResolvedOptions } from './options';
import { policyName, refuse } from './responses';
import { StoreUnavailable, type StoreGuard } from './storeGuard';

export interface LimiterParts {
    options: ResolvedOptions;
    /** Called when the first request arrives; the name of a route is not known before. */
    openCounter(): Counter;
    /** Absent when counting cannot fail. */
    guard: StoreGuard | undefined;
    /** The keys each request has been counted under so far, for all limits together. */
    counted: WeakMap<Request, Set<string>>;
    /** Requests that have waited for the store in vain, at whichever limit. */
    waited: WeakSet<Request>;
    log: Log;
}

/** What `express-rate-limit` found out about a request, before it calls the functions below. */
const infoOf = (req: Request): RateLimitInfo => (req as Request & { rateLimit: RateLimitInfo }).rateLimit;

/** Turns one set of options into an Express middleware. `express-rate-limit` does the limiting. */
export function createLimiter(parts: LimiterParts): RequestHandler {
    const { options, openCounter, guard, counted, waited, log } = parts;
    const { max, windowMs, message, skip, onStoreError } = options;
    const keys = new WeakMap<Request, string>();
    let counter: Counter | undefined;

    const count = async (key: string): Promise<ClientRateLimitInfo> => {
        const info = await (counter as Counter).store.increment(key);
        // `NaN > limit` is false, so an answer without a count would mean no limit.
        if (!(info?.totalHits >= 1)) throw new Error(`the answer holds no count (${info?.totalHits})`);
        return info;
    };

    const limit = expressRateLimit({
        windowMs,
        limit: typeof max === 'number' ? max : async (req, res) => checkMax(await max(req, res)),
        standardHeaders: options.headers,
        legacyHeaders: false,
        identifier: (req, res) => policyName(res, infoOf(req).limit, windowMs),
        // Its checks are about options that are set here, not by the user, and about its own key.
        validate: false,
        async skip(req, res) {
            if ((await skip?.(req, res)) === true) return true;
            counter ??= openCounter();
            const key = counter.prefix + (await clientKey(req, res, options, log));

            // The framework mounts a directory's middleware.ts once per route below it, so a request
            // can come by here several times. It still is one request.
            const before = counted.get(req) ?? new Set<string>();
            if (before.has(key)) return true;
            counted.set(req, before.add(key));
            keys.set(req, key);
            // To wait once is enough. What this limit does without a count is up to its own options.
            if (waited.has(req)) throw new StoreUnavailable();
            return false;
        },
        keyGenerator: (req) => keys.get(req) as string,
        store: {
            increment(key) {
                const { store } = counter as Counter;
                if (guard === undefined) return count(key);
                const askedAt = performance.now();
                return guard.run(
                    key,
                    () => count(key),
                    ({ resetTime }) => {
                        // Whoever was refused must not be charged for it when the store catches up. But
                        // the answer may be old: when its window may be over, there is nothing to undo.
                        const isSameWindow = msUntil(resetTime, windowMs) > performance.now() - askedAt;
                        if (onStoreError === 'refuse' && isSameWindow) return store.decrement?.(key);
                    },
                );
            },
            // Part of the interface, but only used by options that are not set here.
            decrement() {},
            resetKey() {},
        },
        handler(req, res) {
            refuse(req, res, {
                status: 429,
                code: 'RATE_LIMIT_EXCEEDED',
                title: 'Too Many Requests',
                detail: message,
                retryAfter: secondsUntil(infoOf(req).resetTime, windowMs),
            });
        },
    });

    return function rateLimit(req, res, next) {
        return limit(req, res, (error?: unknown) => {
            if (!(error instanceof StoreUnavailable)) return next(error);
            // It has not been counted after all.
            counted.get(req)?.delete(keys.get(req) as string);
            if (error.waited) waited.add(req);
            if (onStoreError === 'allow') return next();
            refuse(req, res, {
                status: 503,
                code: 'SERVICE_UNAVAILABLE',
                title: 'Service Unavailable',
                detail: 'The request limit could not be checked. Please try again later.',
            });
        });
    };
}

/** Refuses what `express-rate-limit` would take as "no limit". Zero is fine: it lets nothing through. */
function checkMax(max: number): number {
    if (Number.isSafeInteger(max) && max >= 0) return max;
    throw new TypeError(
        `[kusto-rate-limit] the "max" function must return an integer of at least 0, got ${String(max)}. ` +
            'To exempt a client, use "skip".',
    );
}

/** A store need not say when the window ends. */
function msUntil(resetTime: Date | undefined, windowMs: number): number {
    const left = resetTime === undefined ? NaN : resetTime.getTime() - Date.now();
    return Number.isNaN(left) ? windowMs : left;
}

/** Never 0: that would ask the client to come back while it is still blocked. */
const secondsUntil = (resetTime: Date | undefined, windowMs: number): number =>
    Math.max(1, Math.ceil(msUntil(resetTime, windowMs) / 1000));
