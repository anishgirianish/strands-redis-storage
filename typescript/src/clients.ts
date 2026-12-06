// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { StorageConfigError } from './errors.js'
import { escapeGlob } from './keys.js'

/**
 * The Redis commands `RedisStorage` needs. Every supported client is adapted to this
 * shape. Implement it yourself to use a client that is not supported out of the box
 * (for example Valkey GLIDE), and pass the object to `RedisStorage` as the client.
 *
 * Only single-key commands and `SCAN` are used, so everything works on Redis Cluster.
 */
export interface RedisCommands {
  /** `true` when `get`/`set` carry raw bytes; `false` when the client can only carry strings. */
  readonly binary: boolean
  /**
   * `GET key`.
   *
   * @param key - The full Redis key
   * @returns The stored value, or `null` when the key is missing or has expired
   */
  get(key: string): Promise<Uint8Array | string | null>
  /**
   * `SET key value [PX ttlMs]`. Must replace any existing value together with its expiry.
   *
   * @param key - The full Redis key
   * @param value - Bytes when `binary` is `true` and the storage uses binary encoding, otherwise text
   * @param ttlMs - Expiry in milliseconds; omitted for a value that never expires
   */
  set(key: string, value: Uint8Array | string, ttlMs?: number): Promise<void>
  /**
   * `DEL key`. Must not fail when the key does not exist.
   *
   * @param key - The full Redis key
   */
  del(key: string): Promise<void>
  /**
   * `PEXPIRE key ttlMs`. Must not fail when the key does not exist.
   *
   * @param key - The full Redis key
   * @param ttlMs - New expiry in milliseconds from now
   */
  pexpire(key: string, ttlMs: number): Promise<void>
  /**
   * Returns every key matching `pattern`, iterating `SCAN` to completion on every
   * primary node. Duplicates are allowed; the caller removes them.
   *
   * @param pattern - A Redis glob pattern
   * @param count - `COUNT` hint for each `SCAN` call
   * @returns The matching full Redis keys, in any order
   */
  scan(pattern: string, count: number): Promise<string[]>
}

/** Structural view of ioredis and iovalkey (`Redis` and `Cluster`). */
interface IoredisLike {
  getBuffer(key: string): Promise<Uint8Array | null>
  set(key: string, value: Uint8Array | string, ...args: (string | number)[]): Promise<unknown>
  del(key: string): Promise<unknown>
  pexpire(key: string, ttlMs: number): Promise<unknown>
  scan(cursor: string, ...args: (string | number)[]): Promise<[string, string[]]>
  nodes?(role: 'master'): IoredisLike[]
  options?: { keyPrefix?: string }
}

/** Structural view of node-redis v5 and later (`createClient` and `createCluster`). */
interface NodeRedisLike {
  withTypeMapping(mapping: Record<number, unknown>): NodeRedisLike
  get(key: string): Promise<Uint8Array | string | null>
  set(key: string, value: Uint8Array | string, options?: object): Promise<unknown>
  del(key: string): Promise<unknown>
  pExpire(key: string, ttlMs: number): Promise<unknown>
  scan(cursor: string, options: { MATCH: string; COUNT: number }): Promise<{ cursor: string | number; keys: string[] }>
  masters?: unknown[]
  nodeClient?(node: unknown): NodeRedisLike | Promise<NodeRedisLike>
}

/** Structural view of `@upstash/redis`. */
interface UpstashLike {
  get(key: string): Promise<unknown>
  set(key: string, value: string, options?: { px: number }): Promise<unknown>
  del(key: string): Promise<unknown>
  pexpire(key: string, ttlMs: number): Promise<unknown>
  scan(cursor: string, options: { match: string; count: number }): Promise<[string | number, string[]]>
}

/** RESP type code for bulk strings; mapping it to `Buffer` makes node-redis return bytes. */
const RESP_BLOB_STRING = 36
/** The cursor Redis returns when a `SCAN` iteration is complete. */
const SCAN_DONE = '0'

function isFunction(value: unknown): boolean {
  return typeof value === 'function'
}

/**
 * Wraps bytes in a `Buffer` view without copying. ioredis and node-redis send a plain
 * `Uint8Array` as its string form (`"1,2,3"`), so they must be handed a `Buffer`.
 */
function asBuffer(value: Uint8Array | string): Uint8Array | string {
  return typeof value === 'string' ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

/**
 * Iterates one node's `SCAN` cursor to completion.
 *
 * @param page - Issues one `SCAN` call for a cursor and returns the next cursor and that page's keys
 * @returns Every key the iteration returned
 */
async function scanNode(page: (cursor: string) => Promise<[string | number, string[]]>): Promise<string[]> {
  const keys: string[] = []
  let cursor = SCAN_DONE
  do {
    const [next, batch] = await page(cursor)
    keys.push(...batch)
    cursor = String(next)
  } while (cursor !== SCAN_DONE)
  return keys
}

/** Adapts an ioredis or iovalkey client, standalone or cluster. */
function adaptIoredis(client: IoredisLike): RedisCommands {
  // The client's own `keyPrefix` option rewrites key arguments, but neither the SCAN
  // pattern nor the keys SCAN returns. Apply it to both here so list() stays consistent.
  const clientPrefix = client.options?.keyPrefix ?? ''
  return {
    binary: true,
    get: (key) => client.getBuffer(key),
    set: async (key, value, ttlMs) => {
      if (ttlMs === undefined) await client.set(key, asBuffer(value))
      else await client.set(key, asBuffer(value), 'PX', ttlMs)
    },
    del: async (key) => {
      await client.del(key)
    },
    pexpire: async (key, ttlMs) => {
      await client.pexpire(key, ttlMs)
    },
    scan: async (pattern, count) => {
      // SCAN is answered by one node, so a cluster needs one iteration per primary.
      const nodes = client.nodes ? client.nodes('master') : [client]
      const match = `${escapeGlob(clientPrefix)}${pattern}`
      const perNode = await Promise.all(
        nodes.map((node) => scanNode((cursor) => node.scan(cursor, 'MATCH', match, 'COUNT', count)))
      )
      return perNode.flat().map((key) => key.slice(clientPrefix.length))
    },
  }
}

/** Adapts a node-redis v5+ client, standalone or cluster. */
function adaptNodeRedis(client: NodeRedisLike): RedisCommands {
  const bytes = client.withTypeMapping({ [RESP_BLOB_STRING]: Buffer })
  return {
    binary: true,
    get: (key) => bytes.get(key),
    set: async (key, value, ttlMs) => {
      const options = ttlMs === undefined ? undefined : { expiration: { type: 'PX', value: ttlMs } }
      await client.set(key, asBuffer(value), options)
    },
    del: async (key) => {
      await client.del(key)
    },
    pexpire: async (key, ttlMs) => {
      await client.pExpire(key, ttlMs)
    },
    scan: async (pattern, count) => {
      // SCAN is answered by one node, so a cluster needs one iteration per primary.
      const { masters, nodeClient } = client
      const nodes =
        masters && nodeClient ? await Promise.all(masters.map((node) => nodeClient.call(client, node))) : [client]
      const perNode = await Promise.all(
        nodes.map((node) =>
          scanNode(async (cursor) => {
            const reply = await node.scan(cursor, { MATCH: pattern, COUNT: count })
            return [reply.cursor, reply.keys]
          })
        )
      )
      return perNode.flat()
    },
  }
}

/** Adapts an `@upstash/redis` client, which speaks HTTP and can only carry strings. */
function adaptUpstash(client: UpstashLike): RedisCommands {
  return {
    binary: false,
    get: async (key) => {
      const value = await client.get(key)
      if (value === null || value === undefined) return null
      // Everything this package writes comes back as a string. Another shape is a foreign
      // value the client JSON-parsed; stringify it so the codec reports it by key.
      return typeof value === 'string' ? value : JSON.stringify(value)
    },
    set: async (key, value, ttlMs) => {
      if (typeof value !== 'string') throw new StorageConfigError('The Upstash REST client cannot store raw bytes')
      if (ttlMs === undefined) await client.set(key, value)
      else await client.set(key, value, { px: ttlMs })
    },
    del: async (key) => {
      await client.del(key)
    },
    pexpire: async (key, ttlMs) => {
      await client.pexpire(key, ttlMs)
    },
    scan: (pattern, count) => scanNode((cursor) => client.scan(cursor, { match: pattern, count })),
  }
}

/**
 * Works out which client library an object comes from and adapts it to {@link RedisCommands}.
 *
 * Recognized by shape rather than `instanceof`, so no driver is imported, a second
 * installed copy of a driver still works, and forks with the same API (iovalkey) are
 * covered by the adapter for the library they forked.
 *
 * @param client - A supported client, or an object implementing {@link RedisCommands}
 * @returns The commands `RedisStorage` issues, bound to that client
 * @throws {@link StorageConfigError} if the object is not a supported client
 */
export function resolveCommands(client: unknown): RedisCommands {
  if (client === null || typeof client !== 'object') {
    throw new StorageConfigError('RedisStorage requires a Redis client instance as its first argument')
  }
  const candidate = client as Record<string, unknown>
  if (typeof candidate.binary === 'boolean' && isFunction(candidate.scan) && isFunction(candidate.pexpire)) {
    return client as RedisCommands
  }
  if (isFunction(candidate.getBuffer)) {
    return adaptIoredis(client as IoredisLike)
  }
  if (isFunction(candidate.withTypeMapping)) {
    return adaptNodeRedis(client as NodeRedisLike)
  }
  if (isFunction(candidate.commandOptions) || isFunction(candidate.v4)) {
    throw new StorageConfigError('node-redis v4 is not supported; upgrade the `redis` package to v5 or later')
  }
  if (['get', 'set', 'del', 'pexpire', 'scan'].every((method) => isFunction(candidate[method]))) {
    return adaptUpstash(client as UpstashLike)
  }
  throw new StorageConfigError(
    'Unsupported Redis client. Pass an ioredis, iovalkey, node-redis (v5+) or @upstash/redis client, ' +
      'or an object implementing RedisCommands'
  )
}
