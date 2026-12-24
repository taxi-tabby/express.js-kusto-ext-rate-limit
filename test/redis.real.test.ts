import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import { Redis } from 'ioredis';
import { createClient } from 'redis';
import request from 'supertest';
import { rateLimit, redisStore, type RateLimitOptions } from '../src';
import { answerTrace, createApp } from './support/express';
import { TcpProxy } from './support/tcpProxy';

/**
 * Runs only when REDIS_URL points to a Redis that may be played with (it gets a SCRIPT FLUSH):
 *
 *   docker run --rm -p 6379:6379 redis:7      REDIS_URL=redis://127.0.0.1:6379 npm test
 */
const url = process.env['REDIS_URL'];
const withRedis = url === undefined ? describe.skip : describe;

interface TestClient {
    client: any;
    command(...args: string[]): Promise<any>;
    close(): void;
}

const LIBRARIES: Record<string, (url: string) => TestClient> = {
    ioredis: (url) => {
        const client = new Redis(url, { lazyConnect: true });
        return { client, command: (name, ...args) => client.call(name, ...args), close: () => client.disconnect() };
    },
    redis: (url) => {
        const client = createClient({ url });
        return { client, command: (...args) => client.sendCommand(args), close: () => client.destroy() };
    },
};

withRedis.each(Object.entries(LIBRARIES))('a real Redis through %s', (_name, connect) => {
    const open: TestClient[] = [];
    let prefix = '';
    let log = { Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() };

    beforeEach(() => {
        prefix = `kusto-test:${randomUUID()}:`;
        log = { Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() };
    });
    afterEach(() => {
        for (const client of open.splice(0)) client.close();
    });

    /** What one server process would have: its own client, extension and application. */
    const startProcess = (options: RateLimitOptions = {}, address = url!) => {
        const connection = connect(address);
        open.push(connection);
        const store = redisStore({ client: connection.client, prefix });
        const limits = rateLimit({
            store,
            defaults: { max: 2, windowMs: 60_000, onStoreError: 'refuse', ...options },
            storeTimeoutMs: 500,
        });
        limits.onInit!({ log } as any);
        const app = createApp(express);
        app.get('/', limits.middleware({ name: 'test' }), answerTrace);
        return { app, store, command: connection.command };
    };
    const statuses = async (app: Express, times: number, ip = '203.0.113.1') => {
        const seen: number[] = [];
        for (let i = 0; i < times; i++) seen.push((await request(app).get('/').set('x-test-ip', ip)).status);
        return seen;
    };
    const until = async (condition: () => Promise<boolean>) => {
        for (const start = Date.now(); Date.now() - start < 15_000; ) {
            if (await condition()) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('gave up waiting');
    };

    it('limits, and leaves nothing behind that does not expire', async () => {
        const { app, command } = startProcess();
        expect(await statuses(app, 4)).toEqual([200, 200, 429, 429]);
        const key = `${prefix}60000:name:"test":ip:203.0.113.1`;
        expect(await command('KEYS', `${prefix}*`)).toEqual([key]);
        const left = Number(await command('PTTL', key));
        expect(left).toBeGreaterThan(30_000);
        expect(left).toBeLessThanOrEqual(60_000);
        expect(log.Error).not.toHaveBeenCalled();
    });

    it('starts a new window when the old one is over, no matter how many requests came', async () => {
        const { app } = startProcess({ max: 1, windowMs: 1_500 });
        const start = Date.now();
        expect(await statuses(app, 2)).toEqual([200, 429]);
        const { headers } = await request(app).get('/').set('x-test-ip', '203.0.113.1');
        expect(['1', '2']).toContain(headers['retry-after']);
        await until(async () => (await statuses(app, 1))[0] === 200);
        // Refused requests did not extend the window.
        expect(Date.now() - start).toBeGreaterThanOrEqual(1_400);
        expect(Date.now() - start).toBeLessThan(6_000);
    });

    it('lets exactly max requests through across processes, however they race', async () => {
        const processes = [startProcess({ max: 25 }), startProcess({ max: 25 }), startProcess({ max: 25 })];
        const servers = processes.map(({ app }) => app.listen(0));
        try {
            const answers = await Promise.all(
                Array.from({ length: 90 }, (_, i) =>
                    request(servers[i % 3]!).get('/').set('x-test-ip', '203.0.113.1'),
                ),
            );
            expect(answers.filter(({ status }) => status === 200)).toHaveLength(25);
            expect(answers.filter(({ status }) => status === 429)).toHaveLength(65);
        } finally {
            for (const server of servers) server.close();
        }
    });

    it('leaves nothing behind when it takes back a count whose window has ended', async () => {
        const { app, command, store } = startProcess();
        expect(await statuses(app, 1)).toEqual([200]);
        const counter = store.open({ name: 'x', windowMs: 60_000 });
        await counter.increment('there');
        await counter.increment('there');
        await counter.decrement!('there');
        await counter.decrement!('gone');
        expect(await command('GET', `${prefix}there`)).toBe('1');
        expect(await command('EXISTS', `${prefix}gone`)).toBe(0);
    });

    it('carries on after Redis has lost its scripts, e.g. in a restart', async () => {
        const { app, command } = startProcess();
        expect(await statuses(app, 1)).toEqual([200]);
        await command('SCRIPT', 'FLUSH');
        expect(await statuses(app, 2)).toEqual([200, 429]);
        expect(log.Error).not.toHaveBeenCalled();
    });

    describe('when Redis goes away', () => {
        const { hostname, port } = new URL(url ?? 'redis://127.0.0.1:6379');
        let proxy: TcpProxy;
        let viaProxy = '';

        beforeEach(async () => {
            proxy = new TcpProxy(hostname, Number(port || 6379));
            await proxy.up();
            const address = new URL(url!);
            address.hostname = '127.0.0.1';
            address.port = String(proxy.port);
            viaProxy = address.toString();
        });
        afterEach(async () => {
            proxy.hold(false);
            await proxy.down();
        });

        it('refuses quickly, keeps running, and limits again once it is back', async () => {
            const { app } = startProcess({ max: 3 }, viaProxy);
            expect(await statuses(app, 1)).toEqual([200]);

            await proxy.down();
            expect(await statuses(app, 1)).toEqual([503]);
            const start = performance.now();
            expect(await statuses(app, 20)).toEqual(Array(20).fill(503));
            // Waiting for the timeout each time would take 10 seconds.
            expect(performance.now() - start).toBeLessThan(5_000);

            await proxy.up();
            await until(async () => (await statuses(app, 1))[0] !== 503);
            // Redis kept the count, so the limit is where it was.
            expect(await statuses(app, 2)).toEqual([200, 429]);
            expect(log.Error.mock.calls.length).toBeLessThanOrEqual(2);
        });

        it('lets requests through when told to, and limits again once it is back', async () => {
            const { app } = startProcess({ max: 1, onStoreError: 'allow' }, viaProxy);
            expect(await statuses(app, 2)).toEqual([200, 429]);
            await proxy.down();
            expect(await statuses(app, 5)).toEqual([200, 200, 200, 200, 200]);
            await proxy.up();
            await until(async () => (await statuses(app, 1))[0] === 429);
        });

        it('does not wait for a Redis that stopped answering', async () => {
            const { app } = startProcess({ max: 100 }, viaProxy);
            expect(await statuses(app, 1)).toEqual([200]);
            proxy.hold(true);
            expect(await statuses(app, 1)).toEqual([503]);
            expect(log.Error.mock.calls[0]![0]).toContain('no answer within 500 ms');
            proxy.hold(false);
            await until(async () => (await statuses(app, 1))[0] === 200);
        });

        it.each(['lasts', 'breaks'])('charges nobody it refused before Redis saw the request, if the connection %s', async (end) => {
            const { app, command } = startProcess({ max: 2 }, viaProxy);
            expect(await statuses(app, 1)).toEqual([200]);
            proxy.hold(true);
            expect(await statuses(app, 3)).toEqual([503, 503, 503]);
            if (end === 'breaks') await proxy.down();
            proxy.hold(false);
            if (end === 'breaks') await proxy.up();

            // Redis now gets to see what the client library has kept. That comes before this request.
            await until(async () => (await statuses(app, 1, '203.0.113.2'))[0] === 200);
            expect(await statuses(app, 2)).toEqual([200, 429]);
            for (const key of await command('KEYS', `${prefix}*`)) {
                expect(Number(await command('PTTL', key))).toBeGreaterThan(0);
            }
        });

        it('starts without Redis and begins to limit when it appears', async () => {
            await proxy.down();
            const { app } = startProcess({ max: 2 }, viaProxy);
            expect(await statuses(app, 2)).toEqual([503, 503]);
            await proxy.up();
            await until(async () => (await statuses(app, 1))[0] === 200);
            expect(await statuses(app, 2)).toEqual([200, 429]);
        });
    });
});
