/**
 * Many tenants and environments on one Redis, with no crossover.
 *
 * Two mechanisms, both set once at construction time:
 *   - `keyPrefix` separates applications or environments sharing a database
 *     (staging and production here);
 *   - `namespace()` scopes a storage to one tenant inside an environment.
 *
 * The script writes the same logical key, `memories/m1`, for two tenants in
 * two environments, then proves the boundaries: every view lists and reads
 * only its own data, a tenant's view cannot name a key outside itself, and the
 * raw Redis keys show where each value physically lives.
 *
 * Prerequisites:
 *   - A Redis or Valkey server (see README.md).
 *
 * Usage:
 *   npx tsx multi-tenant.ts
 */

import { parseArgs } from 'node:util'

import { Redis } from 'ioredis'
import { RedisStorage, StorageKeyError } from 'strands-redis-storage'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

async function main(url: string): Promise<void> {
  const redis = new Redis(url)

  // One storage per environment: nothing written through one is visible to the other.
  const production = new RedisStorage(redis, { keyPrefix: 'example:multi-tenant:prod:' })
  const staging = new RedisStorage(redis, { keyPrefix: 'example:multi-tenant:staging:' })

  // One view per tenant. This is what you hand to that tenant's agent.
  const alice = production.namespace('tenant/alice')
  const bob = production.namespace('tenant/bob')
  const aliceStaging = staging.namespace('tenant/alice')

  await alice.write('memories/m1', encoder.encode('Alice drinks oat-milk lattes, decaf after noon'))
  await bob.write('memories/m1', encoder.encode('Bob drinks double espressos, no milk ever'))
  await aliceStaging.write('memories/m1', encoder.encode('test fixture for alice'))
  console.log('wrote memories/m1 for alice and bob in production, and for alice in staging\n')

  console.log(`alice.list('')        -> ${JSON.stringify(await alice.list(''))}`)
  console.log(`bob.list('')          -> ${JSON.stringify(await bob.list(''))}`)
  console.log(`aliceStaging.list('') -> ${JSON.stringify(await aliceStaging.list(''))}\n`)

  console.log(`alice reads memories/m1        -> ${decoder.decode((await alice.read('memories/m1'))!)}`)
  console.log(`bob reads memories/m1          -> ${decoder.decode((await bob.read('memories/m1'))!)}`)
  console.log(`aliceStaging reads memories/m1 -> ${decoder.decode((await aliceStaging.read('memories/m1'))!)}\n`)

  // A tenant view cannot climb out of its namespace: `..` is rejected before Redis is called.
  try {
    await alice.read('../bob/memories/m1')
  } catch (error: unknown) {
    console.log(`alice.read('../bob/memories/m1') -> ${error instanceof StorageKeyError ? 'StorageKeyError' : error}`)
  }

  // The environment-level storage sees every tenant in that environment, and only that environment.
  console.log(`production.list('tenant/') -> ${JSON.stringify(await production.list('tenant/'))}`)

  // Underneath: the raw Redis keys.
  const raw = (await redis.keys('example:multi-tenant:*')).sort()
  console.log(`\nraw Redis keys:\n  ${raw.join('\n  ')}`)

  await alice.delete('memories/m1')
  await bob.delete('memories/m1')
  await aliceStaging.delete('memories/m1')
  console.log('\ndemo items cleaned up')
  await redis.quit()
}

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
  },
})
await main(values.url)
