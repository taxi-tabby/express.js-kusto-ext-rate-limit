import request from 'supertest';
import type { Request, RequestHandler } from 'express';
import { rateLimit } from '../src';
import { stopClock } from './support/clock';
import { answerTrace, createApp, EXPRESS_MAJORS, trace } from './support/express';
import { kustoRouterClass } from './support/kustoRouter';

const LIMIT = { max: 1, windowMs: 60_000 };

describe.each(EXPRESS_MAJORS)('RATE_LIMIT on %s', (_name, express) => {
    beforeEach(stopClock);
    afterEach(() => jest.useRealTimers());

    /** A router class with RATE_LIMIT registered, the way the framework loads an extension. */
    const setUp = (extension = rateLimit()) => {
        const KustoRouter = kustoRouterClass(express, extension);
        KustoRouter.inject('auth', trace('auth'));
        KustoRouter.inject('tenant', trace('tenant'));
        KustoRouter.inject('deny', (_req, res) => void res.status(401).json({}));
        return KustoRouter;
    };
    /** Mounts built routers the way the framework's loader does. */
    const serve = (mounts: Record<string, any>) => {
        const app = createApp(express);
        for (const [path, router] of Object.entries(mounts)) {
            const built = router.build();
            built.setBasePath(path === '/' ? '' : path);
            app.use(path, built);
        }
        return app;
    };
    const ask = async (app: any, method: 'get' | 'post' | 'delete', path = '/', headers = {}) => {
        const { status, body } = await (request(app) as any)[method](path).set(headers);
        return status === 200 ? body.trace : status;
    };
    /** Its `trace` shows where in the chain the limiter sits: the key is asked for when it runs. */
    const traced = (options = {}) => ({
        ...LIMIT,
        key: (req: Request) => {
            trace('limit')(req, {} as any, () => {});
            return undefined;
        },
        ...options,
    });

    describe('covers', () => {
        it('the routes registered in the function and no others', async () => {
            const KustoRouter = setUp();
            const router = new KustoRouter();
            router.GET(answerTrace, '/before');
            router.RATE_LIMIT(LIMIT, (r: any) => r.GET(answerTrace, '/a').POST(answerTrace, '/a'));
            router.GET(answerTrace, '/after');
            const app = serve({ '/': router });

            expect(await ask(app, 'get', '/a')).toEqual([]);
            expect(await ask(app, 'get', '/a')).toBe(429);
            expect(await ask(app, 'post', '/a')).toEqual([]);
            expect(await ask(app, 'post', '/a')).toBe(429);
            for (let i = 0; i < 3; i++) {
                expect(await ask(app, 'get', '/before')).toEqual([]);
                expect(await ask(app, 'get', '/after')).toEqual([]);
            }
        });

        it('every route of a method that registers several, each with its own counter', async () => {
            const router = new (setUp())();
            router.WITH('auth').RATE_LIMIT(traced(), (r: any) => r.CRUD(answerTrace));
            const app = serve({ '/posts': router });
            const all = [
                ['get', '/posts'],
                ['get', '/posts/1'],
                ['post', '/posts'],
                ['delete', '/posts/1'],
            ] as const;
            for (const [method, path] of all) expect(await ask(app, method, path)).toEqual(['auth', 'limit']);
            for (const [method, path] of all) expect(await ask(app, method, path)).toBe(429);
        });

        it('mounted handlers such as STATIC, and catch-all routes', async () => {
            const router = new (setUp())();
            router.WITH('auth').RATE_LIMIT(traced(), (r: any) => r.STATIC('/files', answerTrace));
            router.WITH('auth').RATE_LIMIT(traced(), (r: any) => r.NOTFOUND(answerTrace));
            const app = serve({ '/': router });
            expect(await ask(app, 'get', '/files/a.txt')).toEqual(['auth', 'limit']);
            expect(await ask(app, 'get', '/files/b.txt')).toBe(429);
            expect(await ask(app, 'get', '/nowhere')).toEqual(['auth', 'limit']);
            expect(await ask(app, 'get', '/elsewhere')).toBe(429);
        });

        it('routes of other extensions', async () => {
            const KustoRouter = setUp();
            KustoRouter.registerMethod('GET_PAGE', (ctx) => {
                ctx.router.get('/', trace('page'), answerTrace);
            });
            const router = new KustoRouter();
            router.WITH('auth').RATE_LIMIT(traced(), (r: any) => r.GET_PAGE());
            const app = serve({ '/': router });
            expect(await ask(app, 'get')).toEqual(['auth', 'limit', 'page']);
            expect(await ask(app, 'get')).toBe(429);
        });

        it('routes registered through the outer variable, which is the same router', async () => {
            const router = new (setUp())();
            router.RATE_LIMIT(LIMIT, () => router.GET(answerTrace));
            const app = serve({ '/': router });
            expect(await ask(app, 'get')).toEqual([]);
            expect(await ask(app, 'get')).toBe(429);
        });

        it('RegExp and array paths', async () => {
            const router = new (setUp())();
            router.RATE_LIMIT(LIMIT, (r: any) => {
                r.GET(answerTrace, /^\/exact$/);
                r.router.get(['/x', '/y'], answerTrace);
                r.router.use(['/m', '/n'], answerTrace);
            });
            const app = serve({ '/': router });
            expect(await ask(app, 'get', '/exact')).toEqual([]);
            expect(await ask(app, 'get', '/exact')).toBe(429);
            expect(await ask(app, 'get', '/x')).toEqual([]);
            expect(await ask(app, 'get', '/y')).toBe(429);
            expect(await ask(app, 'post', '/m')).toEqual([]);
            expect(await ask(app, 'post', '/n')).toBe(429);
        });
    });

    describe('with WITH()', () => {
        it('runs the guards first, then the limit, then the route', async () => {
            const router = new (setUp())();
            router.WITH('auth').WITH('tenant').RATE_LIMIT(traced(), (r: any) => r.GET(answerTrace).POST(answerTrace));
            const app = serve({ '/': router });
            expect(await ask(app, 'get')).toEqual(['auth', 'tenant', 'limit']);
            expect(await ask(app, 'post')).toEqual(['auth', 'tenant', 'limit']);
            expect(await ask(app, 'get')).toBe(429);
        });

        it('does not count requests that a guard refuses', async () => {
            const router = new (setUp())();
            const key = jest.fn(() => 'x');
            router.WITH('deny').RATE_LIMIT({ ...LIMIT, key }, (r: any) => r.GET(answerTrace));
            const app = serve({ '/': router });
            for (let i = 0; i < 3; i++) expect(await ask(app, 'get')).toBe(401);
            expect(key).not.toHaveBeenCalled();
        });

        it('leaves WITH() on the next route alone', async () => {
            const router = new (setUp())();
            router
                .WITH('auth')
                .RATE_LIMIT(traced(), (r: any) => r.GET(answerTrace))
                .WITH('tenant')
                .POST(answerTrace);
            const app = serve({ '/': router });
            expect(await ask(app, 'get')).toEqual(['auth', 'limit']);
            expect(await ask(app, 'post')).toEqual(['tenant']);
        });

        it("keeps the framework's refusal of an unguarded route after a guarded one", () => {
            const KustoRouter = setUp();
            const guardedByLimit = new KustoRouter();
            guardedByLimit.WITH('auth').RATE_LIMIT(LIMIT, (r: any) => r.GET(answerTrace)).POST(answerTrace);
            expect(() => guardedByLimit.build()).toThrow('unguarded after WITH(): POST /');

            const limitUnguarded = new KustoRouter();
            limitUnguarded.WITH('auth').GET(answerTrace).RATE_LIMIT(LIMIT, (r: any) => r.POST(answerTrace));
            expect(() => limitUnguarded.build()).toThrow('unguarded after WITH(): RATE_LIMIT');
        });

        it("keeps the framework's refusal of a WITH() that guards nothing", () => {
            const router = new (setUp())();
            router.RATE_LIMIT(LIMIT, (r: any) => r.GET(answerTrace)).WITH('auth');
            expect(() => router.build()).toThrow('dangling WITH()');
        });

        it('drops neither guard nor limit when the framework check is switched off', async () => {
            const router = new (setUp())({ withScope: 'route' });
            router
                .WITH('auth')
                .RATE_LIMIT(traced(), (r: any) => r.GET(answerTrace))
                .POST(answerTrace)
                .RATE_LIMIT(traced(), (r: any) => r.DELETE(answerTrace));
            const app = serve({ '/': router });
            expect(await ask(app, 'get')).toEqual(['auth', 'limit']);
            expect(await ask(app, 'get')).toBe(429);
            // Unguarded and unlimited, as written.
            expect(await ask(app, 'post')).toEqual([]);
            expect(await ask(app, 'post')).toEqual([]);
            expect(await ask(app, 'delete')).toEqual(['limit']);
            expect(await ask(app, 'delete')).toBe(429);
        });
    });

    describe('nested', () => {
        it('applies both limits, the outer one first', async () => {
            const order: string[] = [];
            const counting = (label: string, max: number, windowMs: number) => ({
                max,
                windowMs,
                skip: () => void order.push(label) as any,
            });
            const router = new (setUp())();
            router.WITH('auth').RATE_LIMIT(counting('day', 3, 86_400_000), (r: any) =>
                r.RATE_LIMIT(counting('minute', 2, 60_000), (r: any) => r.GET(answerTrace)).POST(answerTrace),
            );
            const app = serve({ '/': router });
            expect(await ask(app, 'get')).toEqual(['auth']);
            expect(order).toEqual(['day', 'minute']);
            expect(await ask(app, 'get')).toEqual(['auth']);
            // Two per minute are used up, and the third of the day is counted.
            expect(await ask(app, 'get')).toBe(429);
            const { headers, status } = await request(app).get('/');
            expect(status).toBe(429);
            expect(headers['retry-after']).toBe('86400');

            order.length = 0;
            expect(await ask(app, 'post')).toEqual(['auth']);
            expect(order).toEqual(['day']);
        });

        it('keeps equal limits with different keys apart', async () => {
            const router = new (setUp())();
            router.RATE_LIMIT({ ...LIMIT, max: 3 }, (r: any) =>
                r.RATE_LIMIT({ ...LIMIT, key: (req: Request) => req.get('x-user') }, (r: any) => r.GET(answerTrace)),
            );
            const app = serve({ '/': router });
            expect(await ask(app, 'get', '/', { 'x-user': 'ann' })).toEqual([]);
            expect(await ask(app, 'get', '/', { 'x-user': 'ann' })).toBe(429);
            expect(await ask(app, 'get', '/', { 'x-user': 'bob' })).toEqual([]);
            expect(await ask(app, 'get', '/', { 'x-user': 'eve' })).toBe(429);
        });
    });

    describe('counters', () => {
        const limited = (KustoRouter: any, path = '/', options = {}) =>
            new KustoRouter().RATE_LIMIT({ ...LIMIT, ...options }, (r: any) => r.GET(answerTrace, path));

        it('are shared by all addresses of a parameter route', async () => {
            const app = serve({ '/users/:id': limited(setUp()) });
            expect(await ask(app, 'get', '/users/1')).toEqual([]);
            expect(await ask(app, 'get', '/users/2')).toBe(429);
        });

        it('are separate per id when the key says so', async () => {
            const key = (req: Request) => `${req.ip}|${req.originalUrl}`;
            const app = serve({ '/users/:id': limited(setUp(), '/', { key }) });
            expect(await ask(app, 'get', '/users/1')).toEqual([]);
            expect(await ask(app, 'get', '/users/2')).toEqual([]);
            expect(await ask(app, 'get', '/users/2')).toBe(429);
        });

        it('are not shared by route files that look alike', async () => {
            const KustoRouter = setUp();
            const app = serve({ '/a': limited(KustoRouter), '/b': limited(KustoRouter), '/': limited(KustoRouter) });
            for (const path of ['/a', '/b', '/']) {
                expect(await ask(app, 'get', path)).toEqual([]);
                expect(await ask(app, 'get', path)).toBe(429);
            }
        });

        it('are not shared by two files that answer the same address', async () => {
            const KustoRouter = setUp();
            const next: RequestHandler = (_req, _res, next) => next();
            const strict = new KustoRouter().RATE_LIMIT(LIMIT, (r: any) => r.GET(answerTrace, '/:id'));
            const loose = new KustoRouter().RATE_LIMIT({ ...LIMIT, max: 9 }, (r: any) => r.router.get('/', next));
            const app = serve({ '/users/:id': loose, '/users': strict });
            expect(await ask(app, 'get', '/users/1')).toEqual([]);
            // The first file lets the request pass on; the limit of the second still holds.
            expect(await ask(app, 'get', '/users/1')).toBe(429);
        });

        it('are not shared by two registrations of one route', async () => {
            const next: RequestHandler = (_req, _res, next) => next();
            const router = new (setUp())();
            router.RATE_LIMIT({ ...LIMIT, max: 9 }, (r: any) => r.router.get('/', next));
            router.RATE_LIMIT({ ...LIMIT, max: 2 }, (r: any) => r.GET(answerTrace));
            const app = serve({ '/': router });
            expect(await ask(app, 'get')).toEqual([]);
            expect(await ask(app, 'get')).toEqual([]);
            expect(await ask(app, 'get')).toBe(429);
        });

        // The folders "[id]" and "[^id]" both become ":id".
        it.each([['/users/:id'], ['/']])('are not shared by two files with the address %s', async (path) => {
            const KustoRouter = setUp();
            const next: RequestHandler = (_req, _res, next) => next();
            const loose = new KustoRouter().RATE_LIMIT({ ...LIMIT, max: 9 }, (r: any) => r.router.get('/', next));
            const app = createApp(express);
            for (const router of [loose, limited(KustoRouter)]) {
                const built = router.build();
                built.setBasePath(path);
                app.use(path, built);
            }
            const address = path.replace(':id', '1');
            expect(await ask(app, 'get', address)).toEqual([]);
            expect(await ask(app, 'get', address)).toBe(429);
        });

        it('have names that do not depend on which route is asked for first', async () => {
            const keysAfter = async (order: string[]) => {
                const keys: string[] = [];
                const increment = async (key: string) => {
                    keys.push(key);
                    return { totalHits: 1, resetTime: undefined };
                };
                const extension = rateLimit({
                    store: () => ({ increment }) as any,
                    defaults: { onStoreError: 'refuse' },
                });
                const router = new (setUp(extension))();
                router.RATE_LIMIT({ ...LIMIT, skip: (req: Request) => req.query['skip'] === '1' }, (r: any) =>
                    r.router.get('/x', (_req: any, _res: any, next: any) => next()),
                );
                router.RATE_LIMIT({ ...LIMIT, skip: (req: Request) => req.query['skip'] === '2' }, (r: any) =>
                    r.GET(answerTrace, '/x'),
                );
                const app = serve({ '/files': router });
                for (const skip of order) await ask(app, 'get', `/files/x?skip=${skip}`);
                return keys.map((key) => key.replace(/:ip:.*/, ''));
            };
            const [first, second] = ['60000:route:"GET /files /x"', '60000:route:"GET /files /x#2"'];
            // Skipping one limit leaves the other to count.
            expect(await keysAfter(['1', '2'])).toEqual([second, first]);
            expect(await keysAfter(['2', '1'])).toEqual([first, second]);
        });

        it('are shared on purpose under one name', async () => {
            const KustoRouter = setUp();
            const router = new KustoRouter();
            router.RATE_LIMIT({ ...LIMIT, max: 2, name: 'mail' }, (r: any) =>
                r.GET(answerTrace, '/reset').GET(answerTrace, '/verify'),
            );
            const other = limited(KustoRouter, '/', { max: 2, name: 'mail' });
            const app = serve({ '/mail': router, '/invite': other });
            expect(await ask(app, 'get', '/mail/reset')).toEqual([]);
            expect(await ask(app, 'get', '/invite')).toEqual([]);
            expect(await ask(app, 'get', '/mail/verify')).toBe(429);
        });

        it('cannot be escaped by changing the address when the router is mounted by hand', async () => {
            const KustoRouter = setUp();
            const app = createApp(express);
            // No setBasePath(): the pattern "/teams/:id" is not known to the router.
            app.use('/teams/:id', limited(KustoRouter).build());
            app.use('/other', limited(KustoRouter).build());
            expect(await ask(app, 'get', '/teams/1')).toEqual([]);
            expect(await ask(app, 'get', '/teams/2')).toBe(429);
            expect(await ask(app, 'get', '/other')).toEqual([]);
        });
    });

    describe('refuses, instead of leaving a route open,', () => {
        const register = (KustoRouter: any) => (routes: any, options: any = LIMIT) => {
            const router = new KustoRouter();
            const before = Object.keys(router.router);
            let error: Error | undefined;
            try {
                router.WITH('auth').RATE_LIMIT(options, routes);
            } catch (caught) {
                error = caught as Error;
            }
            // Whatever happened, the router is as it was: no replaced methods, WITH() works again.
            expect(Object.keys(router.router)).toEqual(before);
            expect(Object.keys(router)).not.toContain('WITH');
            return error?.message;
        };

        it.each([
            ['a missing function', undefined, 'pass the routes to limit as a function'],
            ['a function that registers nothing', () => {}, 'registered no route'],
            ['an async function', async (r: any) => void r.GET(answerTrace), 'must not be async'],
            ['an async function that fails', async () => Promise.reject(new Error('x')), 'must not be async'],
            ['WITH() inside', (r: any) => r.WITH('auth').GET(answerTrace), 'WITH() goes before RATE_LIMIT()'],
            ['WITH() inside, after a route', (r: any) => r.GET(answerTrace).WITH('auth'), 'WITH() goes before'],
            ['USE() inside', (r: any) => r.USE(trace('x')).GET(answerTrace), 'USE(), MIDDLEWARE() and USE_HANDLER()'],
            ['router.use() without a path', (r: any) => r.router.use([[trace('x')]]), 'USE(), MIDDLEWARE()'],
            ['router.route()', (r: any) => r.router.route('/x').get(answerTrace), 'cannot be limited'],
            ['other HTTP methods', (r: any) => r.router.search('/x', answerTrace), 'cannot be limited'],
        ])('%s', (_case, routes, message) => {
            expect(register(setUp())(routes)).toContain(message);
        });

        it('a mistake in the limit', () => {
            const routes = jest.fn();
            expect(register(setUp())(routes, { ...LIMIT, max: 0 })).toContain('"max" must be');
            expect(routes).not.toHaveBeenCalled();
        });

        it('a function that works on another router', () => {
            const KustoRouter = setUp();
            const other = new KustoRouter();
            expect(register(KustoRouter)(() => other.GET(answerTrace))).toContain('registered no route');
        });

        it('and passes on errors thrown in the function', () => {
            const failing = () => {
                throw new Error('mine');
            };
            expect(register(setUp())(failing)).toBe('mine');
            expect(register(setUp())((r: any) => r.RATE_LIMIT(LIMIT, failing))).toBe('mine');
        });
    });

    it('works on a router whose methods someone else has replaced', async () => {
        const router = new (setUp())();
        const original = router.router.get;
        const replaced = jest.fn((...args: any[]) => (original as any).apply(router.router, args));
        (router.router as any).get = replaced;
        router.RATE_LIMIT(LIMIT, (r: any) => r.GET(answerTrace));
        expect(router.router.get).toBe(replaced);
        expect(replaced).toHaveBeenCalledTimes(1);
        const app = serve({ '/': router });
        expect(await ask(app, 'get')).toEqual([]);
        expect(await ask(app, 'get')).toBe(429);
    });
});
