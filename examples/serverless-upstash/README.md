# Agent storage over HTTP with Upstash

Serverless and edge functions cannot keep a TCP connection open between
invocations, and some runtimes cannot open one at all. The Upstash REST
client talks to Redis over HTTP instead. This example passes that client to
`RedisStorage` and gets the same storage, expiry and compression as over TCP.

## How it works

`RedisStorage` accepts the Upstash client like any other:

```ts
import { Redis } from '@upstash/redis'
import { RedisStorage } from 'strands-redis-storage'

const storage = new RedisStorage(Redis.fromEnv(), { ttlSeconds: 3600, refreshTtlOnRead: true })
```

One thing differs underneath. A REST API carries JSON, not raw bytes, so
through this client each value is stored as base64 text (`b64:...`) instead of
binary. That is chosen automatically, and it is invisible to callers: the
bytes you read are the bytes you wrote.

The script writes all 256 byte values, including ones that are not valid text,
and reads them back unchanged; prints the stored form; lists keys; and shows a
sliding TTL being restored by a read.

## Run it

Create a database at [Upstash](https://upstash.com/) and export its REST
credentials:

```bash
export UPSTASH_REDIS_REST_URL=https://<your-database>.upstash.io
export UPSTASH_REDIS_REST_TOKEN=<your-token>

npm install strands-redis-storage @upstash/redis tsx
npx tsx serverless-upstash.ts
```

```text
256 distinct byte values round-trip unchanged: true
stored form: b64:AAABAgMEBQYHCAkKCwwNDg8Q... (348 characters)
list session/s1/ -> ["session/s1/blob","session/s1/state"]
TTL before read: 60s
TTL after read:  3600s

demo items cleaned up
```

This is the output of a run against a hosted Upstash database.

## Sharing data with a TCP client

A TCP client (ioredis, node-redis) reads values written through Upstash
without any configuration. For the other direction, tell the TCP side to write
text too:

```ts
const overTcp = new RedisStorage(new IORedis(url), { encoding: 'base64' })
```

Without that, a TCP client writes raw bytes, which the REST client cannot
read.

## Things to know

Base64 makes each stored value about a third larger. Turning on
`compression: 'gzip'` usually more than pays that back for JSON snapshots.

Every operation is an HTTP request, and `list()` is one request per `SCAN`
page. Keep listings narrow, and prefer a TCP client where the runtime allows
one.

## Clean up

The script deletes its own demo items.
