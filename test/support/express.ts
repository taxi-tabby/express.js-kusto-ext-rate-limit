import express5 from 'express';
import type { Express, Request, RequestHandler } from 'express';

// `express4` is an alias of express@4 (see package.json). It ships no types of its own; the parts
// used here are the same in both majors.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const express4 = require('express4') as typeof express5;

export type ExpressModule = typeof express5;

/** Every behaviour test runs on both supported majors. */
export const EXPRESS_MAJORS: Array<[string, ExpressModule]> = [
    ['Express 4', express4],
    ['Express 5', express5],
];

/** Makes `req.ip` whatever the `x-test-ip` header says, the way the framework's client-ip middleware sets it. */
export const fakeClientIp: RequestHandler = (req, _res, next) => {
    const ip = req.headers['x-test-ip'];
    if (ip !== undefined) {
        Object.defineProperty(req, 'ip', { value: ip === 'none' ? undefined : ip, configurable: true });
    }
    next();
};

/** Records that a middleware ran, so a test can assert the order. */
export const trace =
    (label: string): RequestHandler =>
    (req, _res, next) => {
        const seen = req as Request & { trace?: string[] };
        (seen.trace ??= []).push(label);
        next();
    };

/** Answers with the recorded order. */
export const answerTrace: RequestHandler = (req, res) => {
    res.json({ trace: (req as Request & { trace?: string[] }).trace ?? [] });
};

export function createApp(express: ExpressModule): Express {
    const app = express();
    app.use(fakeClientIp);
    return app;
}
