import request from 'supertest';
import type { Request } from 'express';
import { rateLimit, type RateLimitMiddlewareOptions } from '../src';
import { stopClock } from './support/clock';
import { answerTrace, createApp, EXPRESS_MAJORS } from './support/express';

describe.each(EXPRESS_MAJORS)('a limit on %s', (_name, express) => {
    beforeEach(stopClock);
    afterEach(() => jest.useRealTimers());

    /** An app with one limited route, plus the limit's options. */
    const appWith = (options: Partial<RateLimitMiddlewareOptions> = {}, log = quietLog()) => {
        const limits = rateLimit();
        limits.onInit!({ log } as any);
        const app = createApp(express);
        app.get('/', limits.middleware({ name: 'test', max: 2, windowMs: 60_000, ...options }), answerTrace);
        // Express prints unhandled errors; the tests look at the status instead.
        app.use((error: Error, _req: any, res: any, _next: any) => res.status(500).json({ error: error.message }));
        return app;
    };
    const quietLog = () => ({ Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() });
    const statuses = async (app: any, times: number, headers: Record<string, string> = {}) => {
        const seen: number[] = [];
        for (let i = 0; i < times; i++) seen.push((await request(app).get('/').set(headers)).status);
        return seen;
    };

    describe('refusing', () => {
        it('answers 429 from the first request over the limit', async () => {
            expect(await statuses(appWith(), 4)).toEqual([200, 200, 429, 429]);
        });

        it("uses the framework's JSON:API error document", async () => {
            const app = appWith({ max: 1 });
            await request(app).get('/');
            const { body, headers } = await request(app).get('/?page=2');
            const timestamp = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
            expect(headers['content-type']).toMatch(/application\/json/);
            expect(body).toEqual({
                jsonapi: { version: '1.1' },
                errors: [
                    {
                        id: expect.stringMatching(/^error_\d+_[a-z0-9]+$/),
                        links: { about: '', type: '' },
                        status: '429',
                        code: 'RATE_LIMIT_EXCEEDED',
                        title: 'Too Many Requests',
                        detail: 'Too many requests, please try again later.',
                        meta: { timestamp, retryAfter: 60 },
                    },
                ],
                meta: { timestamp, errorCount: 1, requestInfo: { path: '/?page=2', method: 'GET' } },
                links: { self: '/?page=2' },
            });
        });

        it('uses the given message as the detail', async () => {
            const app = appWith({ max: 1, message: 'Too many login attempts.' });
            await request(app).get('/');
            expect((await request(app).get('/')).body.errors[0].detail).toBe('Too many login attempts.');
        });

        it('sends Retry-After whether or not the RateLimit headers are on', async () => {
            for (const headers of ['draft-8', 'draft-7', 'draft-6', false] as const) {
                const app = appWith({ max: 1, windowMs: 5_000, headers });
                expect((await request(app).get('/')).headers['retry-after']).toBeUndefined();
                for (const [passed, left] of [
                    [0, '5'],
                    [999, '5'],
                    [1, '4'],
                    [3_999, '1'],
                ] as const) {
                    jest.advanceTimersByTime(passed);
                    const refused = await request(app).get('/');
                    expect(refused.status).toBe(429);
                    expect(refused.headers['retry-after']).toBe(left);
                }
            }
        });

        it('never sends Retry-After: 0, and falls back to the window when the store gives no end', async () => {
            const retryAfter = async (resetTime: Date | undefined) => {
                const limits = rateLimit({ store: () => ({ increment: async () => ({ totalHits: 9, resetTime }) }) as any });
                const app = createApp(express);
                app.use(limits.middleware({ name: 'x', max: 1, windowMs: 30_000, onStoreError: 'refuse' }));
                return (await request(app).get('/')).headers['retry-after'];
            };
            expect(await retryAfter(new Date(Date.now() - 50))).toBe('1');
            expect(await retryAfter(new Date(NaN))).toBe('30');
            expect(await retryAfter(undefined)).toBe('30');
        });

        it('allows requests again in the next window', async () => {
            const app = appWith({ max: 1, windowMs: 1_000 });
            expect(await statuses(app, 2)).toEqual([200, 429]);
            jest.advanceTimersByTime(999);
            expect(await statuses(app, 1)).toEqual([429]);
            jest.advanceTimersByTime(1);
            expect(await statuses(app, 2)).toEqual([200, 429]);
        });
    });

    describe('headers', () => {
        it('sends the draft-8 headers by default', async () => {
            const { headers } = await request(appWith()).get('/');
            expect(headers['ratelimit-policy']).toMatch(/^"2-in-1min"; q=2; w=60; pk=:.+:$/);
            expect(headers['ratelimit']).toBe('"2-in-1min"; r=1; t=60');
            expect(headers['x-ratelimit-limit']).toBeUndefined();
        });

        it('can send draft-7 or draft-6 instead, or none', async () => {
            const draft7 = await request(appWith({ headers: 'draft-7' })).get('/');
            expect(draft7.headers['ratelimit']).toBe('limit=2, remaining=1, reset=60');
            const draft6 = await request(appWith({ headers: 'draft-6' })).get('/');
            expect(draft6.headers['ratelimit-limit']).toBe('2');
            expect(draft6.headers['ratelimit-remaining']).toBe('1');
            const none = await request(appWith({ headers: false })).get('/');
            expect(Object.keys(none.headers).filter((name) => name.includes('ratelimit'))).toEqual([]);
        });

        const policyNames = (field: string) => field.match(/"[^"]*"/g);

        it.each([
            [1_000, '"2-in-1s"'],
            [1_500, '"2-in-1500ms"'],
            [90_000, '"2-in-90s"'],
            [900_000, '"2-in-15min"'],
            [7_200_000, '"2-in-2h"'],
            [604_800_000, '"2-in-7d"'],
        ])('names a policy for a window of %d ms %s', async (windowMs, name) => {
            const { headers } = await request(appWith({ windowMs })).get('/');
            expect(policyNames(headers['ratelimit-policy']!)).toEqual([name]);
        });

        it('gives no name twice in one answer, whoever set the first', async () => {
            const limits = rateLimit({ defaults: { max: 5, windowMs: 60_000 } });
            const app = createApp(express);
            app.use((_req, res, next) => {
                res.setHeader('RateLimit-Policy', '"5-in-1min-2"; q=5; w=60');
                next();
            });
            app.use(limits.middleware({ name: 'by address' }));
            app.use(limits.middleware({ name: 'by account', key: () => 'ann' }));
            app.use(limits.middleware({ name: 'fewer', max: 1, key: () => 'ann' }));
            const { headers } = await request(app).get('/');
            const names = ['"5-in-1min"', '"5-in-1min-3"', '"1-in-1min"'];
            expect(policyNames(headers['ratelimit']!)).toEqual(names);
            expect(policyNames(headers['ratelimit-policy']!)).toEqual(['"5-in-1min-2"', ...names]);
        });
    });

    describe('keys', () => {
        const from = (ip: string) => ({ 'x-test-ip': ip });

        it('counts each client address on its own', async () => {
            const app = appWith({ max: 1 });
            expect(await statuses(app, 2, from('203.0.113.1'))).toEqual([200, 429]);
            expect(await statuses(app, 2, from('203.0.113.2'))).toEqual([200, 429]);
        });

        it('counts an IPv6 network, not its single addresses', async () => {
            const app = appWith({ max: 1 });
            expect(await statuses(app, 1, from('2001:db8:1:200::1'))).toEqual([200]);
            expect(await statuses(app, 1, from('2001:db8:1:2ff:ffff::9'))).toEqual([429]);
            expect(await statuses(app, 1, from('2001:db8:1:300::1'))).toEqual([200]);
        });

        it('follows ipv6Subnet', async () => {
            const narrow = appWith({ max: 1, ipv6Subnet: 64 });
            expect(await statuses(narrow, 1, from('2001:db8:1:200::1'))).toEqual([200]);
            expect(await statuses(narrow, 1, from('2001:db8:1:2ff::1'))).toEqual([200]);
            expect(await statuses(narrow, 1, from('2001:db8:1:2ff::2'))).toEqual([429]);
            const single = appWith({ max: 1, ipv6Subnet: false });
            expect(await statuses(single, 1, from('2001:db8::1'))).toEqual([200]);
            expect(await statuses(single, 1, from('2001:db8::2'))).toEqual([200]);
            expect(await statuses(single, 1, from('2001:DB8:0::2'))).toEqual([429]);
        });

        it('takes an IPv4 address and its IPv6 notation for the same client', async () => {
            const app = appWith({ max: 1 });
            expect(await statuses(app, 1, from('203.0.113.1'))).toEqual([200]);
            expect(await statuses(app, 1, from('::ffff:203.0.113.1'))).toEqual([429]);
        });

        it('copes with link-local addresses that carry a zone', async () => {
            expect(await statuses(appWith({ max: 1 }), 2, from('fe80::1%eth0'))).toEqual([200, 429]);
        });

        it('counts clients without a usable address together, and says so once', async () => {
            const log = quietLog();
            const app = appWith({ max: 2 }, log);
            expect(await statuses(app, 1, from('none'))).toEqual([200]);
            expect(await statuses(app, 1, from('203.0.113.1:4711'))).toEqual([200]);
            expect(await statuses(app, 1, from('<script>'))).toEqual([429]);
            expect(log.Warn).toHaveBeenCalledTimes(1);
            expect(log.Warn.mock.calls[0][0]).toContain('no usable client address');
        });

        it('counts by the given key', async () => {
            const app = appWith({ max: 1, key: async (req) => req.get('x-user') });
            expect(await statuses(app, 2, { 'x-user': 'ann' })).toEqual([200, 429]);
            expect(await statuses(app, 2, { 'x-user': 'bob' })).toEqual([200, 429]);
        });

        it('accepts numbers and bigints as keys', async () => {
            for (const key of [0, 42, 42n]) {
                expect(await statuses(appWith({ max: 1, key: () => key }), 2)).toEqual([200, 429]);
            }
        });

        it.each([undefined, null, ''])('falls back to the client address for the key %p', async (key) => {
            const app = appWith({ max: 1, key: () => key });
            expect(await statuses(app, 2, from('203.0.113.1'))).toEqual([200, 429]);
            expect(await statuses(app, 1, from('203.0.113.2'))).toEqual([200]);
        });

        it('fails instead of counting everybody together when the key is no text or number', async () => {
            for (const key of [{ id: 1 }, NaN, true, Symbol('x')]) {
                const app = appWith({ key: () => key as any });
                const { status, body } = await request(app).get('/');
                expect(status).toBe(500);
                expect(body.error).toContain('"key" must return');
            }
        });

        it('keeps a key that looks like an address apart from that address', async () => {
            const app = appWith({ max: 1, key: (req) => req.get('x-user') });
            expect(await statuses(app, 2, { 'x-user': '203.0.113.1' })).toEqual([200, 429]);
            expect(await statuses(app, 1, from('203.0.113.1'))).toEqual([200]);
        });

        it('groups IPv6 addresses that a custom key returns as well', async () => {
            const app = appWith({ max: 1, key: (req) => req.get('x-real-ip') });
            expect(await statuses(app, 1, { 'x-real-ip': '2001:db8::1' })).toEqual([200]);
            expect(await statuses(app, 1, { 'x-real-ip': '2001:db8::2' })).toEqual([429]);
        });

        it('tells long keys apart although it stores them shortened', async () => {
            const app = appWith({ max: 1, key: (req) => req.get('x-user') });
            const long = 'u'.repeat(2_000);
            expect(await statuses(app, 2, { 'x-user': `${long}1` })).toEqual([200, 429]);
            expect(await statuses(app, 2, { 'x-user': `${long}2` })).toEqual([200, 429]);

            const stored: string[] = [];
            const increment = async (key: string) => {
                stored.push(key);
                return { totalHits: 1, resetTime: undefined };
            };
            const limits = rateLimit({ store: () => ({ increment }) as any });
            const key = (req: Request) => req.get('x-user');
            const other = createApp(express);
            other.use(limits.middleware({ name: 'x', max: 1, windowMs: 60_000, onStoreError: 'refuse', key }));
            await statuses(other, 1, { 'x-user': long });
            expect(stored[0]!.length).toBeLessThan(100);
        });
    });

    describe('proxies', () => {
        const forwarded = { 'X-Forwarded-For': '203.0.113.1' };

        it('warns once when a proxy is there but not trusted', async () => {
            const log = quietLog();
            await statuses(appWith({ max: 9 }, log), 3, forwarded);
            expect(log.Warn).toHaveBeenCalledTimes(1);
            expect(log.Warn.mock.calls[0][0]).toContain('TRUST_PROXY=true');
        });

        it('warns once when every client can choose its address', async () => {
            const log = quietLog();
            const app = appWith({ max: 9 }, log);
            app.set('trust proxy', true);
            await statuses(app, 3, forwarded);
            expect(log.Warn).toHaveBeenCalledTimes(1);
            expect(log.Warn.mock.calls[0][0]).toContain('choose its own req.ip');
        });

        it('says nothing when the proxy is trusted or another header supplied the address', async () => {
            const log = quietLog();
            const app = appWith({ max: 9 }, log);
            await statuses(app, 1, { ...forwarded, 'x-test-ip': '198.51.100.7' });
            app.set('trust proxy', 1);
            await statuses(app, 1, forwarded);
            expect(log.Warn).not.toHaveBeenCalled();
        });
    });

    describe('skip', () => {
        it('lets matching requests through without counting them', async () => {
            const app = appWith({ max: 1, skip: async (req) => req.get('x-internal') === 'yes' });
            expect(await statuses(app, 3, { 'x-internal': 'yes' })).toEqual([200, 200, 200]);
            expect(await statuses(app, 2)).toEqual([200, 429]);
        });

        it('skips on true only, so a forgotten await or comparison does not lift the limit', async () => {
            const app = appWith({ max: 1, skip: (() => 'no') as any });
            expect(await statuses(app, 2)).toEqual([200, 429]);
        });

        it('fails the request when it throws', async () => {
            const app = appWith({
                skip: () => {
                    throw new Error('lookup failed');
                },
            });
            expect(await statuses(app, 1)).toEqual([500]);
        });
    });

    describe('max as a function', () => {
        it('decides per request', async () => {
            const app = appWith({ max: async (req) => (req.get('x-plan') === 'pro' ? 3 : 1) });
            expect(await statuses(app, 2)).toEqual([200, 429]);
            expect(await statuses(app, 2, { 'x-plan': 'pro' })).toEqual([200, 429]);
        });

        it('may return 0 to let nothing through', async () => {
            expect(await statuses(appWith({ max: () => 0 }), 1)).toEqual([429]);
        });

        it.each([NaN, undefined, '10', Infinity, -1, 1.5])('fails instead of being unlimited for %p', async (max) => {
            const { status, body } = await request(appWith({ max: () => max as number })).get('/');
            expect(status).toBe(500);
            expect(body.error).toContain('"max" function must return');
        });
    });

    describe('one counter', () => {
        const options = { name: 'shared', max: 2, windowMs: 60_000 };

        it('is shared by everything a middleware is mounted on', async () => {
            const app = createApp(express);
            const limit = rateLimit().middleware(options);
            app.get('/a', limit, answerTrace);
            app.get('/b', limit, answerTrace);
            expect((await request(app).get('/a')).status).toBe(200);
            expect((await request(app).get('/b')).status).toBe(200);
            expect((await request(app).get('/a')).status).toBe(429);
        });

        it('is shared by middlewares with the same name', async () => {
            const app = createApp(express);
            const limits = rateLimit();
            app.get('/a', limits.middleware(options), answerTrace);
            app.get('/b', limits.middleware(options), answerTrace);
            await request(app).get('/a');
            await request(app).get('/b');
            expect((await request(app).get('/b')).status).toBe(429);
        });

        it('counts a request once, however often it passes', async () => {
            const app = createApp(express);
            const limits = rateLimit();
            const limit = limits.middleware(options);
            // The framework mounts a directory's middleware.ts once for each route below it.
            app.use(limit);
            app.use('/', limit);
            app.use(limits.middleware(options));
            app.get('/', answerTrace);
            const first = await request(app).get('/');
            expect(first.headers['ratelimit']).toMatch(/r=1;/);
            expect((await request(app).get('/')).status).toBe(200);
            expect((await request(app).get('/')).status).toBe(429);
        });

        it('still counts a request under each different key and name', async () => {
            const app = createApp(express);
            const limits = rateLimit();
            app.use(limits.middleware({ name: 'ip', max: 9, windowMs: 60_000 }));
            app.use(limits.middleware({ name: 'user', max: 1, windowMs: 60_000, key: () => 'ann' }));
            app.use(limits.middleware({ name: 'user', max: 1, windowMs: 60_000, key: () => 'team' }));
            app.get('/', (req, res) => void res.json({ used: (req as Request & { rateLimit: any }).rateLimit.used }));
            const first = await request(app).get('/');
            expect(first.status).toBe(200);
            // All policies are announced, not only the last one.
            expect(first.headers['ratelimit-policy']!.split(',')).toHaveLength(3);
            expect((await request(app).get('/')).status).toBe(429);
        });

        it('holds under concurrent requests', async () => {
            const app = createApp(express);
            app.get('/', rateLimit().middleware({ ...options, max: 10 }), answerTrace);
            const server = app.listen(0);
            try {
                const answers = await Promise.all(Array.from({ length: 30 }, () => request(server).get('/')));
                expect(answers.filter(({ status }) => status === 200)).toHaveLength(10);
                expect(answers.filter(({ status }) => status === 429)).toHaveLength(20);
            } finally {
                server.close();
            }
        });
    });

    it('does not touch an answer that has already begun, and does not go on either', async () => {
        const app = createApp(express);
        const reached = jest.fn();
        const limit = rateLimit().middleware({ name: 'late', max: 1, windowMs: 60_000 });
        app.get('/', limit, answerTrace);
        app.get('/late', (_req, res, next) => {
            res.write('partial');
            next();
            res.end();
        });
        app.get('/late', limit, reached);
        const failed = jest.fn((_error, _req, _res, _next) => {});
        app.use(failed);
        await request(app).get('/');
        const { text } = await request(app).get('/late');
        expect(text).toBe('partial');
        expect(reached).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
    });

    it("prefers a limit's own values to the defaults", async () => {
        const limits = rateLimit({ defaults: { max: 1, windowMs: 1_000, message: 'From the defaults.' } });
        const app = createApp(express);
        app.get('/', limits.middleware({ name: 'x', max: 2, windowMs: 60_000 }), answerTrace);
        expect(await statuses(app, 2)).toEqual([200, 200]);
        const { status, headers, body } = await request(app).get('/');
        expect(status).toBe(429);
        expect(headers['ratelimit-policy']).toContain('q=2; w=60');
        expect(body.errors[0].detail).toBe('From the defaults.');
    });
});
