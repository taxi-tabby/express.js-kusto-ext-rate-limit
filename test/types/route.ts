/// <reference path="../../augment.d.ts" />
import { ExpressRouter, type HandlerFunction } from '@lib/http/routing/expressRouter';

const handler: HandlerFunction = (req, res) => res.json(req.ip);

// The framework's own class is still there: it can be constructed and has its own methods.
const router = new ExpressRouter();
router.GET(handler);

router
    .RATE_LIMIT({ max: 1, windowMs: 1000 }, (r) => r.GET(handler, { path: '/a' }).GET((req) => req.ip))
    .RATE_LIMIT({ max: (req) => (req.ip ? 1 : 2), windowMs: 1000 }, (r) => {
        r.RATE_LIMIT({ max: 1, key: async (req) => req.get('x-user') }, (r) => r.GET(handler));
    })
    .GET(handler);

// @ts-expect-error the routes are missing
router.RATE_LIMIT({ max: 1, windowMs: 1000 });
// @ts-expect-error no such option
router.RATE_LIMIT({ limit: 1 }, (r) => r.GET(handler));
// @ts-expect-error no such method
router.RATE_LIMIT({ max: 1 }, (r) => r.NOPE(handler));
