/**
 * Smaller agent snapshots with transparent gzip compression.
 *
 * Agent state is mostly JSON: message history, tool results, repeated field
 * names. It compresses well, and in Redis every byte is a byte of RAM. With
 * `compression: 'gzip'` the storage compresses on write and decompresses on
 * read; callers see the same bytes either way.
 *
 * The script stores one conversation snapshot twice, with and without
 * compression, and compares what Redis actually holds. It then shows the two
 * properties that make the setting safe to change at any time: a reader with
 * compression off still reads compressed values, and a value that would not
 * shrink is stored as it is.
 *
 * Prerequisites:
 *   - A Redis or Valkey server (see README.md).
 *
 * Usage:
 *   npx tsx compression.ts
 */

import { randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'

import { Redis } from 'ioredis'
import { RedisStorage } from 'strands-redis-storage'

/** A snapshot shaped like a real one: many turns, repeated structure. */
function buildSnapshot(turns: number): Uint8Array {
  const messages = Array.from({ length: turns }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: 'text', text: `Turn ${index}: the quarterly report shows revenue up and churn down.` }],
  }))
  return new TextEncoder().encode(JSON.stringify({ schemaVersion: '1.0', messages }))
}

async function main(url: string): Promise<void> {
  const redis = new Redis(url)
  const keyPrefix = 'example:compression:'
  const plain = new RedisStorage(redis, { keyPrefix })
  const zipped = new RedisStorage(redis, { keyPrefix, compression: 'gzip' })

  const snapshot = buildSnapshot(400)
  await plain.write('snapshot/plain', snapshot)
  await zipped.write('snapshot/zipped', snapshot)

  // STRLEN is the number of bytes Redis holds for the value.
  const plainBytes = await redis.strlen(`${keyPrefix}snapshot/plain`)
  const zippedBytes = await redis.strlen(`${keyPrefix}snapshot/zipped`)
  console.log(`snapshot: ${snapshot.byteLength} bytes of JSON (400 turns)`)
  console.log(`stored without compression: ${plainBytes} bytes`)
  console.log(`stored with gzip:           ${zippedBytes} bytes (${((zippedBytes / plainBytes) * 100).toFixed(1)}%)`)

  // A reader that never enabled compression still reads the compressed value.
  const readBack = await plain.read('snapshot/zipped')
  console.log(`\nread by a storage with compression off: identical = ${Buffer.from(readBack!).equals(snapshot)}`)

  // Random bytes do not compress, so they are stored as they are: no size penalty.
  const random = new Uint8Array(randomBytes(10_000))
  await zipped.write('random', random)
  console.log(`\n10000 random bytes with gzip on -> stored as ${await redis.strlen(`${keyPrefix}random`)} bytes`)

  for (const key of ['snapshot/plain', 'snapshot/zipped', 'random']) await plain.delete(key)
  console.log('\ndemo items cleaned up')
  await redis.quit()
}

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
  },
})
await main(values.url)
