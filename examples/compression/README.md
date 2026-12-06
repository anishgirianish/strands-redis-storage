# Smaller snapshots with gzip compression

Agent state is mostly JSON: message history, tool results, the same field
names over and over. It compresses well, and in Redis every byte stored is a
byte of RAM. This example turns compression on and measures what Redis
actually holds.

## How it works

One option on the storage:

```ts
const storage = new RedisStorage(redis, { compression: 'gzip' })
```

Values are gzipped on write and restored on read; callers see the same bytes
either way. Two properties make the setting safe to change at any time:

- **Each value records whether it was compressed.** A read never guesses, so
  a storage with compression off still reads compressed values, and the
  reverse. You can enable it on a store that already holds data.
- **A value that would not shrink is stored as it is.** Already-compressed or
  random data costs one extra byte, never more.

The script stores one conversation snapshot twice, with and without
compression, asks Redis for the size of each with `STRLEN`, reads the
compressed one back through a storage that has compression off, and finally
writes random bytes to show the no-penalty path.

## Run it

```bash
docker run --rm -d --name agent-redis -p 6379:6379 valkey/valkey:8

npm install strands-redis-storage ioredis tsx
npx tsx compression.ts
```

```text
snapshot: 47726 bytes of JSON (400 turns)
stored without compression: 47727 bytes
stored with gzip:           1295 bytes (2.7%)

read by a storage with compression off: identical = true

10000 random bytes with gzip on -> stored as 10001 bytes

demo items cleaned up
```

The one byte of difference between the JSON and the uncompressed stored value
is the format header that records how the value was stored.

The snapshot in this script repeats the same sentence on every turn, so it
compresses far better than a real conversation will. Expect a smaller saving
on real snapshots, and measure with your own data before sizing an instance
around it.

## When to turn it on

Compression trades CPU on every read and write for memory and network
transfer. It is worth it when snapshots are large (long conversations, big
tool results) or the server is remote; for small values on a local server the
saving is negligible.

## Clean up

The script deletes its own demo items. Stop the server when finished:

```bash
docker stop agent-redis
```
