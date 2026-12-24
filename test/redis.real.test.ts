import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import { Redis } from 'ioredis';
import { createClient } from 'redis';
import request from 'supertest';
import { rateLimit, redisStore, type RateLimitOptions } from '../src';
import { until } from './support/clock';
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
            // Short where Redis goes away, or else long enough for a busy computer.
            storeTimeoutMs: address === url ? 10_000 : 2_000,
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
    /** Waits until Redis counts, which shows when a client that no test looks at is refused. */
    const untilLimited = (app: Express) => until(async () => (await statuses(app, 1, '203.0.113.2'))[0] === 429);

    /** Where the count of the client is kept that `statuses` asks as. */
    const keyOfClient = () => `${prefix}60000:name:"test":ip:203.0.113.1`;

    it('limits, and leaves nothing behind that does not expire', async () => {
        const { app, command } = startProcess();
        expect(await statuses(app, 4)).toEqual([200, 200, 429, 429]);
        expect(await command('KEYS', `${prefix}*`)).toEqual([keyOfClient()]);
        const left = Number(await command('PTTL', keyOfClient()));
        expect(left).toBeGreaterThan(30_000);
        expect(left).toBeLessThanOrEqual(60_000);
        expect(log.Error).not.toHaveBeenCalled();
    });

    it('starts a new window when the old one is over, no matter how many requests came', async () => {
        const { app, command } = startProcess({ max: 1 });
        expect(await statuses(app, 2)).toEqual([200, 429]);

        // As if half of the window were over. Refused requests do not extend it.
        await command('PEXPIRE', keyOfClient(), '30000');
        const { headers } = await request(app).get('/').set('x-test-ip', '203.0.113.1');
        expect(Number(headers['retry-after'])).toBeLessThanOrEqual(30);
        expect(await statuses(app, 2)).toEqual([429, 429]);
        expect(Number(await command('PTTL', keyOfClient()))).toBeLessThanOrEqual(30_000);

        await command('PEXPIRE', keyOfClient(), '1');
        await until(async () => (await command('EXISTS', keyOfClient())) === 0);
        expect(await statuses(app, 2)).toEqual([200, 429]);
        expect(Number(await command('PTTL', keyOfClient()))).toBeGreaterThan(30_000);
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
            await untilLimited(app);
            expect(await statuses(app, 1)).toEqual([200]);

            await proxy.down();
            expect(await statuses(app, 1)).toEqual([503]);
            const start = performance.now();
            expect(await statuses(app, 20)).toEqual(Array(20).fill(503));
            // Waiting for the timeout each time would take 40 seconds.
            expect(performance.now() - start).toBeLessThan(20_000);

            await proxy.up();
            await untilLimited(app);
            // Redis kept the count, so the limit is where it was.
            expect(await statuses(app, 3)).toEqual([200, 200, 429]);
            expect(log.Error.mock.calls.length).toBeLessThanOrEqual(2);
        });

        it('lets requests through when told to, and limits again once it is back', async () => {
            const { app } = startProcess({ max: 1, onStoreError: 'allow' }, viaProxy);
            await untilLimited(app);
            expect(await statuses(app, 2)).toEqual([200, 429]);
            await proxy.down();
            expect(await statuses(app, 5)).toEqual([200, 200, 200, 200, 200]);
            await proxy.up();
            await until(async () => (await statuses(app, 1))[0] === 429);
        });

        it('does not wait for a Redis that stopped answering', async () => {
            const { app } = startProcess({}, viaProxy);
            await untilLimited(app);
            proxy.hold(true);
            expect(await statuses(app, 1)).toEqual([503]);
            expect(log.Error.mock.calls[0]![0]).toContain('no answer within 2000 ms');
            proxy.hold(false);
            await untilLimited(app);
        });

        it.each(['lasts', 'breaks'])('charges nobody it refused before Redis saw the request, if the connection %s', async (end) => {
            const { app, command } = startProcess({ max: 2 }, viaProxy);
            await untilLimited(app);
            expect(await statuses(app, 1)).toEqual([200]);
            proxy.hold(true);
            const others = ['203.0.113.3', '203.0.113.4'];
            const refused = ['203.0.113.1', ...others].map((ip) => statuses(app, 1, ip));
            expect(await Promise.all(refused)).toEqual([[503], [503], [503]]);
            if (end === 'breaks') await proxy.down();
            proxy.hold(false);
            if (end === 'breaks') await proxy.up();

            // Redis now gets to see what the client library has kept. That comes before this request.
            await untilLimited(app);
            expect(await statuses(app, 2)).toEqual([200, 429]);
            for (const ip of others) expect(await statuses(app, 3, ip)).toEqual([200, 200, 429]);
            for (const key of await command('KEYS', `${prefix}*`)) {
                expect(Number(await command('PTTL', key))).toBeGreaterThan(0);
            }
        });

        it('starts without Redis and begins to limit when it appears', async () => {
            await proxy.down();
            const { app } = startProcess({ max: 2 }, viaProxy);
            expect(await statuses(app, 2)).toEqual([503, 503]);
            await proxy.up();
            await untilLimited(app);
            expect(await statuses(app, 3)).toEqual([200, 200, 429]);
        });
    });
});
