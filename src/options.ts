import type { Request, Response } from 'express';

type Awaitable<T> = T | Promise<T>;

/** One limit. `max` and `windowMs` must be set here or in the extension's `defaults`. */
export interface RateLimitOptions {
    /**
     * Requests allowed per client in one window. A function may decide per request, e.g. by plan;
     * use `skip` for clients that should have no limit at all.
     */
    max?: number | ((req: Request, res: Response) => Awaitable<number>);
    /** Length of the window in **milliseconds** (at least 1000). */
    windowMs?: number;
    /**
     * Who is being counted. Default: the client address, `req.ip`. When this returns `undefined`,
     * `null` or an empty string (nobody is signed in), the client address is used.
     */
    key?: (req: Request, res: Response) => Awaitable<string | number | bigint | null | undefined>;
    /** Return `true` to let a request through without counting it. */
    skip?: (req: Request, res: Response) => Awaitable<boolean>;
    /**
     * Names the counter. Limits with the same name share it on purpose. Without a name every
     * registered route has its own.
     */
    name?: string;
    /** The `detail` text of the 429 answer. */
    message?: string;
    /** Which revision of the IETF `RateLimit` header draft to send. Default `'draft-8'`. */
    headers?: 'draft-8' | 'draft-7' | 'draft-6' | false;
    /**
     * IPv6 clients are counted per network of this prefix length, because one subscriber usually
     * owns a whole network. Default 56; `false` counts every single address.
     */
    ipv6Subnet?: number | false;
    /**
     * What happens while the store cannot answer: `'allow'` lets requests through unlimited,
     * `'refuse'` answers 503. Required for every store except the memory store.
     */
    onStoreError?: 'allow' | 'refuse';
}

/** Values used by every limit that does not set its own. */
export type RateLimitDefaults = Omit<RateLimitOptions, 'name'>;

/** A middleware is one counter wherever it is mounted, so it has to be named. */
export type RateLimitMiddlewareOptions = RateLimitOptions & { name: string };

export type ResolvedOptions = Required<Pick<RateLimitOptions, 'max' | 'windowMs' | 'message'>> &
    Required<Pick<RateLimitOptions, 'headers' | 'ipv6Subnet' | 'onStoreError'>> &
    Pick<RateLimitOptions, 'key' | 'skip' | 'name'>;

const isFunction = (value: unknown): boolean => typeof value === 'function';
const isText = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';
const isIntegerFrom = (value: unknown, least: number): boolean =>
    Number.isSafeInteger(value) && (value as number) >= least;

/** Every option, what it accepts, and how to say so. */
const RULES: Record<keyof RateLimitOptions, [accepts: (value: unknown) => boolean, expected: string]> = {
    max: [(v) => isFunction(v) || isIntegerFrom(v, 1), 'an integer of at least 1, or a function'],
    windowMs: [(v) => isIntegerFrom(v, 1000), 'an integer of at least 1000 (milliseconds, not seconds)'],
    key: [isFunction, 'a function'],
    skip: [isFunction, 'a function'],
    name: [isText, 'a non-empty string'],
    message: [isText, 'a non-empty string'],
    headers: [
        (v) => v === false || v === 'draft-6' || v === 'draft-7' || v === 'draft-8',
        "'draft-6', 'draft-7', 'draft-8' or false",
    ],
    ipv6Subnet: [
        (v) => v === false || (isIntegerFrom(v, 32) && (v as number) <= 64),
        'an integer from 32 to 64, or false',
    ],
    onStoreError: [(v) => v === 'allow' || v === 'refuse', "'allow' or 'refuse'"],
};

export function fail(where: string, problem: string): never {
    throw new Error(`[kusto-rate-limit] ${where}: ${problem}`);
}

/** Refuses anything that would otherwise turn into a missing or wrong limit. */
function check(where: string, options: unknown): RateLimitOptions {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
        fail(where, 'the options must be an object, e.g. { max: 10, windowMs: 60_000 }.');
    }
    const given: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(options)) {
        if (!Object.prototype.hasOwnProperty.call(RULES, name)) {
            fail(where, `unknown option "${name}". Known options: ${Object.keys(RULES).join(', ')}.`);
        }
        if (value === undefined) continue;
        const [accepts, expected] = RULES[name as keyof RateLimitOptions];
        if (!accepts(value)) fail(where, `"${name}" must be ${expected}, got ${describe(value)}.`);
        given[name] = value;
    }
    return given;
}

function describe(value: unknown): string {
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

export function checkDefaults(defaults: unknown): RateLimitDefaults {
    const given = check('defaults', defaults);
    if (given.name !== undefined) {
        fail('defaults', '"name" would make every limit share one counter; set it on the limits that should.');
    }
    return given;
}

export function resolveOptions(
    where: string,
    options: unknown,
    defaults: RateLimitDefaults,
    storeCanFail: boolean,
): ResolvedOptions {
    const merged = { ...defaults, ...check(where, options) };
    const { max, windowMs, onStoreError } = merged;
    if (max === undefined) fail(where, '"max" is missing here and in the defaults.');
    if (windowMs === undefined) fail(where, '"windowMs" is missing here and in the defaults.');
    if (storeCanFail && onStoreError === undefined) {
        fail(
            where,
            '"onStoreError" is missing here and in the defaults. Decide what happens while the store is ' +
                "down: 'allow' lets requests through unlimited, 'refuse' answers 503.",
        );
    }
    return {
        ...merged,
        max,
        windowMs,
        message: merged.message ?? 'Too many requests, please try again later.',
        headers: merged.headers ?? 'draft-8',
        ipv6Subnet: merged.ipv6Subnet ?? 56,
        onStoreError: onStoreError ?? 'refuse',
    };
}
