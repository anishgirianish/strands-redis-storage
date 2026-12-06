// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { StorageError } from '@strands-agents/sdk'
import type { Storage } from '@strands-agents/sdk'

import { resolveCommands } from './clients.js'
import type { RedisCommands } from './clients.js'
import { decodeValue, encodeValue } from './codec.js'
import { StorageConfigError } from './errors.js'
import { NAMESPACED, escapeGlob, normalizeKey, normalizePrefix } from './keys.js'

/** Configuration for {@link RedisStorage}. */
export interface RedisStorageConfig {
  /**
   * Prefix prepended to every Redis key, so several applications or environments can
   * share one database, and so `list('')` never returns keys this storage does not own.
   * Default `'strands:'`.
   *
   * On Redis Cluster, a prefix containing a hash tag (for example `'{myapp}:'`) keeps
   * every key in one slot. That is not required: only single-key commands are used.
   */
  keyPrefix?: string
  /**
   * Optional time-to-live in seconds. Each written value carries a Redis-native expiry,
   * so the server removes it this long after it was last written and `read`/`list` stop
   * returning it at that moment. A per-write `ttlSeconds` tunes the duration for that
   * write. When unset, values are kept until they are deleted.
   */
  ttlSeconds?: number
  /**
   * Reset a value's expiry to `ttlSeconds` each time it is read, so a session stays
   * alive for as long as it is being used (a sliding window). Requires `ttlSeconds`.
   * Only the keys that are actually read are extended. Default `false`.
   */
  refreshTtlOnRead?: boolean
  /**
   * Optional transparent gzip compression of stored values. Each value records whether
   * it was compressed, so reads are correct regardless of this setting, and values that
   * do not shrink are stored uncompressed. Default `'none'`.
   */
  compression?: 'gzip' | 'none'
  /**
   * How values are stored. `'binary'` stores raw bytes; `'base64'` stores text, which
   * the Upstash REST client requires. TCP clients read both forms, so set `'base64'` on
   * a TCP client only when the same data is also accessed over Upstash REST. Default
   * `'binary'` for TCP clients and `'base64'` for `@upstash/redis`.
   */
  encoding?: 'binary' | 'base64'
  /** `COUNT` hint for each `SCAN` call issued by `list()`. Default `1000`. */
  scanCount?: number
}

/** Per-call options for {@link RedisStorage.write}. */
export interface RedisWriteOptions {
  /** Time-to-live in seconds for this value, overriding the instance's `ttlSeconds`. */
  ttlSeconds?: number
}

/** Key prefix used when the caller configures none. */
const DEFAULT_KEY_PREFIX = 'strands:'
/** `SCAN COUNT` used when the caller configures none. */
const DEFAULT_SCAN_COUNT = 1000

/**
 * Validates a TTL and converts it to the whole milliseconds `SET ... PX` accepts.
 *
 * @param ttlSeconds - The TTL the caller supplied
 * @param where - Name of the option, for the error message
 * @returns The TTL in milliseconds, at least 1
 * @throws {@link StorageConfigError} if the TTL is not a positive finite number
 */
function ttlToMs(ttlSeconds: number, where: string): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new StorageConfigError(`${where} must be a positive number of seconds; got ${ttlSeconds}`)
  }
  return Math.max(1, Math.round(ttlSeconds * 1000))
}

/**
 * Redis / Valkey {@link Storage} backend.
 *
 * Persists each key as one Redis string: the `/`-separated key, behind a configurable
 * key prefix, with the raw bytes behind a one-byte format header. Point operations are
 * single commands (`SET`, `GET`, `DEL`), so a write is atomic and a reader sees either
 * the old value or the new one. Listing iterates `SCAN` with a `MATCH` pattern, never
 * `KEYS`, so it does not block the server.
 *
 * Works with ioredis, iovalkey, node-redis (v5+) and `@upstash/redis`, standalone or
 * cluster. The client is recognized by shape and no driver is imported, so the drivers
 * are optional peer dependencies and this package has no runtime dependencies. The
 * client stays yours: this class never connects, configures or closes it.
 *
 * An optional `ttlSeconds` sets a Redis-native expiry so ephemeral session data
 * self-expires, `refreshTtlOnRead` turns that into a sliding window, and optional gzip
 * `compression` shrinks stored values.
 *
 * @example
 * ```typescript
 * import { Agent, SessionManager } from '@strands-agents/sdk'
 * import { Redis } from 'ioredis'
 * import { RedisStorage } from 'strands-redis-storage'
 *
 * const storage = new RedisStorage(new Redis(process.env.REDIS_URL!))
 * const agent = new Agent({ sessionManager: new SessionManager({ sessionId: 's1', storage }) })
 * ```
 */
export class RedisStorage implements Storage {
  private readonly _commands: RedisCommands
  private readonly _keyPrefix: string
  private readonly _ttlMs: number | undefined
  private readonly _refreshTtlOnRead: boolean
  private readonly _compress: boolean
  private readonly _asText: boolean
  private readonly _scanCount: number
  /** Namespace path below the key prefix: `''` at the root, otherwise ending in `/`. */
  private _prefix = ''

  /**
   * @param client - An ioredis, iovalkey, node-redis (v5+) or `@upstash/redis` client,
   *   standalone or cluster, or an object implementing {@link RedisCommands}
   * @param config - Optional key prefix, expiry, compression and encoding settings
   * @throws {@link StorageConfigError} if the client is unsupported or an option is invalid
   */
  constructor(client: unknown, config?: RedisStorageConfig) {
    this._commands = resolveCommands(client)
    this._keyPrefix = config?.keyPrefix ?? DEFAULT_KEY_PREFIX
    this._ttlMs = config?.ttlSeconds === undefined ? undefined : ttlToMs(config.ttlSeconds, 'ttlSeconds')
    this._refreshTtlOnRead = config?.refreshTtlOnRead ?? false
    if (this._refreshTtlOnRead && this._ttlMs === undefined) {
      throw new StorageConfigError('refreshTtlOnRead requires ttlSeconds')
    }
    if (config?.compression !== undefined && config.compression !== 'gzip' && config.compression !== 'none') {
      throw new StorageConfigError(`compression must be 'gzip' or 'none'; got '${String(config.compression)}'`)
    }
    this._compress = config?.compression === 'gzip'
    const encoding = config?.encoding ?? (this._commands.binary ? 'binary' : 'base64')
    if (encoding !== 'binary' && encoding !== 'base64') {
      throw new StorageConfigError(`encoding must be 'binary' or 'base64'; got '${String(encoding)}'`)
    }
    if (encoding === 'binary' && !this._commands.binary) {
      throw new StorageConfigError("This client cannot store raw bytes; use encoding: 'base64' (the default for it)")
    }
    this._asText = encoding === 'base64'
    const scanCount = config?.scanCount ?? DEFAULT_SCAN_COUNT
    if (!Number.isInteger(scanCount) || scanCount <= 0) {
      throw new StorageConfigError(`scanCount must be a positive integer; got ${scanCount}`)
    }
    this._scanCount = scanCount
  }

  /**
   * The prefix every Redis key written through this instance starts with: the configured
   * key prefix, followed by the namespace path for a view returned by {@link namespace}.
   */
  get keyPrefix(): string {
    return `${this._keyPrefix}${this._prefix}`
  }

  /**
   * Stores `data` under `key`, overwriting any existing value and its expiry in one
   * atomic `SET`.
   *
   * @param key - `/`-separated key identifying the value
   * @param data - Raw bytes to persist
   * @param options - Optional per-write TTL
   * @throws {@link StorageKeyError} if the key is invalid
   * @throws {@link StorageConfigError} if the per-write `ttlSeconds` is invalid
   * @throws {@link StorageError} if the write fails
   */
  async write(key: string, data: Uint8Array, options?: RedisWriteOptions): Promise<void> {
    const normalized = normalizeKey(key)
    const ttlMs =
      options?.ttlSeconds === undefined ? this._ttlMs : ttlToMs(options.ttlSeconds, 'write() option ttlSeconds')
    try {
      const value = await encodeValue(data, this._compress, this._asText)
      await this._commands.set(this._redisKey(normalized), value, ttlMs)
    } catch (error: unknown) {
      throw new StorageError(`Failed to write '${normalized}' to Redis`, { cause: error })
    }
  }

  /**
   * Retrieves the bytes previously stored under `key`. With `refreshTtlOnRead`, also
   * resets the value's expiry to `ttlSeconds`.
   *
   * @param key - The key to read
   * @returns The stored bytes, or `null` if no value exists for `key` or it has expired
   * @throws {@link StorageKeyError} if the key is invalid
   * @throws {@link StorageError} if the read fails, or the value was not written by this package
   */
  async read(key: string): Promise<Uint8Array | null> {
    const normalized = normalizeKey(key)
    const redisKey = this._redisKey(normalized)
    let stored: Uint8Array | string | null
    try {
      if (this._refreshTtlOnRead && this._ttlMs !== undefined) {
        // Issued back to back rather than as GETEX, which needs Redis 6.2. PEXPIRE on a
        // missing key is a no-op, so a read never creates one.
        ;[stored] = await Promise.all([this._commands.get(redisKey), this._commands.pexpire(redisKey, this._ttlMs)])
      } else {
        stored = await this._commands.get(redisKey)
      }
    } catch (error: unknown) {
      throw new StorageError(`Failed to read '${normalized}' from Redis`, { cause: error })
    }
    if (stored === null || stored === undefined) return null
    return decodeValue(stored, normalized)
  }

  /**
   * Deletes the value stored under `key`. A no-op if the key does not exist.
   *
   * @param key - The key to delete
   * @throws {@link StorageKeyError} if the key is invalid
   * @throws {@link StorageError} if the delete fails
   */
  async delete(key: string): Promise<void> {
    const normalized = normalizeKey(key)
    try {
      await this._commands.del(this._redisKey(normalized))
    } catch (error: unknown) {
      throw new StorageError(`Failed to delete '${normalized}' from Redis`, { cause: error })
    }
  }

  /**
   * Lists the keys that begin with `prefix`, sorted ascending. An empty prefix lists
   * every key in this storage (or namespace). Expired keys are not listed.
   *
   * Iterates `SCAN`, which never blocks the server but visits the whole keyspace: the
   * cost grows with the number of keys in the database rather than the number of matches.
   *
   * @param prefix - Key prefix to match
   * @returns The matching keys, without the key prefix or namespace, sorted ascending
   * @throws {@link StorageKeyError} if the prefix is invalid
   * @throws {@link StorageError} if the listing fails
   */
  async list(prefix: string): Promise<string[]> {
    const normalized = normalizePrefix(prefix)
    const root = this.keyPrefix
    const literal = `${root}${normalized}`
    let found: string[]
    try {
      found = await this._commands.scan(`${escapeGlob(literal)}*`, this._scanCount)
    } catch (error: unknown) {
      throw new StorageError(`Failed to list Redis keys under '${normalized}'`, { cause: error })
    }
    // SCAN may return a key more than once, so collect into a set.
    const keys = new Set<string>()
    for (const key of found) {
      if (key.startsWith(literal)) keys.add(key.slice(root.length))
    }
    return [...keys].sort()
  }

  /**
   * Returns a view of this storage with all keys prefixed by `prefix`, without mutating
   * the original.
   *
   * The view is a real `RedisStorage` sharing the same client and settings, so expiry
   * and compression survive namespacing. It lists keys relative to its own prefix, and
   * nested calls compose.
   *
   * @param prefix - `/`-separated prefix to prepend to all keys
   * @returns A `RedisStorage` scoped to the prefix
   * @throws {@link StorageKeyError} if the prefix is invalid
   */
  namespace(prefix: string): RedisStorage {
    const normalized = normalizePrefix(prefix).replace(/\/$/, '')
    // Copy this instance rather than constructing a new one, so a subclass's overrides
    // and fields carry over to the scoped instance.
    const scoped: RedisStorage = Object.assign(Object.create(Object.getPrototypeOf(this)), this)
    scoped._prefix = normalized ? `${this._prefix}${normalized}/` : this._prefix
    Object.defineProperty(scoped, NAMESPACED, { value: true })
    return scoped
  }

  /** Builds the full Redis key for a normalized storage key. */
  private _redisKey(normalizedKey: string): string {
    return `${this._keyPrefix}${this._prefix}${normalizedKey}`
  }
}
