// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { SessionManager, StorageError } from '@strands-agents/sdk'
import type { Storage } from '@strands-agents/sdk'

import { runStorageConformance } from '../test/conformance.js'
import { FakeRedisServer, fakeIoredis, fakeNodeRedis, fakeUpstash } from '../test/fakes.js'
import type { RedisCommands } from './clients.js'
import { StorageConfigError, StorageKeyError } from './errors.js'
import * as pkgIndex from './index.js'
import { RedisStorage } from './redis-storage.js'
import type { RedisStorageConfig } from './redis-storage.js'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

/** A fake client of one supported shape, with the servers behind it. */
interface Target {
  name: string
  build(): { client: object; servers: FakeRedisServer[] }
}

const three = (): FakeRedisServer[] => [new FakeRedisServer(), new FakeRedisServer(), new FakeRedisServer()]

const targets: Target[] = [
  {
    name: 'ioredis',
    build: () => {
      const servers = [new FakeRedisServer()]
      return { client: fakeIoredis(servers), servers }
    },
  },
  {
    name: 'ioredis with its own keyPrefix',
    build: () => {
      const servers = [new FakeRedisServer()]
      return { client: fakeIoredis(servers, { keyPrefix: 'client[*]:' }), servers }
    },
  },
  {
    name: 'ioredis Cluster',
    build: () => {
      const servers = three()
      return { client: fakeIoredis(servers), servers }
    },
  },
  {
    name: 'node-redis',
    build: () => {
      const servers = [new FakeRedisServer()]
      return { client: fakeNodeRedis(servers), servers }
    },
  },
  {
    name: 'node-redis cluster',
    build: () => {
      const servers = three()
      return { client: fakeNodeRedis(servers), servers }
    },
  },
  {
    name: '@upstash/redis',
    build: () => {
      const servers = [new FakeRedisServer()]
      return { client: fakeUpstash(servers[0]!), servers }
    },
  },
  {
    name: '@upstash/redis without automatic deserialization',
    build: () => {
      const servers = [new FakeRedisServer()]
      return { client: fakeUpstash(servers[0]!, { automaticDeserialization: false }), servers }
    },
  },
]

for (const target of targets) {
  describe(`RedisStorage — contract (${target.name})`, () => {
    const { client, servers } = target.build()
    runStorageConformance(
      // A small scanCount makes every list() page through SCAN.
      () => (scope, options) => new RedisStorage(client, { keyPrefix: `test:${scope}:`, scanCount: 7, ...options }),
      {
        sleep: async (ms) => {
          for (const server of servers) server.advance(ms)
        },
      }
    )
  })
}

/** A standalone ioredis-shaped client over one fake server, for the tests below. */
function setup(config?: RedisStorageConfig): { storage: RedisStorage; server: FakeRedisServer } {
  const server = new FakeRedisServer()
  return { storage: new RedisStorage(fakeIoredis([server]), config), server }
}

describe('RedisStorage — exports and types', () => {
  it('exports the public API from the package index', () => {
    expect(Object.keys(pkgIndex).sort()).toEqual(['RedisStorage', 'StorageConfigError', 'StorageKeyError'])
  })

  it('satisfies the SDK Storage contract and backs a SessionManager', () => {
    const storage: Storage = setup().storage
    expect(new SessionManager({ sessionId: 's1', storage })).toBeInstanceOf(SessionManager)
  })
})

describe('RedisStorage — key prefix', () => {
  it("defaults to 'strands:'", async () => {
    const { storage, server } = setup()
    expect(storage.keyPrefix).toBe('strands:')
    await storage.write('session/s1/state', bytes('v'))
    expect(server.keys()).toEqual(['strands:session/s1/state'])
  })

  it('applies a configured prefix, including an empty one', async () => {
    const { storage, server } = setup({ keyPrefix: 'myapp:prod:' })
    await storage.write('k', bytes('v'))
    expect(server.keys()).toEqual(['myapp:prod:k'])

    const bare = setup({ keyPrefix: '' })
    await bare.storage.write('k', bytes('v'))
    expect(bare.server.keys()).toEqual(['k'])
  })

  it('never lists keys outside its prefix', async () => {
    const server = new FakeRedisServer()
    const client = fakeIoredis([server])
    server.set('unrelated:key', Buffer.from('not ours'))
    server.set('strandsX:key', Buffer.from('not ours either'))
    const storage = new RedisStorage(client)
    await storage.write('mine', bytes('v'))
    expect(await storage.list('')).toEqual(['mine'])
  })

  it('keeps two prefixes on one database apart', async () => {
    const server = new FakeRedisServer()
    const client = fakeIoredis([server])
    const staging = new RedisStorage(client, { keyPrefix: 'staging:' })
    const production = new RedisStorage(client, { keyPrefix: 'production:' })
    await staging.write('k', bytes('staging'))
    await production.write('k', bytes('production'))
    expect(await staging.read('k')).toEqual(bytes('staging'))
    expect(await production.read('k')).toEqual(bytes('production'))
    expect(await staging.list('')).toEqual(['k'])
  })

  it('treats wildcard characters in the prefix literally', async () => {
    const server = new FakeRedisServer()
    const client = fakeIoredis([server])
    const literal = new RedisStorage(client, { keyPrefix: 'app[1]*:' })
    await literal.write('k', bytes('v'))
    await new RedisStorage(client, { keyPrefix: 'app1xx:' }).write('other', bytes('v'))
    expect(await literal.list('')).toEqual(['k'])
  })

  it("includes the namespace in a view's keyPrefix", async () => {
    const { storage, server } = setup({ keyPrefix: 'app:' })
    const view = storage.namespace('tenant/1')
    expect(view.keyPrefix).toBe('app:tenant/1/')
    await view.write('k', bytes('v'))
    expect(server.keys()).toEqual(['app:tenant/1/k'])
  })

  it("accounts for ioredis's own keyPrefix when listing", async () => {
    const server = new FakeRedisServer()
    const storage = new RedisStorage(fakeIoredis([server], { keyPrefix: 'client:' }), { keyPrefix: 'store:' })
    await storage.write('a/b', bytes('v'))
    expect(server.keys()).toEqual(['client:store:a/b'])
    expect(await storage.list('a/')).toEqual(['a/b'])
    expect(await storage.namespace('a').list('')).toEqual(['b'])
  })
})

describe('RedisStorage — commands issued', () => {
  it('writes with a single SET and never issues KEYS', async () => {
    const { storage, server } = setup({ ttlSeconds: 60 })
    await storage.write('k', bytes('v'))
    await storage.read('k')
    await storage.list('')
    await storage.delete('k')
    expect(server.commands).toEqual(['SET PX', 'GET', 'SCAN', 'DEL'])
  })

  it('pages through SCAN and returns every key exactly once', async () => {
    const { storage, server } = setup({ scanCount: 10 })
    const keys = Array.from({ length: 95 }, (_, index) => `item/${String(index).padStart(3, '0')}`)
    for (const key of keys) await storage.write(key, bytes(key))
    server.commands.length = 0
    expect(await storage.list('item/')).toEqual(keys)
    expect(server.commands.filter((command) => command === 'SCAN')).toHaveLength(10)
  })

  it('lists keys from every primary of a cluster', async () => {
    for (const fake of [fakeIoredis, fakeNodeRedis]) {
      const servers = three()
      const storage = new RedisStorage(fake(servers), { scanCount: 5 })
      const keys = Array.from({ length: 60 }, (_, index) => `k/${String(index).padStart(2, '0')}`)
      for (const key of keys) await storage.write(key, bytes(key))
      expect(servers.every((server) => server.keys().length > 0)).toBe(true)
      expect(await storage.list('k/')).toEqual(keys)
    }
  })
})

describe('RedisStorage — TTL', () => {
  it('sets a Redis-native expiry when ttlSeconds is configured', async () => {
    const { storage, server } = setup({ ttlSeconds: 60 })
    await storage.write('k', bytes('v'))
    expect(server.pttl('strands:k')).toBe(60_000)
  })

  it('sets no expiry when ttlSeconds is not configured', async () => {
    const { storage, server } = setup()
    await storage.write('k', bytes('v'))
    expect(server.pttl('strands:k')).toBe(-1)
  })

  it('rounds a fractional ttlSeconds to whole milliseconds, at least one', async () => {
    const { storage, server } = setup({ ttlSeconds: 1.2345 })
    await storage.write('k', bytes('v'))
    expect(server.pttl('strands:k')).toBe(1235)
    await storage.write('tiny', bytes('v'), { ttlSeconds: 0.0001 })
    expect(server.pttl('strands:tiny')).toBe(1)
  })

  it('lets a per-write ttlSeconds override the instance default', async () => {
    const { storage, server } = setup({ ttlSeconds: 600 })
    await storage.write('short', bytes('v'), { ttlSeconds: 30 })
    await storage.write('default', bytes('v'))
    expect(server.pttl('strands:short')).toBe(30_000)
    expect(server.pttl('strands:default')).toBe(600_000)
  })

  it('honors a per-write ttlSeconds on an instance with no default', async () => {
    const { storage, server } = setup()
    await storage.write('k', bytes('v'), { ttlSeconds: 30 })
    expect(server.pttl('strands:k')).toBe(30_000)
  })

  it('clears an old expiry when a value is rewritten without one', async () => {
    const server = new FakeRedisServer()
    const client = fakeIoredis([server])
    await new RedisStorage(client, { ttlSeconds: 60 }).write('k', bytes('v'))
    await new RedisStorage(client).write('k', bytes('v'))
    expect(server.pttl('strands:k')).toBe(-1)
  })

  it('carries ttlSeconds into namespaced views', async () => {
    const { storage, server } = setup({ ttlSeconds: 60 })
    await storage.namespace('a').write('k', bytes('v'))
    expect(server.pttl('strands:a/k')).toBe(60_000)
  })
})

describe('RedisStorage — refreshTtlOnRead', () => {
  it('leaves the expiry alone on read by default', async () => {
    const { storage, server } = setup({ ttlSeconds: 60 })
    await storage.write('k', bytes('v'))
    server.advance(50_000)
    await storage.read('k')
    expect(server.pttl('strands:k')).toBe(10_000)
    expect(server.commands).not.toContain('PEXPIRE')
  })

  it('resets the expiry to ttlSeconds on every read', async () => {
    const { storage, server } = setup({ ttlSeconds: 60, refreshTtlOnRead: true })
    await storage.write('k', bytes('v'))
    server.advance(50_000)
    expect(await storage.read('k')).toEqual(bytes('v'))
    expect(server.pttl('strands:k')).toBe(60_000)
  })

  it('keeps a value alive past its original expiry while it is being read', async () => {
    const { storage, server } = setup({ ttlSeconds: 60, refreshTtlOnRead: true })
    await storage.write('k', bytes('v'))
    for (let i = 0; i < 5; i++) {
      server.advance(45_000)
      expect(await storage.read('k')).toEqual(bytes('v'))
    }
    server.advance(61_000)
    expect(await storage.read('k')).toBeNull()
  })

  it('does not create a key when reading one that is missing', async () => {
    const { storage, server } = setup({ ttlSeconds: 60, refreshTtlOnRead: true })
    expect(await storage.read('missing')).toBeNull()
    expect(server.keys()).toEqual([])
  })

  it('works through the Upstash client', async () => {
    const server = new FakeRedisServer()
    const storage = new RedisStorage(fakeUpstash(server), { ttlSeconds: 60, refreshTtlOnRead: true })
    await storage.write('k', bytes('v'))
    server.advance(50_000)
    expect(await storage.read('k')).toEqual(bytes('v'))
    expect(server.pttl('strands:k')).toBe(60_000)
  })
})

describe('RedisStorage — stored format', () => {
  it('stores raw bytes behind a one-byte header', async () => {
    const { storage, server } = setup()
    await storage.write('k', new Uint8Array([7, 8, 9]))
    expect([...server.get('strands:k')!]).toEqual([0, 7, 8, 9])
  })

  it('stores a compressible value gzipped and an incompressible one as it is', async () => {
    const { storage, server } = setup({ compression: 'gzip' })
    await storage.write('big', bytes('a'.repeat(10_000)))
    await storage.write('tiny', new Uint8Array([1, 2, 3]))
    expect(server.get('strands:big')![0]).toBe(1)
    expect(server.get('strands:big')!.byteLength).toBeLessThan(200)
    expect([...server.get('strands:tiny')!]).toEqual([0, 1, 2, 3])
  })

  it('reads a compressed value even when the reader has compression disabled', async () => {
    const server = new FakeRedisServer()
    const client = fakeIoredis([server])
    const data = bytes('snapshot '.repeat(500))
    await new RedisStorage(client, { compression: 'gzip' }).write('k', data)
    expect(await new RedisStorage(client).read('k')).toEqual(data)
  })

  it('stores text through the Upstash client', async () => {
    const server = new FakeRedisServer()
    await new RedisStorage(fakeUpstash(server)).write('k', new Uint8Array([7, 8, 9]))
    expect(server.get('strands:k')!.toString()).toBe('b64:AAcICQ==')
  })

  it('lets a TCP client and the Upstash client share data when the TCP side uses base64', async () => {
    const server = new FakeRedisServer()
    const overRest = new RedisStorage(fakeUpstash(server), { compression: 'gzip' })
    const overTcp = new RedisStorage(fakeIoredis([server]))
    const overTcpAsText = new RedisStorage(fakeNodeRedis([server]), { encoding: 'base64' })
    const data = Uint8Array.from({ length: 256 }, (_, index) => index)

    await overRest.write('from-rest', data)
    expect(await overTcp.read('from-rest')).toEqual(data)
    expect(await overTcpAsText.read('from-rest')).toEqual(data)

    await overTcpAsText.write('from-tcp', data)
    expect(server.get('strands:from-tcp')!.toString().startsWith('b64:')).toBe(true)
    expect(await overRest.read('from-tcp')).toEqual(data)
    expect(await overTcp.read('from-tcp')).toEqual(data)
  })

  it('reports a value it did not write instead of returning it', async () => {
    const server = new FakeRedisServer()
    server.set('strands:foreign', Buffer.from('written by something else'))
    server.set('strands:json', Buffer.from('{"a":1}'))
    server.set('strands:corrupt', Buffer.from([1, 2, 3, 4]))
    const overTcp = new RedisStorage(fakeIoredis([server]))
    await expect(overTcp.read('foreign')).rejects.toThrow(/was not written by strands-redis-storage/)
    await expect(overTcp.read('corrupt')).rejects.toThrow(/could not be decompressed/)
    for (const automaticDeserialization of [true, false]) {
      const overRest = new RedisStorage(fakeUpstash(server, { automaticDeserialization }))
      await expect(overRest.read('foreign')).rejects.toBeInstanceOf(StorageError)
      await expect(overRest.read('json')).rejects.toThrow(/was not written by strands-redis-storage/)
    }
  })
})

describe('RedisStorage — errors', () => {
  it('raises StorageKeyError for an invalid key without calling Redis', async () => {
    const { storage, server } = setup()
    await expect(storage.read('')).rejects.toBeInstanceOf(StorageKeyError)
    await expect(storage.write('a/../b', bytes('v'))).rejects.toBeInstanceOf(StorageKeyError)
    await expect(storage.delete('a\\b')).rejects.toBeInstanceOf(StorageKeyError)
    await expect(storage.list('..')).rejects.toBeInstanceOf(StorageKeyError)
    expect(() => storage.namespace('../x')).toThrow(StorageKeyError)
    expect(server.commands).toEqual([])
  })

  it('wraps a driver failure in a plain StorageError with the original as cause', async () => {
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
    const attempts: [Promise<unknown>, string][] = [
      [storage.read('a/b'), "Failed to read 'a/b' from Redis"],
      [storage.write('a/b', bytes('v')), "Failed to write 'a/b' to Redis"],
      [storage.delete('a/b'), "Failed to delete 'a/b' from Redis"],
      [storage.list('a/'), "Failed to list Redis keys under 'a/'"],
      [
        new RedisStorage(failing, { ttlSeconds: 5, refreshTtlOnRead: true }).read('a/b'),
        "Failed to read 'a/b' from Redis",
      ],
    ]
    for (const [attempt, message] of attempts) {
      const error = await attempt.then(
        () => undefined,
        (caught: unknown) => caught
      )
      expect(error).toBeInstanceOf(StorageError)
      expect(error).not.toBeInstanceOf(StorageKeyError)
      expect(error).not.toBeInstanceOf(StorageConfigError)
      expect((error as Error).message).toBe(message)
      expect((error as Error).cause).toBe(boom)
    }
  })

  it('rejects invalid options', () => {
    const client = fakeIoredis([new FakeRedisServer()])
    const upstash = fakeUpstash(new FakeRedisServer())
    const invalid: [object, RedisStorageConfig, string][] = [
      [client, { ttlSeconds: 0 }, 'ttlSeconds must be a positive number of seconds; got 0'],
      [client, { ttlSeconds: -5 }, 'ttlSeconds must be a positive number of seconds; got -5'],
      [client, { ttlSeconds: Number.NaN }, 'ttlSeconds must be a positive number of seconds; got NaN'],
      [client, { ttlSeconds: Infinity }, 'ttlSeconds must be a positive number of seconds; got Infinity'],
      [client, { refreshTtlOnRead: true }, 'refreshTtlOnRead requires ttlSeconds'],
      [client, { scanCount: 0 }, 'scanCount must be a positive integer; got 0'],
      [client, { scanCount: 1.5 }, 'scanCount must be a positive integer; got 1.5'],
      [client, { compression: 'brotli' as 'gzip' }, "compression must be 'gzip' or 'none'; got 'brotli'"],
      [client, { encoding: 'hex' as 'binary' }, "encoding must be 'binary' or 'base64'; got 'hex'"],
      [
        upstash,
        { encoding: 'binary' },
        "This client cannot store raw bytes; use encoding: 'base64' (the default for it)",
      ],
    ]
    for (const [target, config, message] of invalid) {
      expect(() => new RedisStorage(target, config)).toThrow(StorageConfigError)
      expect(() => new RedisStorage(target, config)).toThrow(message)
    }
  })

  it('rejects an invalid per-write ttlSeconds without writing', async () => {
    const { storage, server } = setup()
    await expect(storage.write('k', bytes('v'), { ttlSeconds: 0 })).rejects.toThrow(
      'write() option ttlSeconds must be a positive number of seconds; got 0'
    )
    expect(server.commands).toEqual([])
  })
})

describe('RedisStorage — subclassing', () => {
  it('namespace() keeps a subclass and its fields', async () => {
    class AuditedStorage extends RedisStorage {
      readonly writes: string[] = []
      override async write(key: string, data: Uint8Array): Promise<void> {
        this.writes.push(key)
        await super.write(key, data)
      }
    }
    const root = new AuditedStorage(fakeIoredis([new FakeRedisServer()]))
    const view = root.namespace('a')
    expect(view).toBeInstanceOf(AuditedStorage)
    await view.write('k', bytes('v'))
    expect(root.writes).toEqual(['k'])
    expect(await root.list('')).toEqual(['a/k'])
  })
})
