// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

/**
 * Hosted Upstash tests — opt-in, run against a REAL Upstash database.
 *
 * Skipped unless UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set. The contract
 * suite runs through @upstash/redis over the REST API, followed by checks of what the
 * local REST proxy cannot confirm about the hosted service. When UPSTASH_REDIS_URL (the
 * database's TLS `rediss://` endpoint) is also set, the suite runs through ioredis as
 * well and the two clients are checked against each other's data.
 *
 * Every key is written under a prefix unique to the run and deleted afterwards.
 *
 * Run:
 *   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... STRANDS_INTEG_SKIP_DOCKER=1 \
 *     npx vitest run -c vitest.integ.config.ts test/integ/hosted-upstash.test.ts
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Redis as Upstash } from '@upstash/redis'
import { Redis } from 'ioredis'

import { RedisStorage } from '../../src/index.js'
import type { RedisStorageConfig } from '../../src/index.js'
import { runStorageConformance } from '../conformance.js'

const REST_URL = process.env.UPSTASH_REDIS_REST_URL
const REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN
const TCP_URL = process.env.UPSTASH_REDIS_URL
const RUN_PREFIX = `strands-integ:${randomUUID()}:`

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

describe.skipIf(!REST_URL || !REST_TOKEN)('hosted Upstash', () => {
  let upstash: Upstash
  let raw: Upstash
  let tcp: Redis | undefined
  const scoped = (config?: RedisStorageConfig, client: unknown = upstash): RedisStorage =>
    new RedisStorage(client, { keyPrefix: `${RUN_PREFIX}${randomUUID()}:`, ...config })

  beforeAll(() => {
    upstash = new Upstash({ url: REST_URL!, token: REST_TOKEN! })
    raw = new Upstash({ url: REST_URL!, token: REST_TOKEN!, automaticDeserialization: false })
    if (TCP_URL) tcp = new Redis(TCP_URL)
  })

  afterAll(async () => {
    // Remove everything this run wrote, including what the contract suite left behind.
    const everything = new RedisStorage(upstash, { keyPrefix: RUN_PREFIX })
    for (const key of await everything.list('')) await everything.delete(key)
    await tcp?.quit()
  }, 120_000)

  describe('conformance: @upstash/redis', () => {
    runStorageConformance(
      () => (scope, options) => new RedisStorage(upstash, { keyPrefix: `${RUN_PREFIX}${scope}:`, ...options })
    )
  })

  describe('conformance: @upstash/redis without automatic deserialization', () => {
    runStorageConformance(
      () => (scope, options) => new RedisStorage(raw, { keyPrefix: `${RUN_PREFIX}${scope}:`, ...options })
    )
  })

  describe.skipIf(!TCP_URL)('conformance: ioredis over TLS', () => {
    runStorageConformance(
      () => (scope, options) => new RedisStorage(tcp, { keyPrefix: `${RUN_PREFIX}${scope}:`, ...options })
    )
  })

  it('stores values as base64 text and returns the exact bytes', async () => {
    const storage = scoped()
    const data = Uint8Array.from({ length: 256 }, (_, index) => index)
    await storage.write('k', data)
    expect(await storage.read('k')).toEqual(data)
    const stored = await raw.get<string>(`${storage.keyPrefix}k`)
    expect(stored!.startsWith('b64:')).toBe(true)
  })

  it('round-trips a 500 kB value, compressed and not', async () => {
    const data = Uint8Array.from({ length: 500_000 }, (_, index) => (index * 31) & 0xff)
    for (const compression of ['none', 'gzip'] as const) {
      const storage = scoped({ compression })
      await storage.write('big', data)
      const read = await storage.read('big')
      expect(read!.byteLength).toBe(data.byteLength)
      expect(Buffer.from(read!).equals(Buffer.from(data))).toBe(true)
    }
  })

  it('pages through SCAN and returns every key exactly once', async () => {
    const storage = scoped({ scanCount: 50 })
    const keys = Array.from({ length: 400 }, (_, index) => `item/${String(index).padStart(4, '0')}`)
    const pipeline = upstash.pipeline()
    for (const key of keys) pipeline.set(`${storage.keyPrefix}${key}`, 'b64:AAE=')
    await pipeline.exec()
    expect(await storage.list('item/')).toEqual(keys)
  })

  it('sets a native expiry and slides it on read', async () => {
    const storage = scoped({ ttlSeconds: 60, refreshTtlOnRead: true })
    await storage.write('k', bytes('v'))
    const key = `${storage.keyPrefix}k`
    expect(await upstash.pttl(key)).toBeGreaterThan(50_000)
    await upstash.pexpire(key, 5_000)
    expect(await storage.read('k')).toEqual(bytes('v'))
    expect(await upstash.pttl(key)).toBeGreaterThan(50_000)
  })

  it('removes a value when its expiry passes', async () => {
    const storage = scoped({ ttlSeconds: 1 })
    await storage.write('k', bytes('v'))
    expect(await storage.read('k')).toEqual(bytes('v'))
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    expect(await storage.read('k')).toBeNull()
    expect(await storage.list('')).toEqual([])
  })

  it.skipIf(!TCP_URL)('shares data between the REST client and a TCP client', async () => {
    const prefix = `${RUN_PREFIX}${randomUUID()}:`
    const overRest = new RedisStorage(upstash, { keyPrefix: prefix, compression: 'gzip' })
    const overTcp = new RedisStorage(tcp, { keyPrefix: prefix })
    const overTcpAsText = new RedisStorage(tcp, { keyPrefix: prefix, encoding: 'base64' })
    const data = Uint8Array.from({ length: 256 }, (_, index) => index)

    await overRest.write('from-rest', data)
    expect(await overTcp.read('from-rest')).toEqual(data)
    await overTcpAsText.write('from-tcp', data)
    expect(await overRest.read('from-tcp')).toEqual(data)
    expect(await overRest.list('')).toEqual(['from-rest', 'from-tcp'])
  })
})
