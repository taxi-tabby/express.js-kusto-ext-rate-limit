import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { memoryStore } from '../src';
import { Log } from '../src/log';

describe('memoryStore', () => {
    let clock = 1_000;
    beforeEach(() => {
        clock = 1_000;
        jest.spyOn(performance, 'now').mockImplementation(() => clock);
    });
    afterEach(() => jest.restoreAllMocks());

    const hits = async (counter: ReturnType<ReturnType<typeof memoryStore>['open']>, key: string) =>
        (await counter.increment(key)).totalHits;

    it('counts per key and starts over when the window ends', async () => {
        const counter = memoryStore().open({ windowMs: 1_000 });
        expect(await hits(counter, 'a')).toBe(1);
        expect(await hits(counter, 'a')).toBe(2);
        expect(await hits(counter, 'b')).toBe(1);

        clock += 999;
        expect(await hits(counter, 'a')).toBe(3);
        clock += 1;
        expect(await hits(counter, 'a')).toBe(1);
        expect(await hits(counter, 'a')).toBe(2);
    });

    it('does not move the end of a window when more requests arrive', async () => {
        const counter = memoryStore().open({ windowMs: 10_000 });
        await counter.increment('a');
        clock += 4_000;
        const { resetTime } = await counter.increment('a');
        const left = resetTime!.getTime() - Date.now();
        expect(left).toBeGreaterThan(5_900);
        expect(left).toBeLessThanOrEqual(6_000);
    });

    it('keeps the counters of different limits apart', async () => {
        const store = memoryStore();
        const first = store.open({ windowMs: 1_000 });
        const second = store.open({ windowMs: 1_000 });
        await first.increment('a');
        await first.increment('a');
        expect(await hits(second, 'a')).toBe(1);
    });

    it('never remembers more than maxKeys clients, whatever arrives', async () => {
        const store = memoryStore({ maxKeys: 50 });
        const counters = [1_000, 1_000, 60_000].map((windowMs) => store.open({ windowMs }));
        for (let i = 0; i < 2_000; i++) {
            await counters[i % 3]!.increment(`client-${i}`);
            clock += i % 7;
            expect(store.size).toBeLessThanOrEqual(50);
        }
    });

    it('keeps to maxKeys when a limit has forgotten all its clients in between', async () => {
        const store = memoryStore({ maxKeys: 1 });
        const counter = store.open({ windowMs: 1_000 });
        for (const key of ['a', 'b', 'c', 'd']) {
            await counter.increment(key);
            expect(store.size).toBe(1);
        }
    });

    it('lets go of expired clients as new requests come in', async () => {
        const store = memoryStore();
        const counter = store.open({ windowMs: 1_000 });
        for (let i = 0; i < 500; i++) await counter.increment(`old-${i}`);
        expect(store.size).toBe(500);

        clock += 1_000;
        for (let i = 0; i < 20; i++) await counter.increment(`new-${i}`);
        expect(store.size).toBe(20);
    });

    it('stays correct when expired clients come back faster than they are cleared away', async () => {
        const store = memoryStore();
        const counter = store.open({ windowMs: 1_000 });
        for (let i = 0; i < 500; i++) await counter.increment(`c-${i}`);
        clock += 1_000;
        // The last one first: it is still waiting in the list behind 499 others.
        expect(await hits(counter, 'c-499')).toBe(1);
        expect(await hits(counter, 'c-499')).toBe(2);
        for (let i = 0; i < 499; i++) expect(await hits(counter, `c-${i}`)).toBe(1);
        expect(await hits(counter, 'c-499')).toBe(3);
        expect(store.size).toBe(500);
    });

    it('makes a flood on one limit push out its own clients, not those of other limits', async () => {
        const store = memoryStore({ maxKeys: 100 });
        const login = store.open({ windowMs: 1_000 });
        const flooded = store.open({ windowMs: 86_400_000 });
        for (let i = 0; i < 5; i++) await login.increment('attacker');
        for (let i = 0; i < 1_000; i++) await flooded.increment(`random-${i}`);
        expect(await hits(login, 'attacker')).toBe(6);
        expect(store.size).toBe(100);
    });

    it('clears expired clients of idle limits before it forgets a live one', async () => {
        const store = memoryStore({ maxKeys: 10 });
        const idle = store.open({ windowMs: 1_000 });
        const busy = store.open({ windowMs: 60_000 });
        for (let i = 0; i < 9; i++) await idle.increment(`idle-${i}`);
        await busy.increment('regular');
        clock += 1_000;
        for (let i = 0; i < 9; i++) await busy.increment(`more-${i}`);
        expect(await hits(busy, 'regular')).toBe(2);
    });

    it('warns when it has to forget live clients, once for many', async () => {
        const warn = jest.fn();
        const log = new Log();
        log.use({ Info: jest.fn(), Warn: warn, Error: jest.fn() });
        const store = memoryStore({ maxKeys: 10 });
        store.useLog(log);
        const counter = store.open({ windowMs: 60_000 });
        for (let i = 0; i < 10; i++) await counter.increment(`c-${i}`);
        expect(warn).not.toHaveBeenCalled();
        for (let i = 0; i < 100; i++) await counter.increment(`d-${i}`);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('maxKeys');
    });

    it('remembers a key that was cut out of a long text without keeping the text', async () => {
        setFlagsFromString('--expose-gc');
        const collect = runInNewContext('gc') as () => void;
        const inUse = () => {
            collect();
            return process.memoryUsage().heapUsed;
        };
        const counter = memoryStore().open({ windowMs: 60_000 });
        const keyOf = (i: number) => `ip:${Buffer.alloc(16_000, `2001:db8::${1000 + i} junk `).toString().slice(0, 14)}`;
        const before = inUse();
        for (let i = 0; i < 1_000; i++) await counter.increment(keyOf(i));
        expect(inUse() - before).toBeLessThan(2_000_000); // the texts have 16 MB
        expect(await hits(counter, keyOf(0))).toBe(2);
    });

    it('finds every key again, whatever characters it has', async () => {
        const counter = memoryStore().open({ windowMs: 60_000 });
        for (const key of ['', 'key:', 'key:사용자', 'key:\u{1F600}', 'key:half \ud83d', 'key:\ufffd', 'key:\u0000']) {
            expect(await hits(counter, key)).toBe(1);
            expect(await hits(counter, key)).toBe(2);
        }
    });

    it.each([0, -1, 1.5, NaN, '10', null])('refuses maxKeys: %p', (maxKeys) => {
        expect(() => memoryStore({ maxKeys: maxKeys as number })).toThrow('maxKeys');
    });
});
