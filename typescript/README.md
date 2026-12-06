# strands-redis-storage

A **Redis / Valkey `Storage` backend** for the [Strands Agents](https://github.com/strands-agents/harness-sdk) TypeScript SDK.

It implements the SDK's unified byte `Storage` interface (`write` / `read` / `delete` / `list` / `namespace`), so one
Redis-backed instance can be passed to **Session Manager**, the context manager's stash, context offloading, and any
other subsystem that persists bytes — no per-subsystem code. On top of the byte contract it adds Redis-native TTL,
sliding expiry on read, and optional gzip compression.

This is a community package. It is not owned or supported by the Strands team.

## Install

```bash
npm install strands-redis-storage @strands-agents/sdk
# plus the one Redis client you use:
npm install ioredis            # or: iovalkey, redis, @upstash/redis
```

Requires Node.js 22+. The package is ESM-only, like the SDK. The Redis clients are **optional peer dependencies** and are
never imported — the client you pass in is recognized by its shape — so you install only the one you use, and the
package has no runtime dependencies of its own.

## Server

Any Redis or Valkey server, standalone or cluster, self-hosted or managed. Nothing to provision: no modules, no
scripts, no keyspace configuration. You own the client: the package never opens, configures or closes a connection.
A least-privilege ACL rule is in the repository README's
[Server requirements and permissions](https://github.com/anishgirianish/strands-redis-storage#server-requirements-and-permissions).

## Quick start — session persistence, zero custom code

```ts
import { Agent, SessionManager } from '@strands-agents/sdk'
import { Redis } from 'ioredis'
import { RedisStorage } from 'strands-redis-storage'

const storage = new RedisStorage(new Redis(process.env.REDIS_URL!))
const agent = new Agent({ sessionManager: new SessionManager({ sessionId: 's1', storage }) })
// sessions now persist to Redis — nothing else to wire.
```

The same instance backs any subsystem that accepts a `Storage` — for example, the context manager's
stash (`@strands-agents/sdk` 1.18.0 or later):

```ts
import { Agent, SessionManager } from '@strands-agents/sdk'

const agent = new Agent({ storage, sessionManager: new SessionManager({ sessionId: 's1' }), contextManager: 'auto' })
```

The session manager writes under `session/<sessionId>/` and the stash under `context/<sessionId>/` in the agent's
`storage`. A session manager deletes the stash with the session; without one, each run gets a new session ID, so set
`ttlSeconds` to expire old stashes.

## Clients

```ts
// ioredis or iovalkey — standalone or Cluster
import { Redis, Cluster } from 'ioredis'
new RedisStorage(new Redis('redis://localhost:6379'))
new RedisStorage(new Cluster([{ host: 'node-1', port: 6379 }]))

// node-redis v5 or later — createClient or createCluster
import { createClient } from 'redis'
new RedisStorage(await createClient({ url: 'redis://localhost:6379' }).connect())

// @upstash/redis — HTTP, for serverless and edge functions
import { Redis as Upstash } from '@upstash/redis'
new RedisStorage(Upstash.fromEnv())
```

| Client                | Notes                                                                                                                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ioredis`, `iovalkey` | The client's own `keyPrefix` option is honoured, including in `list()`.                                                                                                     |
| `redis` (node-redis)  | v5 or later. A v4 client is rejected with a message saying so.                                                                                                              |
| `@upstash/redis`      | Values are stored as base64 text, because a REST API cannot carry raw bytes. Only web-standard APIs are used on this path. Works with `automaticDeserialization` on or off. |
| anything else         | Pass an object implementing the exported `RedisCommands` interface (six methods).                                                                                           |

## Direct byte usage

```ts
import { Redis } from 'ioredis'
import { RedisStorage } from 'strands-redis-storage'

const store = new RedisStorage(new Redis(process.env.REDIS_URL!))

await store.write('sessions/s1/snapshot.json', new TextEncoder().encode('{"turn":1}'))
const bytes = await store.read('sessions/s1/snapshot.json') // Uint8Array | null

// list by string prefix -> SCAN with a MATCH pattern, sorted ascending
const keys = await store.list('sessions/s1/')

// '' lists every key this storage owns; keys outside its keyPrefix are never returned
const everything = await store.list('')

await store.delete('sessions/s1/snapshot.json')

// namespaced view (keys transparently prefixed); nesting composes
const s1 = store.namespace('sessions/s1')
await s1.write('scopes/agent/a1/x', bytes ?? new Uint8Array())
```

Keys are `/`-separated paths and follow the same rules as the SDK's shipped backends: runs of `/` collapse, leading and
trailing slashes are stripped, and empty keys, `..` segments and backslashes are rejected. Characters Redis treats as
wildcards (`*`, `?`, `[`, `]`) are escaped, so they only ever match themselves.

## Key prefix

```ts
new RedisStorage(redis, { keyPrefix: 'myapp:prod:' }) // default 'strands:'
```

Every Redis key is `<keyPrefix><namespace/><key>`, for example
`strands:session/s1/scopes/agent/default/snapshots/snapshot_latest.json`. The prefix lets several applications or
environments share one database, and it is what keeps `list('')` from returning keys this storage does not own. On Redis
Cluster, a prefix with a hash tag (`'{myapp}:'`) keeps all keys in one slot; that is optional, because only single-key
commands are used.

## TTL (optional)

```ts
new RedisStorage(redis, { ttlSeconds: 86_400 }) // 1 day
// per-write override:
await store.write('sessions/tmp/x', data, { ttlSeconds: 3_600 })
```

Each write sets a Redis-native expiry (`SET ... PX`), so the server removes the value when the time is up and `read` /
`list` stop returning it at that moment. Rewriting a value restarts its clock. A per-write `ttlSeconds` also works on
an instance with no default.

### Sliding sessions

```ts
new RedisStorage(redis, { ttlSeconds: 1_800, refreshTtlOnRead: true })
```

With `refreshTtlOnRead`, every `read` also resets the value's expiry to `ttlSeconds`, so state lives for as long as it
keeps being used and expires after a quiet period. `list()` does not extend anything.

A session is several keys (the latest snapshot, a manifest, optional history) written at different moments, so they do
not all expire at the same instant, and only the keys that are actually read are extended. Choose a `ttlSeconds`
comfortably longer than the longest gap you expect within a session.

## Compression (optional)

```ts
new RedisStorage(redis, { compression: 'gzip' })
```

Transparent gzip, applied on write and reversed on read. Each value records whether it was compressed, so reads are
correct regardless of the current setting — you can turn it on or off at any time — and values that don't shrink are
stored uncompressed. A payload that is itself a gzip file is returned untouched.

## Redis Cluster

Pass an ioredis `Cluster` or a node-redis `createCluster` client. Point operations are single-key commands, routed by
the client as usual. `SCAN` is answered by one node at a time, so `list()` runs it on every primary and merges the
results.

## Stored format

Each value is one Redis string: a format byte (`0x00` raw, `0x01` gzip) followed by the payload. With
`encoding: 'base64'` — the default, and the only option, for `@upstash/redis` — the same bytes are stored as the text
`b64:<base64>`. TCP clients read both forms, so set `encoding: 'base64'` on a TCP client only when the same data is
also accessed over Upstash REST.

Values are not meant to be read or written by other tools. A value this package did not write is reported as a
`StorageError` rather than returned.

## Errors

Everything thrown is a `StorageError` from `@strands-agents/sdk`, so existing handling keeps working. Two exported
subclasses tell a caller mistake from a backend failure:

| Error                  | Meaning                                                            |
| ---------------------- | ------------------------------------------------------------------ |
| `StorageKeyError`      | The key or prefix is invalid. No Redis command was sent.           |
| `StorageConfigError`   | Unsupported client, or an invalid option.                          |
| `StorageError` (plain) | Redis or the network failed. The driver's own error is on `cause`. |

## Configuration reference

| Option             | Purpose                                                                             |
| ------------------ | ----------------------------------------------------------------------------------- |
| `keyPrefix`        | Prefix prepended to every Redis key (default `'strands:'`)                          |
| `ttlSeconds`       | Redis-native expiry set on every write (default: none)                              |
| `refreshTtlOnRead` | Reset the expiry to `ttlSeconds` on every read; requires `ttlSeconds` (default off) |
| `compression`      | `'gzip'` \| `'none'` (default `'none'`)                                             |
| `encoding`         | `'binary'` \| `'base64'` (default by client: `'base64'` for `@upstash/redis`)       |
| `scanCount`        | `COUNT` hint for each `SCAN` issued by `list()` (default `1000`)                    |

`write(key, data, { ttlSeconds })` overrides the TTL for one value.

## Things to know

- **`list()` cost grows with the database, not with the matches.** `SCAN` never blocks the server, but it walks the
  whole keyspace. On a large shared instance, give agent storage its own logical database or instance.
- **One writer per session.** Each write is atomic, but nothing stops two processes saving the same session at the same
  moment, with the later one winning. If the same session can be invoked concurrently, guard it with a lock.
- **Eviction can pre-empt TTL.** With a `maxmemory` policy such as `allkeys-lru`, the server may drop keys under memory
  pressure before they expire.
- **Not interchangeable with the Python Redis and Valkey session managers,** which use a different layout.

## Examples

Runnable examples for every capability, from session resume to storage over HTTP with Upstash, live in the
[examples library](https://github.com/anishgirianish/strands-redis-storage/tree/main/examples).

## License

Apache-2.0
