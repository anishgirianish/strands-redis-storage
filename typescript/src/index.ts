// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

/**
 * Redis / Valkey {@link https://www.npmjs.com/package/@strands-agents/sdk | Strands Agents}
 * storage backend.
 *
 * Implements the SDK's unified `Storage` interface so a single `RedisStorage` instance
 * can be passed to Session Manager, to the agent's `storage` option, and to any other
 * subsystem that persists bytes — with Redis-native key expiry, sliding expiry on read,
 * and optional gzip compression.
 *
 * Works with ioredis, iovalkey, node-redis (v5+) and `@upstash/redis`, standalone or
 * cluster. Implement `RedisCommands` to plug in any other client.
 *
 * @example
 * ```typescript
 * import { Agent, SessionManager } from '@strands-agents/sdk'
 * import { Redis } from 'ioredis'
 * import { RedisStorage } from 'strands-redis-storage'
 *
 * const storage = new RedisStorage(new Redis(process.env.REDIS_URL!), { ttlSeconds: 86_400 })
 * const agent = new Agent({ sessionManager: new SessionManager({ sessionId: 's1', storage }) })
 * ```
 *
 * @packageDocumentation
 */

export { RedisStorage } from './redis-storage.js'
export type { RedisStorageConfig, RedisWriteOptions } from './redis-storage.js'
export type { RedisCommands } from './clients.js'
export { StorageConfigError, StorageKeyError } from './errors.js'
