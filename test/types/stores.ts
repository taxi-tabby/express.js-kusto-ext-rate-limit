import { Redis } from 'ioredis';
import { createClient, createCluster } from 'redis';
import { RedisStore } from 'rate-limit-redis';
import { memoryStore, rateLimit, redisStore } from '../../src';

const prefix = 'app:';
rateLimit({ store: memoryStore() });
rateLimit({ store: redisStore({ client: new Redis({ lazyConnect: true }), prefix }) });
rateLimit({ store: redisStore({ client: createClient(), prefix }) });
rateLimit({ store: redisStore({ client: createClient({ RESP: 3, socket: { tls: true } }), prefix }) });
rateLimit({ store: redisStore({ sendCommand: async (...args) => args.length, prefix }) });

const cluster = createCluster({ rootNodes: [] });
rateLimit({
    store: () =>
        new RedisStore({
            prefix,
            sendCommandCluster: ({ key, isReadOnly, command }) => cluster.sendCommand(key, isReadOnly, command),
        }),
});

// @ts-expect-error the prefix is missing
redisStore({ client: createClient() });
// @ts-expect-error a middleware needs a name
rateLimit().middleware({ max: 1, windowMs: 1000 });
// @ts-expect-error a name in the defaults would make all limits share one counter
rateLimit({ defaults: { name: 'x' } });
