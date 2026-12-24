import { fail, type ResolvedOptions } from './options';
import type { BuiltInStore, CounterStore } from './stores/store';
import type { KustoRouterContext } from './types';

export interface Counter {
    /** Starts every key of this counter and of no other. */
    readonly prefix: string;
    readonly store: CounterStore;
}

/** Hands out counters, so that limits share one exactly when they were given the same name. */
export class Counters {
    private readonly opened = new Map<string, Counter>();
    private readonly shared = new Map<string, Pick<ResolvedOptions, 'max' | 'windowMs'>>();

    constructor(private readonly store: BuiltInStore) {}

    /** Refuses a name that is already used for a different limit: that is a mix-up, not sharing. */
    checkName(where: string, name: string, { max, windowMs }: ResolvedOptions): void {
        const known = this.shared.get(name);
        if (known === undefined) {
            this.shared.set(name, { max, windowMs });
            return;
        }
        // Two functions cannot be compared, so they are taken on trust.
        const sameMax = known.max === max || (typeof known.max === 'function' && typeof max === 'function');
        if (sameMax && known.windowMs === windowMs) return;
        fail(
            where,
            `the name "${name}" already belongs to a limit with another "max" or "windowMs". Limits with ` +
                'the same name share one counter and must agree on both; use another name for a separate limit.',
        );
    }

    /**
     * `windowMs` is part of the key, so changing a window starts it afresh instead of keeping the old
     * end. The name is quoted because it can contain colons: without the quotes nobody could tell a
     * client "key:bob" of the route "/" from a client "bob" of the route "/:key".
     */
    open(kind: 'name' | 'route', name: string, windowMs: number): Counter {
        const prefix = `${windowMs}:${kind}:${JSON.stringify(name)}:`;
        let counter = this.opened.get(prefix);
        if (counter === undefined) {
            counter = { prefix, store: this.store.open({ name, windowMs }) };
            this.opened.set(prefix, counter);
        }
        return counter;
    }
}

interface NamedRoute {
    readonly ctx: KustoRouterContext;
    /** E.g. "GET" and "/:id". */
    readonly verb: string;
    readonly path: string;
    name?: string;
}

/** Names the counters of routes that were not given a name. No two registrations get the same one. */
export class RouteNames {
    private readonly routes: NamedRoute[] = [];
    private readonly taken = new Map<string, number>();
    private named = 0;

    /**
     * Returns a function to call when a request arrives: the loader sets `ctx.basePath` only after the
     * route file has run, so it is still empty here.
     */
    claim(ctx: KustoRouterContext, method: string, path: unknown): () => string {
        const route: NamedRoute = { ctx, verb: method.toUpperCase(), path: String(path) };
        const number = this.routes.push(route);
        return () => {
            this.nameUpTo(number);
            return route.name as string;
        };
    }

    /**
     * E.g. "GET /users/:id /". The two paths stay apart: the file `users/[id]` with the path "/" and
     * the file `users` with the path "/:id" are different routes. What still is equal is numbered: the
     * same route registered twice, or routers mounted by hand, whose base path nobody sets. The order
     * is that of registration, not that in which requests arrive, so that all processes agree.
     */
    private nameUpTo(number: number): void {
        for (; this.named < number; this.named++) {
            const route = this.routes[this.named] as NamedRoute;
            const name = `${route.verb} ${route.ctx.basePath || '/'} ${route.path}`;
            const count = (this.taken.get(name) ?? 0) + 1;
            this.taken.set(name, count);
            route.name = count === 1 ? name : `${name}#${count}`;
        }
    }
}
