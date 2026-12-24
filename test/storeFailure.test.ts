import request from 'supertest';
import type { Store } from 'express-rate-limit';
import { rateLimit, type RateLimitOptions } from '../src';
import { Log } from '../src/log';
import { StoreGuard, StoreUnavailable } from '../src/storeGuard';
import { sleep, stopClock, until } from './support/clock';
import { answerTrace, createApp, EXPRESS_MAJORS } from './support/express';

const WINDOW = 60_000;
type Mode = 'up' | 'down' | 'hanging' | 'nonsense' | 'busy';

/** A store that can be made to fail, hang, or answer nonsense, for all clients or for some. */
class FlakyStore {
    mode: Mode = 'up';
    /** The mode for keys that contain this text, as if they were kept on another server. */
    readonly partly = new Map<string, Mode>();
    asked = 0;
    private readonly hits = new Map<string, number>();
    private readonly waiting: Array<() => void> = [];

    async increment(key: string) {
        this.asked += 1;
        const mode = [...this.partly].find(([part]) => key.includes(part))?.[1] ?? this.mode;
        if (mode === 'down') throw new Error('ECONNREFUSED');
        if (mode === 'hanging') await new Promise<void>((resolve) => this.waiting.push(resolve));
        if (mode === 'busy') {
            // The question leaves after this turn of the event loop, as with `redis`, and the answer
            // takes 20 ms. Meanwhile something else blocks the process.
            const reply = new Promise((resolve) => setImmediate(() => setTimeout(resolve, 20)));
            for (const end = performance.now() + 400; performance.now() < end; );
            await reply;
        }
        if (mode === 'nonsense') return { totalHits: NaN, resetTime: undefined };
        this.hits.set(key, (this.hits.get(key) ?? 0) + 1);
        return { totalHits: this.hits.get(key)!, resetTime: new Date(Date.now() + WINDOW) };
    }
    decrement(key: string): void {
        this.hits.set(key, this.hits.get(key)! - 1);
    }
    resetKey(): void {}

    /** Lets the calls answer that came in while the store was hanging. */
    release(): void {
        for (const answer of this.waiting.splice(0)) answer();
    }
}

describe.each(EXPRESS_MAJORS)('a store that fails, on %s', (_name, express) => {
    afterEach(() => jest.useRealTimers());

    /** An application with one limit, or with several that each request passes one after the other. */
    const setUp = (options: RateLimitOptions | RateLimitOptions[] = {}, storeTimeoutMs = 60) => {
        const store = new FlakyStore();
        const log = { Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() };
        const limits = rateLimit({ store: () => store as unknown as Store, storeTimeoutMs });
        limits.onInit!({ log } as any);
        const app = createApp(express);
        const all = [options].flat().map((some) =>
            limits.middleware({ name: 'x', max: 2, windowMs: WINDOW, onStoreError: 'refuse', ...some }),
        );
        app.get('/', ...all, answerTrace);
        return { app, store, log };
    };
    const get = (app: any, ip = '203.0.113.1') => request(app).get('/').set('x-test-ip', ip);
    const statuses = async (app: any, times: number) => {
        const seen: number[] = [];
        for (let i = 0; i < times; i++) seen.push((await get(app)).status);
        return seen;
    };
    /** Lets so many clients ask at once, until each is waiting for the hanging store or has its answer. */
    const crowd = async (server: any, store: FlakyStore, clients: number) => {
        const before = store.asked;
        const answers: number[] = [];
        const all = Promise.all(
            Array.from({ length: clients }, async (_, i) => {
                answers.push((await get(server, `10.0.0.${i}`)).status);
            }),
        );
        await until(() => store.asked - before + answers.length >= clients);
        return { answers, all };
    };

    it("answers 503 with the framework's error document when limits refuse", async () => {
        const { app, store } = setUp({ onStoreError: 'refuse' });
        store.mode = 'down';
        const { status, body, headers } = await get(app);
        expect(status).toBe(503);
        expect(body.errors[0]).toMatchObject({
            status: '503',
            code: 'SERVICE_UNAVAILABLE',
            title: 'Service Unavailable',
        });
        // Nothing about the store reaches the client.
        expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
        expect(headers['retry-after']).toBeUndefined();
    });

    it('lets requests through when limits allow, and limits again as soon as the store is back', async () => {
        const { app, store } = setUp({ onStoreError: 'allow' });
        store.mode = 'down';
        expect(await statuses(app, 5)).toEqual([200, 200, 200, 200, 200]);
        store.mode = 'up';
        expect(await statuses(app, 3)).toEqual([200, 200, 429]);
    });

    it('does not take an answer without a count for "no limit"', async () => {
        const { app, store } = setUp();
        store.mode = 'nonsense';
        expect((await get(app)).status).toBe(503);
    });

    it.each(['down', 'hanging'] as const)(
        'lets a limit refuse what one with the same name has let through uncounted (%s)',
        async (mode) => {
            const { app, store } = setUp([
                { name: 'other', onStoreError: 'allow' },
                { onStoreError: 'allow' },
                { onStoreError: 'refuse' },
            ]);
            expect((await get(app)).status).toBe(200);
            store.mode = mode;
            expect((await get(app)).status).toBe(503);
        },
    );

    it('lets an exempt request pass, whatever happened at an earlier limit', async () => {
        const { app, store } = setUp([{ onStoreError: 'allow' }, { onStoreError: 'refuse', skip: () => true }]);
        store.mode = 'down';
        expect((await get(app)).status).toBe(200);
    });

    it('waits no longer than storeTimeoutMs for a store that hangs', async () => {
        const { app, store, log } = setUp({}, 50);
        store.mode = 'hanging';
        expect((await get(app)).status).toBe(503);
        expect(log.Error.mock.calls[0][0]).toContain('no answer within 50 ms');
    });

    it('waits for it once per request, not once per limit', async () => {
        const names = ['a', 'b', 'c', 'd'];
        const { app, store } = setUp(names.map((name) => ({ name, onStoreError: 'allow' })));
        store.mode = 'hanging';
        for (const asked of [1, 2]) {
            expect((await get(app)).status).toBe(200);
            expect(store.asked).toBe(asked);
        }
    });

    it('still counts for its other limits when one fails at once', async () => {
        const { app, store } = setUp([{ name: 'a', onStoreError: 'allow' }, { name: 'b' }]);
        store.partly.set('"a"', 'down');
        expect(await statuses(app, 3)).toEqual([200, 200, 429]);
    });

    it('does not refuse what it has counted, although a limit in between could not count', async () => {
        // The framework runs the middleware of a folder again for every route below it that may fit.
        const { app, store } = setUp([{ name: 'a' }, { name: 'b', onStoreError: 'allow' }, { name: 'a' }]);
        store.partly.set('"b"', 'hanging');
        expect((await get(app)).status).toBe(200);
    });

    it('does not blame the store when the process itself was too busy to ask it', async () => {
        const { app, store, log } = setUp({}, 200);
        store.mode = 'busy';
        expect((await get(app)).status).toBe(200);
        expect(log.Error).not.toHaveBeenCalled();
    });

    it('does not count a request that was refused when the store gets to it later', async () => {
        const { app, store } = setUp({ onStoreError: 'refuse' }, 20);
        store.mode = 'hanging';
        expect(await statuses(app, 3)).toEqual([503, 503, 503]);
        store.mode = 'up';
        store.release();
        await sleep(20);
        expect(await statuses(app, 3)).toEqual([200, 200, 429]);
    });

    it('does count one that was let through', async () => {
        const { app, store } = setUp({ onStoreError: 'allow' }, 20);
        store.mode = 'hanging';
        expect(await statuses(app, 1)).toEqual([200]);
        store.mode = 'up';
        store.release();
        await sleep(20);
        expect(await statuses(app, 2)).toEqual([200, 429]);
    });

    it.each([
        ['takes a late count back while its window lasts', 60_000, 1],
        ['takes nothing back when that window may be over', 50, 0],
    ])('%s', async (_what, timeLeft, times) => {
        const { app, store } = setUp({}, 20);
        const decrement = jest.spyOn(store, 'decrement').mockImplementation(() => {});
        let answer = () => {};
        jest.spyOn(store, 'increment').mockImplementation(async () => {
            // Counted at once, but the answer takes long. It says how much time was left at the count.
            await new Promise<void>((resolve) => (answer = resolve));
            return { totalHits: 1, resetTime: new Date(Date.now() + timeLeft) };
        });
        expect((await get(app)).status).toBe(503);
        await sleep(100);
        answer();
        await sleep(0);
        expect(decrement).toHaveBeenCalledTimes(times);
    });

    it('lets only a few requests at a time wait for a store that is down', async () => {
        stopClock();
        const { app, store } = setUp({ onStoreError: 'allow', max: 100 });
        const server = app.listen(0);
        try {
            store.mode = 'down';
            await get(server); // finds out
            store.mode = 'hanging';
            const first = await crowd(server, store, 20);
            expect(first.answers).toEqual(Array(15).fill(200)); // Five are waiting.
            store.release();
            await first.all;

            // It has answered, so all requests ask it again.
            const second = await crowd(server, store, 20);
            expect(second.answers).toEqual([]);
            store.release();
            await second.all;
            expect(second.answers).toEqual(Array(20).fill(200));
        } finally {
            store.release();
            server.close();
        }
    });

    it('goes on limiting the clients that a partly failing store can count', async () => {
        stopClock();
        const { app, store, log } = setUp({ onStoreError: 'allow', max: 3 }, 300);
        const server = app.listen(0);
        try {
            store.partly.set('ip:10.', 'hanging'); // like one node of a cluster
            const seen: number[] = [];
            for (let round = 1; round <= 3; round++) {
                const unlucky = await crowd(server, store, 10);
                expect(unlucky.answers).toEqual([]);
                for (let i = 0; i < 3; i++) {
                    seen.push((await get(server)).status);
                    await jest.advanceTimersByTimeAsync(100);
                }
                await unlucky.all;
                expect(unlucky.answers).toEqual(Array(10).fill(200));
            }
            expect(seen).toEqual([200, 200, 200, 429, 429, 429, 429, 429, 429]);
            // It has answered all the time, so it cannot be "back".
            expect(log.Error).toHaveBeenCalledTimes(1);
            expect(log.Info).not.toHaveBeenCalled();
        } finally {
            store.release();
            server.close();
        }
    });

    it('goes on limiting them also after a while in which only the others have asked', async () => {
        stopClock();
        const { app, store } = setUp({ max: 3 }, 300);
        const server = app.listen(0);
        try {
            store.partly.set('ip:10.', 'hanging');
            const first = await crowd(server, store, 10);
            await jest.advanceTimersByTimeAsync(300);
            await first.all;

            // They come back at once, and as many of them wait as may.
            const second = await crowd(server, store, 10);
            expect(second.answers).toEqual(Array(5).fill(503));
            expect(await statuses(server, 5)).toEqual([200, 200, 200, 429, 429]);
            await jest.advanceTimersByTimeAsync(300);
            await second.all;
            expect(second.answers).toEqual(Array(10).fill(503));
        } finally {
            store.release();
            server.close();
        }
    });

    it('logs the beginning and the end of an outage, not every request', async () => {
        const { app, store, log } = setUp();
        store.mode = 'down';
        await statuses(app, 10);
        expect(log.Error).toHaveBeenCalledTimes(1);
        expect(log.Error.mock.calls[0][0]).toMatch(/ECONNREFUSED.*onStoreError/);
        expect(log.Info).not.toHaveBeenCalled();

        store.mode = 'up';
        await statuses(app, 2);
        expect(log.Info).toHaveBeenCalledTimes(1);
        expect(log.Info.mock.calls[0][0]).toContain('answers again');
    });
});

describe('StoreGuard', () => {
    beforeEach(() => {
        // An immediate runs when Node has read what has arrived, which no fake clock decides.
        jest.useFakeTimers({ doNotFake: ['setImmediate'] });
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'info').mockImplementation(() => {});
    });
    const pass = async (ms: number) => {
        await jest.advanceTimersByTimeAsync(ms);
        await new Promise((resolve) => setImmediate(resolve));
    };
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });
    const never = () => new Promise<never>(() => {});

    it.each([1_000, 20])('waits %d ms, neither more nor less', async (timeoutMs) => {
        const guard = new StoreGuard(timeoutMs, new Log(), {});
        const failed = jest.fn();
        guard.run('key', never).catch(failed);
        await pass(timeoutMs - 1);
        expect(failed).not.toHaveBeenCalled();
        await pass(1);
        expect(failed).toHaveBeenCalledWith(expect.any(StoreUnavailable));
    });

    it('leaves no timer behind when the store has answered', async () => {
        const guard = new StoreGuard(1_000, new Log(), {});
        await guard.run('key', () => 'answer');
        expect(jest.getTimerCount()).toBe(0);
    });

    it('reads the answers that have arrived before it gives up', async () => {
        const guard = new StoreGuard(1_000, new Log(), {});
        let answer = (_value: string) => {};
        const result = guard.run('key', () => new Promise<string>((resolve) => (answer = resolve)));
        await Promise.resolve();
        // The process was busy until its timers were overdue. Node runs them before it reads from sockets.
        jest.advanceTimersByTime(1_000);
        await Promise.resolve();
        answer('answer');
        await expect(result).resolves.toBe('answer');
    });

    it.each([
        ['is down when it has answered nobody for that long', 1_000, false],
        ['is not down when it has answered somebody meanwhile', 999, true],
    ])('a store that fails %s', async (_what, ago, asked) => {
        const guard = new StoreGuard(1_000, new Log(), {});
        const failed = jest.fn();
        const tenThatFail = () => {
            for (let i = 0; i < 10; i++) guard.run('key', never).catch(failed);
        };
        tenThatFail();
        await pass(1_000 - ago);
        await guard.run('key', () => 'answer');
        await pass(ago);
        expect(failed).toHaveBeenCalledTimes(10);

        tenThatFail();
        const command = jest.fn();
        await guard.run('key', command).catch(() => {});
        expect(command).toHaveBeenCalledTimes(asked ? 1 : 0);
    });

    describe('while the store is down', () => {
        /** Goes down, after it has failed for all these keys. */
        const setUp = async (failed: string[]) => {
            const guard = new StoreGuard(1_000, new Log(), {});
            for (const key of failed) guard.run(key, never).catch(() => {});
            await pass(1_000);
            /** Tells which of the requests get to ask the store. None of them gets an answer. */
            const ask = async (...keys: string[]) => {
                const asked: string[] = [];
                for (const key of keys) guard.run(key, async () => (asked.push(key), never())).catch(() => {});
                await pass(0);
                return asked;
            };
            return { guard, ask };
        };

        it('lets five requests ask, and five for keys it has failed for before, one for each', async () => {
            const { ask } = await setUp(['a', 'b', 'c', 'd', 'e', 'f']);
            expect(await ask('a', 'a', 'b', 'c', 'd', 'e', 'f')).toEqual(['a', 'b', 'c', 'd', 'e']);
            expect(await ask('v', 'v', 'w', 'x', 'y', 'z')).toEqual(['v', 'v', 'w', 'x', 'y']);
            // Those have failed now as well, and all places are free again.
            await pass(1_000);
            expect(await ask('v', 'v', 'z', 'z')).toEqual(['v', 'z', 'z']);
        });

        it('tells whether a request has waited, so that it does not wait again elsewhere', async () => {
            const { guard } = await setUp(['a']);
            const first = guard.run('a', never).catch((error) => error);
            const second = guard.run('a', never).catch((error) => error);
            await expect(second).resolves.toMatchObject({ waited: false });
            await pass(1_000);
            await expect(first).resolves.toMatchObject({ waited: true });
        });

        it('forgets about a failure when the key gets an answer', async () => {
            const { guard, ask } = await setUp(['a']);
            await guard.run('a', () => 'answer');
            guard.run('b', never).catch(() => {});
            await pass(1_000);
            expect(await ask('a', 'a', 'b', 'b')).toEqual(['a', 'a', 'b']);
        });

        it('remembers a hundred failed keys, not all there are', async () => {
            const keys = Array.from({ length: 100 }, (_, i) => `key ${i}`);
            expect(await (await setUp(keys)).ask('key 0', 'key 0')).toEqual(['key 0']);
            expect(await (await setUp([...keys, 'another'])).ask('key 0', 'key 0')).toEqual(['key 0', 'key 0']);
        });
    });

    it('logs that the store is back only when it has logged that it failed', async () => {
        const lines: string[] = [];
        const log = new Log();
        log.use({ Info: () => lines.push('back'), Warn: () => {}, Error: () => lines.push('failed') });
        const guard = new StoreGuard(1_000, log, {});
        const outage = async (seconds: number) => {
            for (let i = 0; i < seconds; i++) {
                guard.run('key', never).catch(() => {});
                await pass(1_000);
            }
            await guard.run('key', () => 'answer');
            return lines.splice(0);
        };
        expect(await outage(3)).toEqual(['failed', 'back']);
        // A store that keeps going down does not fill the log, but a long outage does not go unnoticed.
        expect(await outage(3)).toEqual([]);
        expect(await outage(40)).toEqual(['failed', 'back']);
    });
});

describe('a custom store', () => {
    const options = { max: 5, windowMs: 60_000, onStoreError: 'refuse' } as const;
    const app = (limits: ReturnType<typeof rateLimit>, ...names: Array<[string, number?]>) => {
        const app = createApp(EXPRESS_MAJORS[1]![1]);
        for (const [name, windowMs] of names) {
            app.get(`/${name}`, limits.middleware({ ...options, ...(windowMs && { windowMs }), name }), answerTrace);
        }
        app.use((error: Error, _req: any, res: any, _next: any) => res.status(500).json({ error: error.message }));
        return app;
    };

    it('learns its window, and receives keys that name the counter', async () => {
        const store = { init: jest.fn(), increment: jest.fn(async () => ({ totalHits: 1, resetTime: undefined })) };
        const factory = jest.fn(() => store as unknown as Store);
        const server = app(rateLimit({ store: factory }), ['mail'], ['sms']);
        await request(server).get('/mail').set('x-test-ip', '203.0.113.1');
        await request(server).get('/sms').set('x-test-ip', '203.0.113.1');
        expect(factory.mock.calls).toEqual([
            [{ name: 'mail', windowMs: 60_000 }],
            [{ name: 'sms', windowMs: 60_000 }],
        ]);
        expect(store.init).toHaveBeenCalledTimes(1);
        expect(store.init).toHaveBeenCalledWith(expect.objectContaining({ windowMs: 60_000 }));
        expect(store.increment.mock.calls).toEqual([
            ['60000:name:"mail":ip:203.0.113.1'],
            ['60000:name:"sms":ip:203.0.113.1'],
        ]);
    });

    it.each([
        ['rejects', () => Promise.reject(new Error('not yet'))],
        [
            'throws',
            () => {
                throw new Error('not yet');
            },
        ],
    ])('survives an init() that %s', async (_how, init) => {
        const store = { init, increment: async () => ({ totalHits: 1, resetTime: undefined }) };
        const server = app(rateLimit({ store: () => store as unknown as Store }), ['x']);
        expect((await request(server).get('/x')).status).toBe(200);
    });

    it('may not be one object for two window lengths', async () => {
        const store = { increment: async () => ({ totalHits: 1, resetTime: undefined }) };
        const server = app(rateLimit({ store: () => store as unknown as Store }), ['a'], ['b', 1_000]);
        expect((await request(server).get('/a')).status).toBe(200);
        const { status, body } = await request(server).get('/b');
        expect(status).toBe(500);
        expect(body.error).toContain('Return a new store for each call');
    });

    it('must be a store', async () => {
        const server = app(rateLimit({ store: () => ({}) as Store }), ['x']);
        const { status, body } = await request(server).get('/x');
        expect(status).toBe(500);
        expect(body.error).toContain('returned no express-rate-limit store');
    });
});
