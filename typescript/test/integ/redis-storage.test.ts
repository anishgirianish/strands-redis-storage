// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests — run against REAL servers through the real client libraries.
 *
 * test/integ/global-setup.ts starts a standalone Valkey, a three-primary Valkey cluster
 * and an Upstash-compatible REST proxy with Docker Compose, then removes them. The same
 * contract suite the unit tests run against fakes (test/conformance.ts) runs here against
 * ioredis, iovalkey, node-redis and @upstash/redis, standalone and cluster, followed by
 * checks of what only a real server can confirm: native expiry, SCAN across cluster
 * primaries, and data shared between a TCP client and the REST client.
 *
 * Run:
 *   npm run test:integ
 *
 * Optional env: STRANDS_INTEG_SKIP_DOCKER=1 when the ports below are already served.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { StorageError } from '@strands-agents/sdk'
import { Redis as Upstash } from '@upstash/redis'
import { Cluster, Redis } from 'ioredis'
import { Redis as Valkey } from 'iovalkey'
import { createClient, createCluster } from 'redis'

import { RedisStorage, StorageConfigError, StorageKeyError } from '../../src/index.js'
import type { RedisCommands, RedisStorageConfig } from '../../src/index.js'
import { runStorageConformance } from '../conformance.js'

const STANDALONE_URL = 'redis://127.0.0.1:56379'
const UPSTASH_URL = 'http://127.0.0.1:58079'
const UPSTASH_TOKEN = 'test_token'
const CLUSTER_PORT = 17000

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface Target {
  name: string
  connect(): Promise<unknown>
  close(client: unknown): Promise<unknown>
}

const targets: Target[] = [
  {
    name: 'ioredis',
    connect: async () => new Redis(STANDALONE_URL),
    close: (client) => (client as Redis).quit(),
  },
  {
    name: 'iovalkey',
    connect: async () => new Valkey(STANDALONE_URL),
    close: (client) => (client as Valkey).quit(),
  },
  {
    name: 'node-redis',
    connect: () => createClient({ url: STANDALONE_URL }).connect(),
    close: (client) => (client as ReturnType<typeof createClient>).close(),
  },
  {
    name: '@upstash/redis',
    connect: async () => new Upstash({ url: UPSTASH_URL, token: UPSTASH_TOKEN }),
    close: async () => {},
  },
  {
    name: '@upstash/redis without automatic deserialization',
    connect: async () => new Upstash({ url: UPSTASH_URL, token: UPSTASH_TOKEN, automaticDeserialization: false }),
    close: async () => {},
  },
  {
    name: 'ioredis Cluster',
    connect: async () => new Cluster([{ host: '127.0.0.1', port: CLUSTER_PORT }]),
    close: (client) => (client as Cluster).quit(),
  },
  {
    name: 'node-redis cluster',
    connect: async () => {
      const cluster = createCluster({ rootNodes: [{ url: `redis://127.0.0.1:${CLUSTER_PORT}` }] })
      await cluster.connect()
      return cluster
    },
    close: (client) => (client as ReturnType<typeof createCluster>).close(),
  },
]

for (const target of targets) {
  describe(`conformance: ${target.name}`, () => {
    let client: unknown
    beforeAll(async () => {
      client = await target.connect()
    })
    afterAll(async () => {
      await target.close(client)
    })
    runStorageConformance(
      () => (scope, options) => new RedisStorage(client, { keyPrefix: `test:${scope}:`, ...options })
    )
  })
}

describe('RedisStorage', () => {
  let redis: Redis
  let upstash: Upstash
  const scoped = (config?: RedisStorageConfig, client: unknown = redis): RedisStorage =>
    new RedisStorage(client, { keyPrefix: `test:${randomUUID()}:`, ...config })

  beforeAll(() => {
    redis = new Redis(STANDALONE_URL)
    upstash = new Upstash({ url: UPSTASH_URL, token: UPSTASH_TOKEN })
  })
  afterAll(async () => {
    await redis.quit()
  })

  describe('key prefix', () => {
    it("defaults to 'strands:' and only ever lists its own keys", async () => {
      const marker = randomUUID()
      const storage = new RedisStorage(redis)
      expect(storage.keyPrefix).toBe('strands:')
      await redis.set(`unrelated:${marker}`, 'not ours')
      await storage.write(`${marker}/k`, bytes('v'))
      try {
        expect(await redis.exists(`strands:${marker}/k`)).toBe(1)
        const listed = await storage.list('')
        expect(listed).toContain(`${marker}/k`)
        expect(listed.some((key) => key.includes('unrelated'))).toBe(false)
      } finally {
        await storage.delete(`${marker}/k`)
        await redis.del(`unrelated:${marker}`)
      }
    })

    it('keeps two prefixes on one database apart', async () => {
      const marker = randomUUID()
      const staging = new RedisStorage(redis, { keyPrefix: `test:${marker}:staging:` })
      const production = new RedisStorage(redis, { keyPrefix: `test:${marker}:production:` })
      await staging.write('k', bytes('staging'))
      await production.write('k', bytes('production'))
      expect(await staging.read('k')).toEqual(bytes('staging'))
      expect(await production.read('k')).toEqual(bytes('production'))
      expect(await staging.list('')).toEqual(['k'])
    })

    it('escapes wildcard characters in the key prefix itself', async () => {
      const marker = randomUUID()
      const literal = new RedisStorage(redis, { keyPrefix: `test:${marker}:[a]*:` })
      const lookalike = new RedisStorage(redis, { keyPrefix: `test:${marker}:axx:` })
      await literal.write('k', bytes('v'))
      await lookalike.write('other', bytes('v'))
      expect(await literal.list('')).toEqual(['k'])
    })

    it("includes the namespace in a view's keyPrefix", () => {
      const storage = new RedisStorage(redis, { keyPrefix: 'app:' })
      expect(storage.namespace('tenant/1').keyPrefix).toBe('app:tenant/1/')
    })

    it("works with ioredis's own keyPrefix option", async () => {
      const marker = randomUUID()
      const prefixed = new Redis(STANDALONE_URL, { keyPrefix: `test:${marker}:[client]:` })
      try {
        const storage = new RedisStorage(prefixed, { keyPrefix: 'store:' })
        await storage.write('a/b', bytes('v'))
        await storage.write('a/c', bytes('v'))
        expect(await redis.exists(`test:${marker}:[client]:store:a/b`)).toBe(1)
        expect(await storage.list('a/')).toEqual(['a/b', 'a/c'])
        expect(await storage.namespace('a').list('')).toEqual(['b', 'c'])
      } finally {
        await prefixed.quit()
      }
    })
  })

  describe('list', () => {
    it('pages through SCAN and returns every key exactly once', async () => {
      const storage = scoped({ scanCount: 50 })
      const keys = Array.from({ length: 1200 }, (_, index) => `item/${String(index).padStart(4, '0')}`)
      const pipeline = redis.pipeline()
      for (const key of keys) pipeline.set(`${storage.keyPrefix}${key}`, Buffer.from([0, 1]))
      await pipeline.exec()
      const listed = await storage.list('item/')
      expect(listed).toHaveLength(1200)
      expect(listed).toEqual(keys)
    })

    it('lists keys from every primary of a cluster', async () => {
      const cluster = new Cluster([{ host: '127.0.0.1', port: CLUSTER_PORT }])
      try {
        const storage = scoped({ scanCount: 20 }, cluster)
        const keys = Array.from({ length: 300 }, (_, index) => `k/${String(index).padStart(3, '0')}`)
        await Promise.all(keys.map((key) => storage.write(key, bytes(key))))
        const sizes = await Promise.all(cluster.nodes('master').map((node) => node.dbsize()))
        expect(sizes.filter((size) => size > 0).length).toBe(3)
        expect(await storage.list('k/')).toEqual(keys)
      } finally {
        await cluster.quit()
      }
    })
  })

  describe('expiry', () => {
    it('sets a native Redis expiry on write', async () => {
      const storage = scoped({ ttlSeconds: 60 })
      await storage.write('k', bytes('v'))
      const ttl = await redis.pttl(`${storage.keyPrefix}k`)
      expect(ttl).toBeGreaterThan(55_000)
      expect(ttl).toBeLessThanOrEqual(60_000)
    })

    it('sets no expiry by default', async () => {
      const storage = scoped()
      await storage.write('k', bytes('v'))
      expect(await redis.pttl(`${storage.keyPrefix}k`)).toBe(-1)
    })

    it('honours a per-write ttlSeconds', async () => {
      const storage = scoped({ ttlSeconds: 600 })
      await storage.write('short', bytes('v'), { ttlSeconds: 30 })
      await storage.write('default', bytes('v'))
      expect(await redis.pttl(`${storage.keyPrefix}short`)).toBeLessThanOrEqual(30_000)
      expect(await redis.pttl(`${storage.keyPrefix}default`)).toBeGreaterThan(590_000)
      const untimed = scoped()
      await untimed.write('k', bytes('v'), { ttlSeconds: 30 })
      expect(await redis.pttl(`${untimed.keyPrefix}k`)).toBeGreaterThan(0)
    })

    it('clears an old expiry when a value is rewritten without one', async () => {
      const prefix = `test:${randomUUID()}:`
      await new RedisStorage(redis, { keyPrefix: prefix, ttlSeconds: 60 }).write('k', bytes('v'))
      await new RedisStorage(redis, { keyPrefix: prefix }).write('k', bytes('v'))
      expect(await redis.pttl(`${prefix}k`)).toBe(-1)
    })

    it('leaves the expiry alone on read by default', async () => {
      const storage = scoped({ ttlSeconds: 60 })
      await storage.write('k', bytes('v'))
      await redis.pexpire(`${storage.keyPrefix}k`, 5_000)
      await storage.read('k')
      expect(await redis.pttl(`${storage.keyPrefix}k`)).toBeLessThanOrEqual(5_000)
    })

    for (const name of ['ioredis', '@upstash/redis'] as const) {
      it(`slides the expiry on read with refreshTtlOnRead (${name})`, async () => {
        const storage = scoped({ ttlSeconds: 60, refreshTtlOnRead: true }, name === 'ioredis' ? redis : upstash)
        await storage.write('k', bytes('v'))
        await redis.pexpire(`${storage.keyPrefix}k`, 5_000)
        expect(await storage.read('k')).toEqual(bytes('v'))
        expect(await redis.pttl(`${storage.keyPrefix}k`)).toBeGreaterThan(55_000)
        expect(await storage.read('missing')).toBeNull()
        expect(await redis.exists(`${storage.keyPrefix}missing`)).toBe(0)
      })
    }

    it('keeps a value alive past its original expiry while it is being read', async () => {
      const storage = scoped({ ttlSeconds: 1, refreshTtlOnRead: true })
      await storage.write('k', bytes('v'))
      for (let i = 0; i < 4; i++) {
        await sleep(500)
        expect(await storage.read('k')).toEqual(bytes('v'))
      }
      await sleep(1400)
      expect(await storage.read('k')).toBeNull()
    })
  })

  describe('stored format', () => {
    it('stores raw bytes behind a one-byte header by default', async () => {
      const storage = scoped()
      await storage.write('k', new Uint8Array([7, 8, 9]))
      expect([...(await redis.getBuffer(`${storage.keyPrefix}k`))!]).toEqual([0, 7, 8, 9])
    })

    it('compresses when it helps and stores as-is when it does not', async () => {
      const storage = scoped({ compression: 'gzip' })
      const repetitive = bytes('a'.repeat(10_000))
      await storage.write('big', repetitive)
      await storage.write('tiny', new Uint8Array([1, 2, 3]))
      await storage.write('empty', new Uint8Array(0))
      const big = (await redis.getBuffer(`${storage.keyPrefix}big`))!
      expect(big[0]).toBe(1)
      expect(big.byteLength).toBeLessThan(200)
      expect([...(await redis.getBuffer(`${storage.keyPrefix}tiny`))!]).toEqual([0, 1, 2, 3])
      expect([...(await redis.getBuffer(`${storage.keyPrefix}empty`))!]).toEqual([0])
    })

    it('stores text through Upstash, readable by a TCP client and the reverse with base64', async () => {
      const prefix = `test:${randomUUID()}:`
      const overRest = new RedisStorage(upstash, { keyPrefix: prefix, compression: 'gzip' })
      const overTcp = new RedisStorage(redis, { keyPrefix: prefix })
      const overTcpAsText = new RedisStorage(redis, { keyPrefix: prefix, encoding: 'base64' })
      const data = Uint8Array.from({ length: 256 }, (_, index) => index)

      await overRest.write('from-rest', data)
      expect((await redis.get(`${prefix}from-rest`))!.startsWith('b64:')).toBe(true)
      expect(await overTcp.read('from-rest')).toEqual(data)

      await overTcpAsText.write('from-tcp', data)
      expect(await overRest.read('from-tcp')).toEqual(data)
      expect(await overTcp.read('from-tcp')).toEqual(data)
    })

    it('reports a value it did not write instead of returning it', async () => {
      const storage = scoped()
      await redis.set(`${storage.keyPrefix}foreign`, 'written by something else')
      await redis.set(`${storage.keyPrefix}json`, '{"a":1}')
      await redis.set(`${storage.keyPrefix}corrupt`, Buffer.from([1, 2, 3, 4]))
      await expect(storage.read('foreign')).rejects.toThrow(/was not written by strands-redis-storage/)
      await expect(storage.read('corrupt')).rejects.toThrow(/could not be decompressed/)
      const overRest = new RedisStorage(upstash, { keyPrefix: storage.keyPrefix })
      await expect(overRest.read('foreign')).rejects.toBeInstanceOf(StorageError)
      await expect(overRest.read('json')).rejects.toBeInstanceOf(StorageError)
    })
  })

  describe('errors', () => {
    it('raises StorageKeyError for a bad key without calling Redis', async () => {
      let calls = 0
      const counting = new Proxy({} as RedisCommands, {
        get: (_target, property) => {
          if (property === 'binary') return true
          return () => {
            calls++
            return Promise.resolve(null)
          }
        },
      })
      const storage = new RedisStorage(counting)
      await expect(storage.read('')).rejects.toBeInstanceOf(StorageKeyError)
      await expect(storage.write('a/../b', bytes('v'))).rejects.toBeInstanceOf(StorageKeyError)
      await expect(storage.list('..')).rejects.toBeInstanceOf(StorageKeyError)
      await expect(storage.delete('a\\b')).rejects.toBeInstanceOf(StorageError)
      expect(calls).toBe(0)
    })

    it('wraps driver failures in StorageError with the original as cause', async () => {
      const boom = new Error('connection reset')
      const failing: RedisCommands = {
        binary: true,
        get: () => Promise.reject(boom),
        set: () => Promise.reject(boom),
        del: () => Promise.reject(boom),
        pexpire: () => Promise.reject(boom),
        scan: () => Promise.reject(boom),
      }
      const storage = new RedisStorage(failing)
      const attempts = [
        storage.read('k'),
        storage.write('k', bytes('v')),
        storage.delete('k'),
        storage.list(''),
        new RedisStorage(failing, { ttlSeconds: 5, refreshTtlOnRead: true }).read('k'),
      ]
      for (const attempt of attempts) {
        const error = await attempt.then(
          () => undefined,
          (caught: unknown) => caught
        )
        expect(error).toBeInstanceOf(StorageError)
        expect(error).not.toBeInstanceOf(StorageKeyError)
        expect(error).not.toBeInstanceOf(StorageConfigError)
        expect((error as Error).cause).toBe(boom)
      }
    })

    it('surfaces a real connection failure as StorageError', async () => {
      const unreachable = new Redis({ port: 1, host: '127.0.0.1', maxRetriesPerRequest: 0, retryStrategy: () => null })
      unreachable.on('error', () => {})
      try {
        await expect(new RedisStorage(unreachable).read('k')).rejects.toBeInstanceOf(StorageError)
      } finally {
        unreachable.disconnect()
      }
    })

    it('rejects invalid configuration', () => {
      const invalid: [unknown, RedisStorageConfig | undefined][] = [
        [null, undefined],
        ['redis://localhost', undefined],
        [{}, undefined],
        [{ get: () => {}, set: () => {} }, undefined],
        [redis, { ttlSeconds: 0 }],
        [redis, { ttlSeconds: -5 }],
        [redis, { ttlSeconds: Number.NaN }],
        [redis, { ttlSeconds: Number.POSITIVE_INFINITY }],
        [redis, { refreshTtlOnRead: true }],
        [redis, { scanCount: 0 }],
        [redis, { scanCount: 1.5 }],
        [redis, { compression: 'brotli' as 'gzip' }],
        [redis, { encoding: 'hex' as 'binary' }],
        [upstash, { encoding: 'binary' }],
      ]
      for (const [client, config] of invalid) {
        expect(() => new RedisStorage(client, config)).toThrow(StorageConfigError)
      }
      expect(() => new RedisStorage(redis, { ttlSeconds: 0 })).toThrow(StorageError)
    })

    it('rejects an invalid per-write ttlSeconds', async () => {
      await expect(scoped().write('k', bytes('v'), { ttlSeconds: 0 })).rejects.toBeInstanceOf(StorageConfigError)
    })

    it('names node-redis v4 clients specifically', () => {
      const v4 = { commandOptions: () => {}, get: () => {}, set: () => {} }
      expect(() => new RedisStorage(v4)).toThrow(/node-redis v4 is not supported/)
    })
  })

  describe('custom RedisCommands', () => {
    it('accepts an object implementing RedisCommands as the client', async () => {
      const data = new Map<string, Uint8Array | string>()
      const commands: RedisCommands = {
        binary: true,
        get: async (key) => data.get(key) ?? null,
        set: async (key, value) => void data.set(key, value),
        del: async (key) => void data.delete(key),
        pexpire: async () => {},
        scan: async () => [...data.keys(), ...data.keys()],
      }
      const storage = new RedisStorage(commands, { keyPrefix: 'p:' })
      await storage.write('a/1', bytes('one'))
      await storage.write('b/1', bytes('two'))
      expect(await storage.read('a/1')).toEqual(bytes('one'))
      expect(await storage.list('a/')).toEqual(['a/1'])
      expect([...data.keys()]).toEqual(['p:a/1', 'p:b/1'])
    })
  })
})
