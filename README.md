# @expressjs-kusto/rate-limit

Request limits for the [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) framework.
Say per route how often a client may call it, and count in memory or in Redis. Works together with `WITH()`
guards. No changes to framework core.

> **Status:** complete, but not published to npm yet.

```typescript
router.WITH('authJwt').RATE_LIMIT({ max: 5, windowMs: 60_000 }, (r) => r.POST(handler));
```

A client that asks more often gets `429 Too Many Requests` with `Retry-After`, the standard `RateLimit`
headers, and the framework's JSON:API error body.

## Setup

Requires an Express.js-Kusto project with the extension system (`src/app/extensions/`), Express 4.18 or 5, and
Node.js 20 or later.

```bash
npm install @expressjs-kusto/rate-limit
```

Until it is on npm, build the package yourself: in a clone of this repository run `npm install`,
`npm run build` and `npm pack`, then `npm install <path to the .tgz>` in your project.

### 1. Activate the extension

```typescript
// src/app/extensions/rateLimit.ts
/// <reference types="@expressjs-kusto/rate-limit/augment" />
import { rateLimit } from '@expressjs-kusto/rate-limit';

export default rateLimit({
    defaults: { windowMs: 60_000 }, // for limits that do not set their own
});
```

The `reference` line adds `RATE_LIMIT` to the type of the router. Only comments may stand above it.

### 2. Set `TRUST_PROXY`

Clients are told apart by their address, `req.ip`. Where it comes from is a setting of the framework, and
**without the right one the limits do not work**:

| Your server is reached | Setting | Otherwise |
|---|---|---|
| directly | `TRUST_PROXY=false` | Clients choose their own address with an `X-Forwarded-For` header and are never limited. **This is what happens if you set nothing.** |
| through one proxy (nginx, a load balancer, a hosting platform) | `TRUST_PROXY=true` | All clients share one count: the proxy's. |
| through several (a CDN and a load balancer) | `TRUSTED_CLIENT_IP_HEADER=<header>`, one that the nearest proxy overwrites on every request | All clients behind one CDN server share one count. |

The first requests that came through a proxy are described in the framework's log as `client-ip topology sample`.
Its `xffHops` is the number of proxies. The extension logs a warning when a proxy seems to have been forgotten.

### 3. Limit a route

```typescript
// src/app/routes/posts/route.ts
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET(list); // no limit
router.RATE_LIMIT({ max: 10 }, (r) => r.POST(create).DELETE(remove));

export default router.build();
```

## Limiting routes

`router.RATE_LIMIT(options, routes)` limits **every route that the function registers, and no other**. It does
not matter how they are registered: `GET`, `POST_VALIDATED`, `GET_SLUG`, `POST_SINGLE_FILE`, `CRUD`, `STATIC`,
`NOTFOUND`, proxies, and methods of other extensions such as `GET_REACT` all work.

**Each route counts on its own.** Above, a client may create 10 posts and delete 10 posts per minute. `CRUD`
registers many routes, and each has its own count.

**Register `STATIC` last.** Every request that gets as far as `STATIC` counts, also when there is no such file. So
the routes after it are limited as well.

**All addresses of a parameter route count together.** `/users/1` and `/users/2` are one route,
`users/[id]/route.ts`, so a client cannot get around the limit by changing the id. To count per id,
[make it part of the key](#who-is-counted).

**The same `name` makes limits share one count:**

```typescript
router.RATE_LIMIT({ max: 3, name: 'send-mail' }, (r) => r.POST(sendInvitation));
// in another file; three mails per minute in total
router.RATE_LIMIT({ max: 3, name: 'send-mail' }, (r) => r.POST(sendPasswordReset));
```

A request that passes several limits of one name counts once, at the first of them.

### Together with `WITH()`

Put `WITH()` before `RATE_LIMIT`:

```typescript
router.WITH('authJwt').RATE_LIMIT({ max: 30 }, (r) => r.GET(list).POST(create));
```

The guards apply to every route in the function. A request goes through the guards, then the limit, then the
route's own middleware and handler. So requests that a guard refuses are not counted. To count those too, for
example failed logins, [put the limit in front as a middleware](#in-front-of-a-guard).

As always, `WITH()` reaches no further: a route after `RATE_LIMIT(...)` needs its own `WITH()`. The framework refuses
to start if you forget it, except in routers made with `withScope: 'route'`.

### Two limits at once

Nest them, the shorter window outside:

```typescript
router.RATE_LIMIT({ max: 10, windowMs: 60_000 }, (r) =>
    r.RATE_LIMIT({ max: 500, windowMs: 24 * 60 * 60_000 }, (r) => r.POST(send)),
);
```

The outer limit counts first, and what it refuses never gets to the inner one. The other way round, a client that
sends too fast for a minute would use up its whole day.

### Mistakes stop the server from starting

Anything that would leave a route without its limit or its guard is an error when the route file is loaded:

- no function, a function that registers no route, or an `async` function
- `WITH()` inside the function; it goes before `RATE_LIMIT`
- `USE()`, `MIDDLEWARE()` or `USE_HANDLER()` inside the function; they apply to the whole router, so call them
  before `RATE_LIMIT`
- `router.route()` inside the function, or an HTTP method other than the usual ones
- an unknown option, or a value that makes no sense, such as `windowMs: 60` (milliseconds, not seconds)

## Limiting many routes at once

The extension object also makes plain Express middleware. One middleware is **one count for everything behind
it**, and it needs a `name`.

For all requests:

```typescript
// src/app/routes/middleware.ts
import '@lib/types/express-extensions';
import { defaultGlobalMiddleware } from '@core/index';
import limits from '@app/extensions/rateLimit';

export default [...defaultGlobalMiddleware(), limits.middleware({ name: 'all', max: 300 })];
```

For a folder and everything below it, export `[limits.middleware({ name: 'admin', max: 60 })]` from the
`middleware.ts` of that folder.

### In front of a guard

Make the limit an injectable, and it has a place in the `WITH()` chain:

```typescript
// src/app/injectable/limit/login.middleware.ts
import limits from '@app/extensions/rateLimit';

export default () => limits.middleware({ name: 'login', max: 5, windowMs: 15 * 60_000 });
```

```typescript
// src/app/routes/account/route.ts, after `npm run generate`
router.WITH('limitLogin').WITH('authBasic').GET(account); // wrong passwords count
```

## Options

For `RATE_LIMIT`, `middleware` and `defaults`:

| Option | Default | |
|---|---|---|
| `max` | required | Requests per client and window: an integer from 1, or `(req, res) => number`, which may be async and may return 0. |
| `windowMs` | required | Length of the window in milliseconds, at least 1000. |
| `key` | client address | `(req, res) => string \| number`: who is counted. May be async. |
| `skip` | none | `(req, res) => boolean`: `true` lets the request through without counting it. May be async. |
| `name` | one per route | Limits with the same name share one count and must agree on `max` and `windowMs`. Required for `middleware`, not allowed in `defaults`. |
| `message` | `'Too many requests, please try again later.'` | The `detail` of the error. |
| `headers` | `'draft-8'` | Which [`RateLimit` headers](#the-answer) to send: `'draft-8'`, `'draft-7'`, `'draft-6'` or `false`. |
| `ipv6Subnet` | `56` | Prefix length by which IPv6 clients are grouped, 32 to 64, or `false`. |
| `onStoreError` | none | `'allow'` or `'refuse'`: [what happens when the store is down](#when-redis-is-down). Required for every store except the memory store. |

For `rateLimit()`:

| Option | Default | |
|---|---|---|
| `store` | `memoryStore()` | [Where requests are counted.](#stores) |
| `defaults` | none | Values for limits that do not set their own. |
| `storeTimeoutMs` | `1000` | How long a request [waits for the store](#when-redis-is-down) in milliseconds, up to 60,000. |

## Who is counted

By default the client address. IPv6 clients are counted per `/56` network, because one subscriber usually has
that many addresses and could use a new one for every request.

With `key` you count something else, such as the signed-in user:

```typescript
router.WITH('authJwt').RATE_LIMIT({ max: 30, key: (req) => req.user?.id }, (r) => r.POST(create));
```

(`req.user` stands for whatever your guard stores. TypeScript knows it once you
[declare it](https://github.com/taxi-tabby/express.js-kusto/blob/main/src/core/lib/types/express-extensions.ts), as the
framework does with `req.kusto`.)

- When `key` returns `undefined`, `null` or `''`, the client address is counted instead.
- Anything other than text or a number fails the request with an error. An object would become
  `"[object Object]"`, one count for everybody.
- A user who calls themselves `203.0.113.7` does not use up the limit of that address. The two never mix.

To combine the address with something else, group IPv6 with `ipKeyGenerator`. In `users/[id]/route.ts` this counts
every id on its own:

```typescript
import { ipKeyGenerator } from '@expressjs-kusto/rate-limit';

router.RATE_LIMIT({ max: 10, key: (req) => `${ipKeyGenerator(req.ip ?? '')} ${req.params.id}` }, (r) => r.GET(show));
```

Whatever a client can choose freely, it can also change to start a new count. Nest such a limit in one that counts
by address alone.

## The answer

```
HTTP/1.1 429 Too Many Requests
Retry-After: 42
RateLimit-Policy: "10-in-1min"; q=10; w=60; pk=:ZjJmYzIxODg1MDM0:
RateLimit: "10-in-1min"; r=0; t=42
```

```json
{
    "jsonapi": { "version": "1.1" },
    "errors": [
        {
            "status": "429",
            "code": "RATE_LIMIT_EXCEEDED",
            "title": "Too Many Requests",
            "detail": "Too many requests, please try again later.",
            "meta": { "timestamp": "2026-12-24T09:00:00.000Z", "retryAfter": 42 }
        }
    ]
}
```

(Shortened here. The body has all the fields that the framework's error handler sends.) `retryAfter` repeats the
header, in seconds, because a browser hides the header from scripts of another origin unless CORS exposes it.

The `RateLimit` headers are sent with successful answers too. They are not a finished standard yet but an
[IETF draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/), and its revisions differ.
`headers` selects the revision, and `Retry-After` is sent whatever you select. When a request passes several limits,
`'draft-8'` reports all of them and the older revisions only the last one.

## Stores

### Memory

The default. It needs no setup, and **every process counts for itself**. With four workers or containers a client
gets up to four times `max`, and a restart starts from zero. That is fine for one process and as rough protection.
For exact limits across processes use Redis.

It remembers at most 100,000 clients, over all limits together, which takes 20 to 50 MB. Change that with
`memoryStore({ maxKeys })`. When it is full, it forgets the oldest clients of the limit that has the most, so a
flood on one route does not erase the counts of the others, and it logs a warning.

### Redis

Bring your own client, [`ioredis`](https://www.npmjs.com/package/ioredis) 5 or 6 or
[`redis`](https://www.npmjs.com/package/redis) 4.1.1 to 6:

```typescript
// src/app/extensions/rateLimit.ts
/// <reference types="@expressjs-kusto/rate-limit/augment" />
import { rateLimit, redisStore } from '@expressjs-kusto/rate-limit';
import { Redis } from 'ioredis';

const client = new Redis(process.env.REDIS_URL!, { lazyConnect: true });

export default rateLimit({
    store: redisStore({ client, prefix: 'my-api:' }),
    defaults: { windowMs: 60_000, onStoreError: 'allow' },
});
```

- **`prefix` is required.** Applications that share a Redis need different ones. Their routes often have the same
  names, and they would count each other's requests.
- **Do not connect the client yourself.** With `ioredis` set `lazyConnect: true`; with `redis` just do not call
  `connect()`. The extension connects when the server starts. `kusto extensions build` loads this file as well, and
  an open connection keeps it from finishing.
- Let the client reconnect for as long as it takes, as both do by default. An `ioredis` client that has given up stays
  closed. Closing the client when your server stops is up to you; the extension does not open it again.
- Leave out a command timeout of the client, such as `commandTimeout` in `ioredis`. `storeTimeoutMs` does the same,
  and it can take back what Redis counts too late.
- For another library, or a pool or sentinel of `redis`, pass `sendCommand: (...args) => Promise` instead of `client`,
  and connect it yourself.

### When Redis is down

`onStoreError` has no default, because both answers can hurt:

| | Requests while Redis is down | Choose it when |
|---|---|---|
| `'allow'` | go through **without any limit** | being reachable matters more than the limit |
| `'refuse'` | get `503 Service Unavailable` | the limit protects something, such as a login |

Set one in `defaults` and the other on single limits. In both cases:

- The server starts without Redis, and the limits begin to work when it appears.
- A limit waits for at most `storeTimeoutMs`, and then the request does not wait again at its other limits. When
  Redis has not answered anybody for that long, only a few requests at a time still wait for it.
- A request that was refused does not count when Redis catches up later, unless the connection broke before Redis
  could answer. One that was let through may count.
- The beginning and the end of an outage are logged, not every request.

### Other stores

`store` also takes a function that returns any store made for
[`express-rate-limit`](https://www.npmjs.com/package/express-rate-limit) 6 or later. It is called once for every count.
This is also the way to use a **Redis Cluster**, with `npm install rate-limit-redis redis`:

```typescript
// src/app/extensions/rateLimit.ts
/// <reference types="@expressjs-kusto/rate-limit/augment" />
import { rateLimit } from '@expressjs-kusto/rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { createCluster } from 'redis';

const cluster = createCluster({
    rootNodes: [{ url: process.env.REDIS_URL! }],
    defaults: { disableOfflineQueue: true }, // also the place for a password and TLS
});
cluster.on('error', console.error);
let connected: Promise<unknown> | undefined;

export default rateLimit({
    store: () =>
        new RedisStore({
            prefix: 'my-api:',
            sendCommandCluster: async ({ key, isReadOnly, command }) => {
                if (!cluster.isOpen) connected = cluster.connect();
                await connected;
                return cluster.sendCommand(key, isReadOnly, command);
            },
        }),
    defaults: { windowMs: 60_000, onStoreError: 'allow' },
});
```

The cluster is connected at the first request and not at the top of the file, because `kusto extensions build` loads
the file as well. Thanks to `disableOfflineQueue` nobody waits for a node that is down: `onStoreError` applies at once
to the clients whose counts it keeps, and all others are limited as usual.

## Good to know

- **Windows are fixed.** A client's window begins with its first request. A client can use up `max` at the end of
  one window and again at the start of the next.
- **Every request counts,** whether it succeeds, fails or is refused. None of them makes the window longer.
- **Route limits run after `middleware.ts`,** so the body has been read by then. To refuse clients before that, put
  a `limits.middleware(...)` before `defaultGlobalMiddleware()`. Its 429 is then missing from the request log and has
  no CORS headers, so scripts of another origin see a network error instead.
- **Changing `windowMs` starts new counts.** So does renaming a route.
- This is no protection against a flood that is meant to take the server down. Every request still reaches Node.js.

## Development

```bash
npm install
npm test
npm run build
```

The tests run on Express 4 and 5. Those that need a real Redis are skipped unless `REDIS_URL` is set. Use one
that holds nothing important; the tests flush its script cache.

```bash
docker run --rm -d -p 6379:6379 redis:7
REDIS_URL=redis://127.0.0.1:6379 npm test
```

The counting itself is done by [`express-rate-limit`](https://github.com/express-rate-limit/express-rate-limit) and
[`rate-limit-redis`](https://github.com/express-rate-limit/rate-limit-redis).

## Related

- [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto), the framework
- [@expressjs-kusto/react](https://github.com/taxi-tabby/express.js-kusto-ext-react), React rendering

## License

MIT
