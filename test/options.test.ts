import { rateLimit, type RateLimitOptions } from '../src';

const middleware = (options: object, extension: object = {}) =>
    rateLimit(extension).middleware({ name: 'x', max: 5, windowMs: 60_000, ...options } as any);

describe('options', () => {
    it('accepts a complete limit', () => {
        const all: RateLimitOptions = {
            max: () => 5,
            windowMs: 1_000,
            key: () => 'a',
            skip: () => false,
            message: 'Slow down.',
            headers: 'draft-6',
            ipv6Subnet: 64,
            onStoreError: 'refuse',
        };
        expect(typeof middleware(all)).toBe('function');
    });

    it.each([
        [{ max: 0 }, '"max" must be an integer of at least 1'],
        [{ max: -1 }, '"max"'],
        [{ max: 2.5 }, '"max"'],
        [{ max: NaN }, '"max"'],
        [{ max: Infinity }, '"max"'],
        [{ max: '5' }, '"max" must be an integer of at least 1, or a function, got "5"'],
        [{ windowMs: 60 }, 'milliseconds, not seconds'],
        [{ windowMs: NaN }, '"windowMs"'],
        [{ windowMs: '60000' }, '"windowMs"'],
        [{ key: 'ip' }, '"key" must be a function'],
        [{ skip: true }, '"skip" must be a function'],
        [{ name: '' }, '"name" must be a non-empty string'],
        [{ name: 7 }, '"name"'],
        [{ message: { error: 'x' } }, '"message"'],
        [{ headers: true }, '"headers"'],
        [{ headers: 'draft-9' }, '"headers"'],
        [{ ipv6Subnet: 0 }, '"ipv6Subnet"'],
        [{ ipv6Subnet: 128 }, '"ipv6Subnet"'],
        [{ onStoreError: 'ignore' }, '"onStoreError"'],
        [{ windowMS: 5_000 }, 'unknown option "windowMS"'],
        [{ limit: 5 }, 'unknown option "limit"'],
        [{ constructor: 1 }, 'unknown option "constructor"'],
    ])('refuses %p', (options, message) => {
        expect(() => middleware(options)).toThrow(message);
    });

    it('asks for max and windowMs when neither the limit nor the defaults have them', () => {
        expect(() => middleware({ max: undefined })).toThrow('"max" is missing');
        expect(() => middleware({ windowMs: undefined })).toThrow('"windowMs" is missing');
        expect(() => middleware({ max: undefined }, { defaults: { max: 3 } })).not.toThrow();
    });

    it('refuses limits that are not objects', () => {
        for (const options of [undefined, null, 5, 'x', [], () => ({})]) {
            expect(() => rateLimit().middleware(options as any)).toThrow('must be an object');
        }
    });

    it('checks the defaults when the extension is created', () => {
        expect(() => rateLimit({ defaults: { max: 0 } })).toThrow('defaults: "max"');
        expect(() => rateLimit({ defaults: { name: 'all' } as any })).toThrow('every limit share one counter');
        expect(() => rateLimit({ defaults: 5 as any })).toThrow('must be an object');
    });

    it('explains where limits go when they are passed to rateLimit() itself', () => {
        expect(() => rateLimit({ max: 5, windowMs: 60_000 } as any)).toThrow('go in "defaults"');
    });

    // From 2 ** 31 on, a timer fires after 1 ms, and the store would always count as down.
    it.each([0, -1, 1.5, NaN, '100', 60_001, 2 ** 31])('refuses storeTimeoutMs: %p', (storeTimeoutMs) => {
        expect(() => rateLimit({ storeTimeoutMs: storeTimeoutMs as number })).toThrow('storeTimeoutMs');
        expect(() => rateLimit({ storeTimeoutMs: 60_000 })).not.toThrow();
    });

    it('requires a decision about store failures for every store that can fail', () => {
        const store = () => ({ increment: async () => ({ totalHits: 1, resetTime: undefined }) }) as any;
        expect(() => middleware({}, { store })).toThrow('"onStoreError" is missing');
        expect(() => middleware({ onStoreError: 'allow' }, { store })).not.toThrow();
        expect(() => middleware({}, { store, defaults: { onStoreError: 'refuse' } })).not.toThrow();
    });

    it('requires a name for a middleware', () => {
        expect(() => rateLimit().middleware({ max: 5, windowMs: 60_000 } as any)).toThrow('"name" is required');
    });

    it('refuses one name for two different limits, in middleware and routes alike', () => {
        const limits = rateLimit();
        limits.middleware({ name: 'api', max: 5, windowMs: 60_000 });
        expect(() => limits.middleware({ name: 'api', max: 5, windowMs: 60_000 })).not.toThrow();
        expect(() => limits.middleware({ name: 'api', max: 6, windowMs: 60_000 })).toThrow('"api" already belongs');
        expect(() => limits.middleware({ name: 'api', max: 5, windowMs: 1_000 })).toThrow('"api" already belongs');
        expect(() => limits.middleware({ name: 'api', max: () => 5, windowMs: 60_000 })).toThrow('"api" already');
        expect(() =>
            limits.routerMethods!['RATE_LIMIT']!({} as any, { name: 'api', max: 9, windowMs: 60_000 }, () => {}),
        ).toThrow('"api" already belongs');
    });

    it('refuses a store that is not one', () => {
        for (const store of [{}, { increment: () => {} }, 'redis', null]) {
            expect(() => rateLimit({ store: store as any })).toThrow('"store" must be');
        }
    });
});
