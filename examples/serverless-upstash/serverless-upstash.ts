/**
 * Agent storage over HTTP with the Upstash REST client.
 *
 * Serverless and edge functions cannot hold a TCP connection open between
 * invocations, and some runtimes cannot open one at all. `@upstash/redis`
 * talks to Redis over HTTP instead, and `RedisStorage` accepts it like any
 * other client: same four-method contract, same expiry and compression.
 *
 * The one difference is the stored form. A REST API cannot carry raw bytes,
 * so through this client values are stored as base64 text. The script shows
 * binary data surviving the round trip unchanged, shows the stored form, and
 * shows a sliding session TTL working over HTTP.
 *
 * Prerequisites:
 *   - An Upstash Redis database, with UPSTASH_REDIS_REST_URL and
 *     UPSTASH_REDIS_REST_TOKEN set (see README.md).
 *
 * Usage:
 *   npx tsx serverless-upstash.ts
 */

import { Redis } from '@upstash/redis'
import { RedisStorage } from 'strands-redis-storage'

async function main(): Promise<void> {
  // Reads UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN. There is no connection to close.
  const redis = Redis.fromEnv()
  const keyPrefix = 'example:serverless-upstash:'
  const storage = new RedisStorage(redis, { keyPrefix, ttlSeconds: 3600, refreshTtlOnRead: true, compression: 'gzip' })

  // Every byte value, including ones that are not valid text.
  const binary = Uint8Array.from({ length: 256 }, (_, index) => index)
  await storage.write('session/s1/blob', binary)
  const readBack = await storage.read('session/s1/blob')
  console.log(`256 distinct byte values round-trip unchanged: ${Buffer.from(readBack!).equals(Buffer.from(binary))}`)

  // What Redis holds is text. automaticDeserialization is irrelevant: it is never valid JSON.
  const stored = await redis.get<string>(`${keyPrefix}session/s1/blob`)
  console.log(`stored form: ${stored!.slice(0, 28)}... (${stored!.length} characters)`)

  await storage.write('session/s1/state', new TextEncoder().encode(JSON.stringify({ turn: 1 })))
  console.log(`list session/s1/ -> ${JSON.stringify(await storage.list('session/s1/'))}`)

  // Sliding expiry: shorten the TTL behind the storage's back, then read. The read restores it.
  await redis.expire(`${keyPrefix}session/s1/state`, 60)
  console.log(`TTL before read: ${await redis.ttl(`${keyPrefix}session/s1/state`)}s`)
  await storage.read('session/s1/state')
  console.log(`TTL after read:  ${await redis.ttl(`${keyPrefix}session/s1/state`)}s`)

  await storage.delete('session/s1/blob')
  await storage.delete('session/s1/state')
  console.log('\ndemo items cleaned up')
}

await main()
