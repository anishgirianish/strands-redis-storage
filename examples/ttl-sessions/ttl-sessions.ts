/**
 * Self-expiring agent state with Redis-native key expiry.
 *
 * Ephemeral state accumulates fast in agent systems: anonymous visitor
 * sessions, one-off tool scratch space, verification codes. Without a
 * retention mechanism, someone ends up writing a cleanup job. With this
 * package, retention is a constructor argument: every write sets a Redis
 * expiry on the key, and the server removes it when the time is up.
 *
 * The script shows both modes side by side:
 *   - a fixed TTL: the value disappears `ttlSeconds` after it was written;
 *   - a sliding TTL (`refreshTtlOnRead`): each read restarts the clock, so the
 *     value lives for as long as it keeps being used, then disappears.
 * A third value, written with no TTL, is untouched throughout.
 *
 * Prerequisites:
 *   - A Redis or Valkey server (see README.md).
 *
 * Usage:
 *   npx tsx ttl-sessions.ts
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { Redis } from 'ioredis'
import { RedisStorage } from 'strands-redis-storage'

const TTL_SECONDS = 4

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function show(data: Uint8Array | null): string {
  return data === null ? 'null' : JSON.stringify(decoder.decode(data))
}

async function main(url: string): Promise<void> {
  const redis = new Redis(url)
  const keyPrefix = 'example:ttl-sessions:'

  // Three views of the same key space, differing only in retention.
  const fixed = new RedisStorage(redis, { keyPrefix, ttlSeconds: TTL_SECONDS })
  const sliding = new RedisStorage(redis, { keyPrefix, ttlSeconds: TTL_SECONDS, refreshTtlOnRead: true })
  const durable = new RedisStorage(redis, { keyPrefix })

  await fixed.write('guest/g1/cart', encoder.encode('3 items, checkout not started'))
  await sliding.write('guest/g2/cart', encoder.encode('1 item, browsing'))
  await durable.write('guest/g1/consent', encoder.encode('cookie banner accepted v3'))
  console.log(`wrote g1/cart (fixed ${TTL_SECONDS}s), g2/cart (sliding ${TTL_SECONDS}s), g1/consent (no TTL)`)
  console.log(`list guest/ -> ${JSON.stringify(await durable.list('guest/'))}`)

  // The expiry is Redis's own: PTTL on the raw key shows the server counting down.
  console.log(`redis PTTL g1/cart -> ${await redis.pttl(`${keyPrefix}guest/g1/cart`)} ms`)
  console.log(`redis PTTL g1/consent -> ${await redis.pttl(`${keyPrefix}guest/g1/consent`)} (-1 means no expiry)`)

  // Keep reading the sliding value past the point where a fixed TTL would have expired it.
  for (let elapsed = 3; elapsed <= 6; elapsed += 3) {
    await sleep(3000)
    console.log(`\nafter ${elapsed}s:`)
    console.log(`  fixed   g1/cart -> ${show(await durable.read('guest/g1/cart'))}`)
    console.log(`  sliding g2/cart -> ${show(await sliding.read('guest/g2/cart'))}   (read restarts its clock)`)
  }

  console.log(`\nstop reading g2/cart and wait ${TTL_SECONDS + 1}s...`)
  await sleep((TTL_SECONDS + 1) * 1000)
  console.log(`  sliding g2/cart -> ${show(await durable.read('guest/g2/cart'))}`)
  console.log(`  durable g1/consent -> ${show(await durable.read('guest/g1/consent'))}`)
  console.log(`list guest/ -> ${JSON.stringify(await durable.list('guest/'))}`)

  await durable.delete('guest/g1/consent')
  console.log('\ndemo items cleaned up (expired items were removed by Redis)')
  await redis.quit()
}

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
  },
})
await main(values.url)
