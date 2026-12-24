export { rateLimit } from './extension';
export { memoryStore } from './stores/memory';
export { redisStore } from './stores/redis';
// For keys that combine the client address with something else; see "Who is counted" in the README.
export { ipKeyGenerator } from 'express-rate-limit';

export type { RateLimitExtension, RateLimitExtensionOptions } from './extension';
export type { RateLimitOptions, RateLimitDefaults, RateLimitMiddlewareOptions } from './options';
export type { MemoryStoreOptions } from './stores/memory';
export type { RedisStoreOptions } from './stores/redis';
export type { CounterInfo, RateLimitStore, StoreFactory } from './stores/store';
export type {
    KustoExtension,
    KustoRouterContext,
    KustoExtensionInitContext,
    KustoExtensionBuildContext,
    KustoLog,
} from './types';
