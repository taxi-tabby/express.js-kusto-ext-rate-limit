import type { RequestHandler, Router } from 'express';
import type { ExpressModule } from './express';
import type { KustoExtension } from '../../src';

type Verb = (...args: any[]) => any;

/**
 * The registration rules of the framework's `ExpressRouter` (0.2.11), without the rest of it:
 * how `WITH()` queues are consumed, what `build()` refuses, and how an extension method gets the
 * queue applied to whatever it registers. The bodies of the private methods follow
 * `src/core/lib/http/routing/expressRouter.ts` line by line, because what is tested here is how
 * `RATE_LIMIT` behaves under exactly those rules.
 */
export function kustoRouterClass(express: ExpressModule, extension: KustoExtension) {
    const injectables = new Map<string, RequestHandler>();

    class TestKustoRouter {
        router: Router = express.Router();
        basePath = '';
        private pendingWith: RequestHandler[] = [];
        private withGuardSeen = false;
        private unguardedAfterWith: string[] = [];
        private withRegistrationDepth = 0;
        [method: string]: any;

        constructor(private readonly options: { withScope?: 'route' } = {}) {}

        static inject(name: string, middleware: RequestHandler): void {
            injectables.set(name, middleware);
        }

        private consumeWith(method: string, path: string): RequestHandler[] {
            const queued = this.pendingWith;
            this.pendingWith = [];
            if (this.withRegistrationDepth === 0) {
                if (queued.length > 0) {
                    this.withGuardSeen = true;
                } else if (this.withGuardSeen) {
                    this.unguardedAfterWith.push(path ? `${method} ${path}` : method);
                }
            }
            return queued;
        }

        private withQueueAppliedDuring<T>(label: string, fn: () => T): T {
            const queued = this.consumeWith(label, '');
            this.withRegistrationDepth++;
            try {
                return queued.length === 0 ? fn() : this.runWithQueueInjected(queued, label, fn);
            } finally {
                this.withRegistrationDepth--;
            }
        }

        private runWithQueueInjected<T>(queued: RequestHandler[], label: string, fn: () => T): T {
            const router = this.router as unknown as Record<string, Verb>;
            const verbs = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'all', 'use'];
            const patched = [...verbs, 'route'];
            const hadOwn = new Map<string, Verb | undefined>();
            for (const name of patched) {
                hadOwn.set(
                    name,
                    Object.prototype.hasOwnProperty.call(router, name) ? router[name] : undefined,
                );
            }
            const originalRoute = router['route']!.bind(router);
            let insideVerb = 0;
            for (const verb of verbs) {
                const original = router[verb];
                if (typeof original !== 'function') continue;
                const bound = original.bind(router);
                router[verb] = (...args: any[]) => {
                    const hasPath = typeof args[0] === 'string' || args[0] instanceof RegExp;
                    insideVerb++;
                    try {
                        if (hasPath) {
                            const [path, ...rest] = args;
                            return bound(path, ...queued, ...rest);
                        }
                        return bound(...queued, ...args);
                    } finally {
                        insideVerb--;
                    }
                };
            }
            router['route'] = (...args: any[]) => {
                if (insideVerb > 0) return originalRoute(...args);
                throw new Error(`[kusto] ${label}: router.route() refused`);
            };
            try {
                return fn();
            } finally {
                for (const name of patched) {
                    const own = hadOwn.get(name);
                    if (own === undefined) delete router[name];
                    else router[name] = own;
                }
            }
        }

        WITH(name: string): this {
            const middleware = injectables.get(name);
            if (!middleware) throw new Error(`Middleware '${name}' not found in dependency injector`);
            this.pendingWith.push(middleware);
            return this;
        }

        USE(middleware: RequestHandler): this {
            if (this.pendingWith.length > 0) throw new Error('[kusto] USE() between WITH() and its route');
            this.router.use(middleware);
            return this;
        }

        STATIC(path: string, handler: RequestHandler): this {
            this.router.use(path, ...this.consumeWith('STATIC', path), handler);
            return this;
        }

        NOTFOUND(handler: RequestHandler): this {
            this.router.all(/.*/, ...this.consumeWith('NOTFOUND', ''), handler);
            return this;
        }

        /** Like the framework's `CRUD()`: one call, several routes, written on the raw router. */
        CRUD(handler: RequestHandler): this {
            this.withQueueAppliedDuring('CRUD', () => {
                this.router.get('/', handler);
                this.router.get('/:id', handler);
                this.router.post('/', handler);
                this.router.delete('/:id', handler);
            });
            return this;
        }

        setBasePath(path: string): void {
            this.basePath = path;
        }

        build(): Router & { setBasePath(path: string): Router } {
            if (this.pendingWith.length > 0) throw new Error('[kusto] dangling WITH()');
            if (this.options.withScope !== 'route' && this.unguardedAfterWith.length > 0) {
                throw new Error(`[kusto] unguarded after WITH(): ${this.unguardedAfterWith.join(', ')}`);
            }
            return Object.assign(this.router, {
                setBasePath: (path: string) => {
                    this.setBasePath(path);
                    return this.router;
                },
            });
        }

        static registerMethod(name: string, impl: (ctx: any, ...args: any[]) => void): void {
            (TestKustoRouter.prototype as Record<string, any>)[name] = function (
                this: TestKustoRouter,
                ...args: any[]
            ) {
                this.withQueueAppliedDuring(name, () => impl(this, ...args));
                return this;
            };
        }
    }

    for (const verb of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ALL'] as const) {
        (TestKustoRouter.prototype as Record<string, any>)[verb] = function (
            this: any,
            handler: RequestHandler,
            path: string | RegExp = '/',
        ) {
            this.router[verb.toLowerCase()](path, ...this.consumeWith(verb, String(path)), handler);
            return this;
        };
    }
    for (const [name, impl] of Object.entries(extension.routerMethods ?? {})) {
        TestKustoRouter.registerMethod(name, impl);
    }
    return TestKustoRouter;
}
