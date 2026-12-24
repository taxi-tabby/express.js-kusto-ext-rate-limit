/**
 * Adds `router.RATE_LIMIT(...)` to the framework's `ExpressRouter` type. Refer to it once, in the
 * activation file:
 *
 *   /// <reference types="@expressjs-kusto/rate-limit/augment" />
 *
 * The import makes this an addition to the framework's module. Without one TypeScript would take the
 * declaration for the whole module, and `ExpressRouter` would have no other method and no constructor.
 */
import type { RateLimitOptions } from './dist';

declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter {
        /**
         * Limits every route that `routes` registers, and no other. Each route counts on its own
         * unless `options.name` is set. Put `WITH()` before it: guards run first, then the limit.
         *
         * @example
         * router.WITH('authJwt').RATE_LIMIT({ max: 5, windowMs: 60_000 }, (r) => r.POST(handler));
         */
        RATE_LIMIT(options: RateLimitOptions, routes: (router: this) => void): this;
    }
}
