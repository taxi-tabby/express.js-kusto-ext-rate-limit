import type { RequestHandler } from 'express';
import { fail } from './options';
import type { KustoRouterContext } from './types';

type AnyFunction = (...args: any[]) => any;

const WHERE = 'RATE_LIMIT';
const VERBS = ['all', 'get', 'head', 'post', 'put', 'patch', 'delete', 'options'];

/**
 * Puts a limiter in front of every route that `routes` registers on `ctx`, and on no other.
 *
 * It takes the place of the raw router's registration methods while `routes` runs, the way the
 * framework itself applies `WITH()` to what an extension method registers. When a `WITH()` came
 * before, the framework's replacements are already in place and are called from here, which puts
 * the guards before the limiter and the limiter before the route's own handlers.
 *
 * Whatever could leave a route without its limit or its guard throws. The framework refuses to
 * boot when a route file throws, so none of it can reach a running server.
 */
export function limitRoutes(
    ctx: KustoRouterContext,
    routes: unknown,
    createLimiter: (method: string, path: unknown) => RequestHandler,
): void {
    if (typeof routes !== 'function') {
        fail(
            WHERE,
            'pass the routes to limit as a function: ' +
                'router.RATE_LIMIT({ max: 10, windowMs: 60_000 }, (r) => r.GET(handler)). ' +
                'Routes chained after RATE_LIMIT() are not limited.',
        );
    }

    const router = ctx.router as unknown as Record<string, AnyFunction>;
    const undo: Array<() => void> = [];
    const replace = (target: Record<string, any>, name: string, replacement: AnyFunction): void => {
        const own = Object.getOwnPropertyDescriptor(target, name);
        undo.push(() => {
            if (own === undefined) delete target[name];
            else Object.defineProperty(target, name, own);
        });
        target[name] = replacement;
    };

    let limited = 0;
    let insideVerb = 0;

    for (const verb of VERBS) {
        const register = (router[verb] as AnyFunction).bind(router);
        replace(router, verb, (path: unknown, ...handlers: unknown[]) => {
            insideVerb += 1;
            try {
                const result = register(path, createLimiter(verb, path), ...handlers);
                limited += 1;
                return result;
            } finally {
                insideVerb -= 1;
            }
        });
    }

    const use = (router['use'] as AnyFunction).bind(router);
    replace(router, 'use', (path: unknown, ...handlers: unknown[]) => {
        if (!isPath(path)) {
            fail(
                WHERE,
                'USE(), MIDDLEWARE() and USE_HANDLER() register for the whole router, not for a route. ' +
                    'Call them outside the function, before RATE_LIMIT().',
            );
        }
        const result = use(path, createLimiter('use', path), ...handlers);
        limited += 1;
        return result;
    });

    // Express's own verbs go through route(). Anything else that does (route() itself, SEARCH,
    // PROPFIND, ...) hands out a route object that no limiter can be put on from here.
    const route = (router['route'] as AnyFunction).bind(router);
    replace(router, 'route', (path: unknown) => {
        if (insideVerb === 0) {
            fail(
                WHERE,
                `router.route() and HTTP methods other than ${VERBS.join(', ')} cannot be limited; ` +
                    'register the route with router.<verb>(path, ...).',
            );
        }
        return route(path);
    });

    // The framework refuses to build when an unguarded route follows a guarded one, but it does not
    // look at WITH() calls made during an extension method. Allowing them would switch that check
    // off for this file.
    replace(ctx, 'WITH', () =>
        fail(
            WHERE,
            "WITH() goes before RATE_LIMIT(): router.WITH('auth').RATE_LIMIT(options, (r) => r.GET(handler)). " +
                'It then guards every route in the function.',
        ),
    );

    try {
        const result: unknown = routes(ctx);
        if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') {
            Promise.resolve(result).catch(() => {});
            fail(WHERE, 'the function must not be async: routes registered after an await would have no limit.');
        }
    } finally {
        for (const restore of undo) restore();
    }

    if (limited === 0) {
        fail(WHERE, 'the function registered no route on this router, so there is nothing to limit.');
    }
}

function isPath(value: unknown): boolean {
    const first: unknown = Array.isArray(value) ? value.flat(Infinity)[0] : value;
    return typeof first === 'string' || first instanceof RegExp;
}
