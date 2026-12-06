# Self-expiring agent state

Ephemeral state accumulates fast in agent systems: anonymous visitor
sessions, one-off tool scratch space, verification codes. Without a retention
mechanism, someone ends up writing a cleanup job. This example shows retention
as a constructor argument, in two flavours: a fixed lifetime, and a sliding
one that lasts for as long as the state keeps being used.

## How it works

**A fixed TTL.** `ttlSeconds` makes every write carry a Redis-native expiry.
The server removes the key when the time is up; nothing in your application
has to run:

```ts
const fixed = new RedisStorage(redis, { ttlSeconds: 4 })
```

**A sliding TTL.** Adding `refreshTtlOnRead` resets the expiry on every read,
so the clock only runs while the value is idle:

```ts
const sliding = new RedisStorage(redis, { ttlSeconds: 4, refreshTtlOnRead: true })
```

The script writes one value of each kind and a third with no TTL at all, then
watches them. It keeps reading the sliding value through a storage with
`refreshTtlOnRead`, and reads the fixed one through a storage without it.

## Run it

```bash
docker run --rm -d --name agent-redis -p 6379:6379 valkey/valkey:8

npm install strands-redis-storage ioredis tsx
npx tsx ttl-sessions.ts
```

```text
wrote g1/cart (fixed 4s), g2/cart (sliding 4s), g1/consent (no TTL)
list guest/ -> ["guest/g1/cart","guest/g1/consent","guest/g2/cart"]
redis PTTL g1/cart -> 4000 ms
redis PTTL g1/consent -> -1 (-1 means no expiry)

after 3s:
  fixed   g1/cart -> "3 items, checkout not started"
  sliding g2/cart -> "1 item, browsing"   (read restarts its clock)

after 6s:
  fixed   g1/cart -> null
  sliding g2/cart -> "1 item, browsing"   (read restarts its clock)

stop reading g2/cart and wait 5s...
  sliding g2/cart -> null
  durable g1/consent -> "cookie banner accepted v3"
list guest/ -> ["guest/g1/consent"]

demo items cleaned up (expired items were removed by Redis)
```

At six seconds the fixed value is gone and the sliding one, written at the
same moment with the same TTL, is still there because it was read at three
seconds. Once the reads stop, it expires too. The value with no TTL is
untouched throughout, and `list` only ever shows what is still alive.

## Things to know

The expiry belongs to the key, not to the session. A session is several keys
written at different moments, so they do not all expire at the same instant,
and a sliding TTL extends only the keys that are actually read. Choose a
`ttlSeconds` comfortably longer than the longest gap you expect within a
session.

A per-write TTL overrides the default for one value:

```ts
await storage.write('codes/login', data, { ttlSeconds: 300 })
```

## Why Redis here

Expiry is a first-class Redis feature: the server tracks it per key and
removes expired keys itself. There is no reaper to schedule, no scan for stale
rows, and no window in which an expired value is still returned.

## Clean up

The script deletes the one value that does not expire. Stop the server when
finished:

```bash
docker stop agent-redis
```
