import request from 'supertest';
import express from 'express';
import { Cluster } from 'ioredis';
import { createClient, createClientPool, createCluster, createSentinel } from 'redis';
import { rateLimit, redisStore, type RateLimitOptions } from '../src';
import { answerTrace, createApp } from './support/express';
import { FakeIoRedis, FakeNodeRedis, FakeRedisServer } from './support/fakeRedis';

const appWith = (store: ReturnType<typeof redisStore>, options: RateLimitOptions = {}, storeTimeoutMs = 1000) => {
    const log = { Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() };
    const limits = rateLimit({ store, defaults: { onStoreError: 'refuse' }, storeTimeoutMs });
    const app = createApp(express);
    app.get('/', limits.middleware({ name: 'x', max: 2, windowMs: 60_000, ...options }), answerTrace);
    return { app, limits, log };
};
const statuses = async (app: any, times: number) => {
    const seen: number[] = [];
    for (let i = 0; i < times; i++) seen.push((await request(app).get('/').set('x-test-ip', '203.0.113.1')).status);
    return seen;
};

describe('redisStore', () => {
    const clients: Array<[string, (server: FakeRedisServer) => any]> = [
        ['an ioredis client', (server) => ({ client: new FakeIoRedis(server) })],
        ['a redis client', (server) => ({ client: new FakeNodeRedis(server) })],
        ['a sendCommand function', (server) => ({ sendCommand: (...args: string[]) => server.run(args) })],
    ];

    it.each(clients)('counts through %s', async (_name, options) => {
        const server = new FakeRedisServer();
        const { app } = appWith(redisStore({ prefix: 'my-api:', ...options(server) }));
        expect(await statuses(app, 3)).toEqual([200, 200, 429]);
        expect([...server.hits.keys()]).toEqual(['my-api:60000:name:"x":ip:203.0.113.1']);
    });

    it.each(clients)('sends nothing before the first request, with %s', async (_name, options) => {
        const server = new FakeRedisServer();
        const { limits } = appWith(redisStore({ prefix: 'my-api:', ...options(server) }));
        limits.middleware({ name: 'y', max: 1, windowMs: 1_000 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(server.commands).toEqual([]);
    });

    it.each(clients)('takes back what Redis counts after the request was refused, with %s', async (_name, options) => {
        const server = new FakeRedisServer();
        const { app } = appWith(redisStore({ prefix: 'my-api:', ...options(server) }), {}, 20);
        let release = () => {};
        server.held = new Promise((resolve) => (release = resolve));
        const written = jest.spyOn(console, 'error').mockImplementation(() => {});
        expect(await statuses(app, 3)).toEqual([503, 503, 503]);
        written.mockRestore();
        release();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect([...server.hits.values()].map(({ count }) => count)).toEqual([0]);
        expect(await statuses(app, 3)).toEqual([200, 200, 429]);
    });

    it('shares counts between processes with the same prefix and separates other prefixes', async () => {
        const server = new FakeRedisServer();
        const process = (prefix: string) => appWith(redisStore({ prefix, client: new FakeIoRedis(server) })).app;
        const [first, second, other] = [process('a:'), process('a:'), process('b:')];
        expect(await statuses(first, 1)).toEqual([200]);
        expect(await statuses(second, 2)).toEqual([200, 429]);
        expect(await statuses(other, 2)).toEqual([200, 200]);
    });

    it('keeps limits apart whatever they and their clients are called', async () => {
        const { limits } = appWith(redisStore({ prefix: 'a:', client: new FakeIoRedis(new FakeRedisServer()) }));
        const app = createApp(express);
        for (const [path, name] of [['/a', 'a'], ['/b', 'a:key']] as const) {
            const key = (req: express.Request) => req.get('x-user') as string;
            app.get(path, limits.middleware({ name, key, max: 1, windowMs: 60_000 }), answerTrace);
        }
        expect((await request(app).get('/a').set('x-user', 'key:bob')).status).toBe(200);
        expect((await request(app).get('/b').set('x-user', 'bob')).status).toBe(200);
    });

    it('gives every limit its own window', async () => {
        const server = new FakeRedisServer();
        const { limits } = appWith(redisStore({ prefix: 'a:', client: new FakeIoRedis(server) }));
        const app = createApp(express);
        app.use(limits.middleware({ name: 'minute', max: 5, windowMs: 60_000 }));
        app.use(limits.middleware({ name: 'day', max: 5, windowMs: 86_400_000 }));
        for (const ip of ['203.0.113.1', '203.0.113.2']) await request(app).get('/').set('x-test-ip', ip);
        const minutes = [...server.hits.values()].map(({ expiresAt }) => Math.round((expiresAt - Date.now()) / 60_000));
        expect(minutes).toEqual([1, 1440, 1, 1440]);
    });

    it('loads its scripts once for limits that have the same window', async () => {
        const loaded = async (...names: string[]) => {
            const server = new FakeRedisServer();
            const { limits } = appWith(redisStore({ prefix: 'a:', client: new FakeIoRedis(server) }));
            const app = createApp(express);
            for (const name of names) app.use(limits.middleware({ name, max: 5, windowMs: 60_000 }));
            await statuses(app, 1);
            return server.commands.filter(([command]) => command === 'SCRIPT').length;
        };
        expect(await loaded('a', 'b', 'c')).toBe(await loaded('a'));
    });

    it('loads its scripts again when Redis has lost them', async () => {
        const server = new FakeRedisServer();
        const { app } = appWith(redisStore({ prefix: 'a:', client: new FakeIoRedis(server) }));
        expect(await statuses(app, 1)).toEqual([200]);
        server.flushScripts();
        expect(await statuses(app, 2)).toEqual([200, 429]);
    });

    it('starts working when Redis comes up after the application', async () => {
        for (const client of [FakeIoRedis, FakeNodeRedis]) {
            const server = new FakeRedisServer();
            server.up = false;
            const { app } = appWith(redisStore({ prefix: 'a:', client: new client(server) }));
            expect(await statuses(app, 2)).toEqual([503, 503]);
            server.up = true;
            expect(await statuses(app, 3)).toEqual([200, 200, 429]);
        }
    });

    it('does not count a request late that was answered while Redis was still connecting', async () => {
        const server = new FakeRedisServer();
        const client = new FakeIoRedis(server);
        let connected = () => {};
        jest.spyOn(client, 'connect').mockImplementation(async () => {
            client.status = 'connecting';
            await new Promise<void>((resolve) => (connected = resolve));
            client.status = 'ready';
            client.emit('ready');
        });
        const { app } = appWith(redisStore({ prefix: 'a:', client }), {}, 50);
        expect(await statuses(app, 3)).toEqual([503, 503, 503]);
        connected();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect([...server.hits]).toEqual([]);
        expect(await statuses(app, 3)).toEqual([200, 200, 429]);
    });

    it('connects a redis client once, also when requests arrive together', async () => {
        const client = new FakeNodeRedis(new FakeRedisServer());
        const { app } = appWith(redisStore({ prefix: 'a:', client }), { max: 100 });
        const server = app.listen(0);
        try {
            const answers = await Promise.all(Array.from({ length: 10 }, () => request(server).get('/')));
            expect(answers.map(({ status }) => status)).toEqual(Array(10).fill(200));
            expect(client.connects).toBe(1);
        } finally {
            server.close();
        }

        const another = new FakeNodeRedis(new FakeRedisServer());
        const store = redisStore({ prefix: 'a:', client: another });
        await Promise.all([store.connected!(), store.connected!()]);
        expect(another.connects).toBe(1);
    });

    it('connects a redis client itself when the attempt of the application has failed', async () => {
        const server = new FakeRedisServer();
        server.up = false;
        const client = new FakeNodeRedis(server);
        const attempt = client.connect();
        const { app, limits, log } = appWith(redisStore({ prefix: 'a:', client }), {}, 50);
        void limits.onInit!({ log } as any); // waits for that attempt
        await expect(attempt).rejects.toThrow('ECONNREFUSED');
        expect(await statuses(app, 1)).toEqual([503]);
        server.up = true;
        expect(await statuses(app, 3)).toEqual([200, 200, 429]);
    });

    it('waits for a client that is reconnecting, each time anew and with one listener for all', async () => {
        const client = new FakeNodeRedis(new FakeRedisServer());
        await client.connect();
        const store = redisStore({ prefix: 'a:', client });
        client.isReady = false;
        for (const time of ['first', 'second']) {
            const waited: string[] = [];
            const listeners = client.listenerCount('ready');
            const all = Array.from({ length: 20 }, () => store.connected!()!.then(() => waited.push(time)));
            expect(client.listenerCount('ready')).toBe(listeners + 1);
            await new Promise((resolve) => setTimeout(resolve, 5));
            expect(waited).toEqual([]);
            client.emit('ready');
            await Promise.all(all);
        }
    });

    it('uses a redis client that is connected already', async () => {
        const client = new FakeNodeRedis(new FakeRedisServer());
        await client.connect();
        expect(await statuses(appWith(redisStore({ prefix: 'a:', client })).app, 1)).toEqual([200]);
        expect(client.connects).toBe(1);
    });

    it('does not reopen a client that the application has closed', async () => {
        for (const Client of [FakeIoRedis, FakeNodeRedis]) {
            const client = new Client(new FakeRedisServer());
            const connect = jest.spyOn(client, 'connect');
            const { app } = appWith(redisStore({ prefix: 'a:', client }));
            expect(await statuses(app, 1)).toEqual([200]);
            client.close();
            expect(await statuses(app, 3)).toEqual([503, 503, 503]);
            expect(connect).toHaveBeenCalledTimes(1);
        }
    });

    it('does not reopen one that was closed before Redis was ever reachable', async () => {
        const client = createClient({ url: 'redis://127.0.0.1:1' });
        const connect = jest.spyOn(client, 'connect');
        const { app } = appWith(redisStore({ prefix: 'a:', client }), {}, 50);
        expect(await statuses(app, 1)).toEqual([503]);
        client.destroy();
        await expect(connect.mock.results[0]!.value).rejects.toThrow();
        expect(await statuses(app, 2)).toEqual([503, 503]);
        expect(client.isOpen).toBe(false);
    });

    it('waits for one that the application has closed and opened again', async () => {
        const client = new FakeNodeRedis(new FakeRedisServer());
        const store = redisStore({ prefix: 'a:', client });
        await client.connect();
        client.close();
        void client.connect();
        await Promise.resolve();
        await store.connected!();
        expect(client.isReady).toBe(true);
        expect(client.connects).toBe(2);
    });

    it('opens a redis client again that has given up', async () => {
        const client = new FakeNodeRedis(new FakeRedisServer());
        const { app } = appWith(redisStore({ prefix: 'a:', client }));
        expect(await statuses(app, 1)).toEqual([200]);
        client.isOpen = client.isReady = false; // as its reconnect strategy has decided
        expect(await statuses(app, 2)).toEqual([200, 429]);
        expect(client.connects).toBe(2);
    });

    it('neither waits for a client that is known to be reconnecting nor queues commands on it', async () => {
        const server = new FakeRedisServer();
        const client = new FakeIoRedis(server);
        const store = redisStore({ prefix: 'a:', client });
        const { app } = appWith(store, {}, 100);
        await statuses(app, 1);
        client.status = 'reconnecting';
        await statuses(app, 1); // finds out
        const wait = jest.spyOn(store, 'connected');
        const sent = server.commands.length;
        expect(await statuses(app, 5)).toEqual([503, 503, 503, 503, 503]);
        expect(wait).not.toHaveBeenCalled();
        expect(server.commands).toHaveLength(sent);
        client.status = 'ready';
        expect(await statuses(app, 2)).toEqual([200, 429]);
    });

    it('logs an outage also when it begins shortly after another one', async () => {
        const now = performance.now.bind(performance);
        let later = 0;
        const clock = jest.spyOn(performance, 'now').mockImplementation(() => now() + later);
        try {
            const client = new FakeIoRedis(new FakeRedisServer());
            const { app, limits, log } = appWith(redisStore({ prefix: 'a:', client }), { max: 100 }, 50);
            void limits.onInit!({ log } as any);
            const logged = async (status: string) => {
                client.status = status;
                await statuses(app, 2);
                return [log.Error, log.Info].map(({ mock }) => mock.calls.length);
            };
            expect(await logged('ready')).toEqual([0, 0]);
            expect(await logged('reconnecting')).toEqual([1, 0]);
            expect(await logged('ready')).toEqual([1, 1]);
            expect(await logged('reconnecting')).toEqual([1, 1]);
            later = 30_000;
            expect(await logged('reconnecting')).toEqual([2, 1]);
            expect(await logged('ready')).toEqual([2, 2]);
        } finally {
            clock.mockRestore();
        }
    });

    it("keeps the process alive when the client emits 'error', and logs it sparingly", () => {
        for (const client of [new FakeIoRedis(new FakeRedisServer()), new FakeNodeRedis(new FakeRedisServer())]) {
            const { limits, log } = appWith(redisStore({ prefix: 'a:', client }));
            const written = jest.spyOn(console, 'error').mockImplementation(() => {});
            try {
                for (let i = 0; i < 5; i++) client.emit('error', new Error('connect ECONNREFUSED'));
                expect(written).toHaveBeenCalledTimes(1);
                expect(written.mock.calls[0]![0]).toContain('Redis client: connect ECONNREFUSED');
            } finally {
                written.mockRestore();
            }
            void limits.onInit!({ log } as any);
        }
    });

    it.each([
        [{ client: new FakeIoRedis(new FakeRedisServer()) }, '"prefix" is required'],
        [{ client: new FakeIoRedis(new FakeRedisServer()), prefix: '' }, '"prefix" is required'],
        [{ prefix: 'a:' }, 'pass either "client"'],
        [{ prefix: 'a:', client: new FakeIoRedis(new FakeRedisServer()), sendCommand: () => {} }, 'pass either'],
        [{ prefix: 'a:', client: {} }, 'neither an ioredis nor a redis client'],
        [{ prefix: 'a:', client: null }, 'neither an ioredis nor a redis client'],
        [{ prefix: 'a:', client: Object.assign(new FakeIoRedis(new FakeRedisServer()), { isCluster: true }) }, 'cluster clients'],
        [{ prefix: 'a:', client: { nodeClient: () => {}, sendCommand: () => {}, isOpen: false } }, 'cluster clients'],
        [undefined, '"prefix" is required'],
    ])('refuses %#', (options, message) => {
        expect(() => redisStore(options as any)).toThrow(message);
    });

    // They look much like the plain clients, but take commands differently or never say they are ready.
    const url = 'redis://127.0.0.1:1';
    const node = { host: '127.0.0.1', port: 1 };
    it.each<[string, () => unknown, string]>([
        ['a cluster of ioredis', () => new Cluster([node], { lazyConnect: true }), 'sendCommandCluster'],
        ['a cluster of redis', () => createCluster({ rootNodes: [{ url }] }), 'sendCommandCluster'],
        ['a pool of redis', () => createClientPool({ url }), 'pass "sendCommand"'],
        ['a sentinel of redis', () => createSentinel({ name: 'm', sentinelRootNodes: [node] }), 'pass "sendCommand"'],
    ])('refuses %s at once and says what to do', (_name, create, message) => {
        expect(() => redisStore({ prefix: 'a:', client: create() as any })).toThrow(message);
    });
});
