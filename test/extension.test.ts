import { rateLimit, redisStore } from '../src';
import { stopClock } from './support/clock';
import { FakeIoRedis, FakeNodeRedis, FakeRedisServer } from './support/fakeRedis';

/** More than the fake client needs to connect. */
const settle = () => jest.advanceTimersByTimeAsync(20);
const newLog = () => ({ Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() });

describe('the extension object', () => {
    beforeEach(stopClock);
    afterEach(() => jest.useRealTimers());

    it('has the shape the framework accepts', () => {
        const extension = rateLimit();
        expect(extension.name).toBe('@expressjs-kusto/rate-limit');
        expect(Object.keys(extension.routerMethods!)).toEqual(['RATE_LIMIT']);
        for (const hook of ['onInit', 'onBuild'] as const) expect(typeof extension[hook]).toBe('function');
    });

    it('needs no options', () => {
        expect(() => rateLimit()).not.toThrow();
        expect(() => rateLimit({})).not.toThrow();
    });

    describe('onInit', () => {
        const start = (server: FakeRedisServer) => {
            const log = newLog();
            const client = new FakeNodeRedis(server);
            const extension = rateLimit({ store: redisStore({ prefix: 'a:', client }) });
            const result = extension.onInit!({ log } as any);
            return { log, client, result };
        };

        it('connects to Redis without holding up the boot', async () => {
            const { client, log, result } = start(new FakeRedisServer());
            expect(result).toBeUndefined();
            await settle();
            expect(client.isReady).toBe(true);
            expect(log.Warn).not.toHaveBeenCalled();
        });

        it('warns when Redis is not reachable, and does not fail the boot', async () => {
            const server = new FakeRedisServer();
            server.up = false;
            const { log } = start(server);
            await settle();
            expect(log.Warn).toHaveBeenCalledTimes(1);
            expect(log.Warn.mock.calls[0][0]).toMatch(/not reachable: ECONNREFUSED/);
        });

        it('warns after 10 seconds without an answer, but does not keep the process alive to do so', async () => {
            const timers = jest.spyOn(globalThis, 'setTimeout');
            try {
                for (const answers of [true, false]) {
                    const server = new FakeRedisServer();
                    let fail = (_error: Error) => {};
                    if (!answers) server.held = new Promise((_resolve, reject) => (fail = reject));
                    const log = newLog();
                    const store = redisStore({ prefix: 'a:', client: new FakeIoRedis(server) });
                    timers.mockClear();
                    rateLimit({ store }).onInit!({ log } as any);
                    expect(timers.mock.results.map(({ value }) => value.hasRef())).toEqual([false]);
                    await jest.advanceTimersByTimeAsync(9_999);
                    expect(log.Warn).not.toHaveBeenCalled();
                    await jest.advanceTimersByTimeAsync(1);
                    expect(log.Warn).toHaveBeenCalledTimes(answers ? 0 : 1);
                    if (!answers) expect(log.Warn.mock.calls[0][0]).toContain('no answer within 10 s');

                    // Clients give up after about 10 seconds, too. That is no news.
                    fail(new Error('connect ETIMEDOUT'));
                    await jest.advanceTimersByTimeAsync(1);
                    expect(log.Warn).toHaveBeenCalledTimes(answers ? 0 : 1);
                }
            } finally {
                timers.mockRestore();
            }
        });

        it('has nothing to do for the memory store', () => {
            const log = newLog();
            rateLimit().onInit!({ log } as any);
            expect(log.Warn).not.toHaveBeenCalled();
        });
    });

    describe('onBuild', () => {
        const build = (extension: ReturnType<typeof rateLimit>) => {
            const log = newLog();
            void extension.onBuild!({ log } as any);
            return log.Warn.mock.calls.map(([message]) => message as string);
        };

        it('warns about a client that would keep the build from ending', async () => {
            const ioredis = new FakeIoRedis(new FakeRedisServer());
            ioredis.status = 'connecting';
            expect(build(rateLimit({ store: redisStore({ prefix: 'a:', client: ioredis }) }))[0]).toContain('lazyConnect');

            const nodeRedis = new FakeNodeRedis(new FakeRedisServer());
            void nodeRedis.connect();
            await settle();
            expect(build(rateLimit({ store: redisStore({ prefix: 'a:', client: nodeRedis }) }))).toHaveLength(1);
        });

        it('is silent otherwise, and connects nothing', async () => {
            const client = new FakeNodeRedis(new FakeRedisServer());
            expect(build(rateLimit({ store: redisStore({ prefix: 'a:', client }) }))).toEqual([]);
            expect(build(rateLimit({ store: redisStore({ prefix: 'a:', sendCommand: async () => 'x' }) }))).toEqual([]);
            expect(build(rateLimit())).toEqual([]);
            await settle();
            expect(client.connects).toBe(0);
        });
    });
});
