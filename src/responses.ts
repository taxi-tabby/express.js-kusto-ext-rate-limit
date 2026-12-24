import type { Request, Response } from 'express';

interface Refusal {
    status: number;
    code: string;
    title: string;
    detail: string;
    /** Whole seconds. */
    retryAfter?: number;
}

const UNITS: Array<[ms: number, unit: string]> = [
    [86_400_000, 'd'],
    [3_600_000, 'h'],
    [60_000, 'min'],
    [1_000, 's'],
    [1, 'ms'],
];

/**
 * Names a limit in the draft-8 headers, e.g. "10-in-1min". No name may appear twice in one answer
 * (section 2.1 in revision 12 of the draft), and two limits on one route may have the same numbers.
 */
export function policyName(res: Response, limit: number, windowMs: number): string {
    const [ms, unit] = UNITS.find(([ms]) => windowMs % ms === 0) as [number, string];
    const name = `${limit}-in-${windowMs / ms}${unit}`;
    const sent = String(res.getHeader('RateLimit-Policy') ?? '');
    let unique = name;
    for (let n = 2; sent.includes(`"${unique}"`); n++) unique = `${name}-${n}`;
    return unique;
}

/**
 * Sends the JSON:API error document the framework's own error handler sends in production, so
 * clients see one error shape whoever refuses them.
 */
export function refuse(req: Request, res: Response, refusal: Refusal): void {
    // Someone else has already begun an answer; the request still must not go on.
    if (res.headersSent) return;

    const { status, code, title, detail, retryAfter } = refusal;
    const timestamp = new Date().toISOString();
    if (retryAfter !== undefined) res.setHeader('Retry-After', String(retryAfter));
    res.status(status).json({
        jsonapi: { version: '1.1' },
        errors: [
            {
                id: `error_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
                links: { about: '', type: '' },
                status: String(status),
                code,
                title,
                detail,
                // Browsers hide Retry-After from scripts on other origins unless CORS exposes it.
                meta: { timestamp, ...(retryAfter !== undefined && { retryAfter }) },
            },
        ],
        meta: {
            timestamp,
            errorCount: 1,
            requestInfo: { path: req.originalUrl, method: req.method },
        },
        links: { self: req.originalUrl },
    });
}
