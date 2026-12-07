<div align="center">
  <h1>
    Strands Redis Storage
  </h1>

  <h2>
    Fast, shared agent storage on Redis and Valkey, in one line of configuration.
  </h2>

  <div align="center">
    <a href="https://github.com/anishgirianish/strands-redis-storage/actions/workflows/ci-typescript.yml"><img alt="TypeScript CI" src="https://github.com/anishgirianish/strands-redis-storage/actions/workflows/ci-typescript.yml/badge.svg"/></a>
    <a href="https://codecov.io/gh/anishgirianish/strands-redis-storage"><img alt="Coverage" src="https://codecov.io/gh/anishgirianish/strands-redis-storage/graph/badge.svg"/></a>
    <a href="https://github.com/anishgirianish/strands-redis-storage/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/anishgirianish/strands-redis-storage"/></a>
    <a href="https://www.npmjs.com/package/strands-redis-storage"><img alt="npm version" src="https://img.shields.io/npm/v/strands-redis-storage"/></a>
  </div>

  <p>
    <a href="https://strandsagents.com/">Strands Documentation</a>
    ◆ <a href="https://github.com/strands-agents/harness-sdk">Strands Agents SDK</a>
    ◆ <a href="typescript/">TypeScript Package</a>
    ◆ <a href="examples/">Examples</a>
  </p>
</div>

Strands Redis Storage is a [Redis](https://redis.io/) / [Valkey](https://valkey.io/) backend for the [Strands Agents](https://github.com/strands-agents/harness-sdk) SDK `Storage` interface. It implements the SDK's unified byte contract (`write` / `read` / `delete` / `list` / `namespace`), so a single Redis-backed instance serves Session Manager, the context manager's stash, context offloading, and any other subsystem that persists bytes. No per-subsystem code, and your agent's state lives in the Redis you already run.

This is a community package. It is not owned or supported by the Strands team.

| Directory | Package | Publishes to | Description |
|-----------|---------|--------------|-------------|
| `typescript/` | `strands-redis-storage` | npm | TypeScript implementation ([README](typescript/)) |

## Why Redis for agent storage

Agents are bursty and stateful, and their state is read on every turn. That is the workload Redis is usually already in the stack for.

- **State reads sit on the hot path of every turn.** An agent loads its session state before every model call. A Redis `GET` is one in-memory lookup, so storage does not become the reason an agent feels slow.
- **Any instance can pick up any session.** Processes behind a load balancer, workers in a queue, and functions that are recycled between invocations all see the same state, because none of it lives in the process.
- **Sessions that expire themselves.** A `ttlSeconds` on the storage becomes a Redis-native expiry on every key: the server removes stale sessions, with no cleanup job to run. `refreshTtlOnRead` turns it into a sliding window, so a session lives for as long as it is being used.
- **Atomic by construction.** Each write is a single `SET` that replaces the value and its expiry together. A reader sees the old value or the new one, never a partial write.
- **Listing that does not block the server.** `list(prefix)` iterates `SCAN` with a `MATCH` pattern and never issues `KEYS`, so it is safe on a production instance.
- **Works where your Redis is.** ioredis, iovalkey, node-redis and the Upstash REST client are all accepted, standalone or cluster, on self-hosted Redis or Valkey, Amazon ElastiCache, or Upstash. You pass in the client you already configured.
- **Isolation is a constructor argument.** A `keyPrefix` keeps applications and environments apart on one database, and `namespace()` scopes a storage to one tenant.

## Quick Start

Requires Node.js 22+ and a Redis or Valkey server. Install the package and the one client you use:

```bash
npm install strands-redis-storage @strands-agents/sdk ioredis
```

```typescript
import { Agent, SessionManager } from '@strands-agents/sdk'
import { Redis } from 'ioredis'
import { RedisStorage } from 'strands-redis-storage'

const storage = new RedisStorage(new Redis(process.env.REDIS_URL!))

// Persist the agent's session to Redis — nothing else to wire.
const agent = new Agent({ sessionManager: new SessionManager({ sessionId: 's1', storage }) })
await agent.invoke('Remember that my favorite color is blue.')
```

### One store for the whole agent

Set `storage` once on the `Agent` and every subsystem that accepts a `Storage` — session persistence, the context manager's stash — uses it, each under its own prefix (`session/`, `context/<session_id>/`). Storage passed directly to a subsystem still takes precedence. Agent-level storage is a shared backend, not a switch: session state persists only once you add a session manager, which then inherits the store. Needs `@strands-agents/sdk` 1.18.0 or later.

```typescript
import { Agent, SessionManager } from '@strands-agents/sdk'
import { Redis } from 'ioredis'
import { RedisStorage } from 'strands-redis-storage'

const storage = new RedisStorage(new Redis(process.env.REDIS_URL!), { ttlSeconds: 86_400 })

// One backend for the whole agent — subsystems without their own storage inherit it.
const agent = new Agent({
  storage,
  sessionManager: new SessionManager({ sessionId: 's1' }), // persists under session/
  contextManager: 'auto', // stashes message content under context/
})
```

### The byte contract, directly

```typescript
await storage.write('sessions/s1/state', data)
await storage.read('sessions/s1/state')
await storage.list('sessions/s1/')
```

More in the [TypeScript README](typescript/), including every option, the other clients, and the stored format.

## Examples

The [examples library](examples/) carries a runnable example for each capability: session resume across restarts, self-expiring and sliding TTL state, tenant and environment isolation, gzip compression, and storage over HTTP with Upstash. Each is a self-contained directory you can copy into your own project.

## Server requirements and permissions

**You own the server and the client.** The package never opens, configures or closes a connection: you construct the client with your TLS, authentication, retry and timeout settings, and hand it over. It needs no server-side setup — no modules, no scripts, no keyspace notifications — and stores every value as a plain Redis string.

**Commands.** The package issues exactly five commands: `SET` (with `PX` when a TTL is set), `GET`, `DEL`, `PEXPIRE` (only with `refreshTtlOnRead`), and `SCAN`. All five have been in Redis since 2.8 and are in every Valkey release; the automated test suite runs against Valkey 8, and the same suite has been run by hand against Redis 6.2, 7.2 and 8.

**Runtime permissions.** With Redis ACLs, least privilege is those five commands on the storage's key prefix:

```
ACL SETUSER agent on >your-password ~strands:* +get +set +del +pexpire +scan
```

Replace `strands:` with your `keyPrefix`. Drop `+pexpire` if you do not use `refreshTtlOnRead`. This rule was checked with ioredis and node-redis against Valkey 8: reads, writes, listing and deletes succeed, and a write outside the prefix is refused with `NOPERM`. The client libraries issue a few commands of their own while connecting; ioredis logs a warning that its ready check (`INFO`) was skipped, which you can silence with `+info` or `enableReadyCheck: false`. Cluster clients also need `+cluster|slots` or `+cluster|shards` to discover the topology.

**Key patterns do not restrict `SCAN`.** `SCAN` takes no key argument, so a user allowed to run it can see the names (not the values) of every key in the database. `RedisStorage` only ever returns keys under its own prefix, but if key names themselves are sensitive, give agent storage its own logical database or instance.

**Memory and eviction.** Redis holds values in RAM. If the instance runs with a `maxmemory` eviction policy such as `allkeys-lru`, the server may drop session keys under memory pressure before their TTL; use a `volatile-*` policy with `ttlSeconds`, or `noeviction`, if sessions must not disappear early. Persistence (RDB / AOF) and replication are server settings and work unchanged.

## Features

- **One key, one Redis string.** The `/`-separated key sits behind a configurable prefix, so point operations are single `SET` / `GET` / `DEL` commands and listing is a `SCAN ... MATCH`. No secondary index to maintain and nothing to go stale.
- **Native TTL.** `ttlSeconds` sets a Redis expiry on every write, and a per-write `ttlSeconds` overrides it. Expired values are gone from `read` and `list` at the moment they expire; there is no lag to cover.
- **Sliding sessions.** `refreshTtlOnRead` resets a value's expiry on every read.
- **Optional gzip compression.** Each value records whether it was compressed, so reads are correct regardless of the setting, the setting can change at any time, and values that do not shrink are stored uncompressed.
- **Binary-safe.** Bytes round-trip exactly, including empty values, null bytes and data that is not valid text. Over the Upstash REST client, which cannot carry raw bytes, the same value is stored as base64 text, and TCP clients read both forms.
- **Redis Cluster.** Only single-key commands are used, so no hash tags are needed; `list()` runs `SCAN` on every primary and merges the results.
- **Multi-tenant prefixes.** A constructor-bound `keyPrefix` namespaces every key, and `namespace()` returns a scoped view that lists relative to its own prefix. Wildcard characters in keys and prefixes are escaped, so they never match more than themselves.
- **Same key rules as the SDK.** Redundant slashes collapse, and empty keys, `..` segments and backslashes are rejected, exactly as in the SDK's shipped backends. The test suite compares behaviour against the SDK's `InMemoryStorage`.
- **Typed errors.** Everything thrown is the SDK's `StorageError`; `StorageKeyError` and `StorageConfigError` subclasses tell a caller mistake from a backend failure, and a driver failure keeps the driver's error as `cause`.
- **No runtime dependencies.** Clients are recognized by shape and never imported, so the drivers are optional peer dependencies and you install only the one you use. Any other client plugs in by implementing the six-method `RedisCommands` interface.

## Things to know

- **`list()` cost grows with the database, not with the matches.** `SCAN` never blocks the server, but it walks the whole keyspace. On a large shared instance, give agent storage its own logical database or instance.
- **A session is several keys.** The latest snapshot, a manifest and optional history are written at different moments, so with a TTL they do not all expire at the same instant, and `refreshTtlOnRead` extends only the keys that are read. Choose a `ttlSeconds` comfortably longer than the longest gap you expect within a session.
- **One writer per session.** Each write is atomic, but nothing stops two processes saving the same session at the same moment, with the later one winning. If the same session can be invoked concurrently, guard it with a lock.
- **Not interchangeable with the Python Redis and Valkey session managers.** Those store sessions in a different layout; data written by one cannot be read by the other.

## Releases

The npm package publishes from `typescript/` under the name `strands-redis-storage`. A release is cut by publishing a GitHub Release whose tag carries the language prefix (`typescript-v0.1.0`); [release-please](https://github.com/googleapis/release-please) opens the release pull request from the Conventional Commits merged to `main`. Publishing uses npm trusted publishing, so every release carries a provenance attestation and no token is stored in the repository. The workflow only stages a version on npm; it becomes public when a maintainer approves it on npmjs.com with two-factor authentication.

## Development

```bash
cd typescript
npm ci
npm run check        # format + lint + type-check + unit tests
npm run build
npm run test:integ   # integration tests; needs Docker
```

Unit tests are offline: they run the storage against in-memory fakes of each client library. The integration suite runs the same contract tests through the real ioredis, iovalkey, node-redis and `@upstash/redis` clients against a standalone Valkey, a three-primary Valkey cluster and an Upstash-compatible REST proxy, which it starts with Docker Compose and removes afterwards. A separate opt-in suite, `test/integ/hosted-upstash.test.ts`, runs the contract tests against a hosted Upstash database over both its REST API and its TLS endpoint when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set; it is skipped otherwise. Amazon ElastiCache is not part of any automated run.

## Contributing ❤️

We welcome contributions! See our [Contributing Guide](CONTRIBUTING.md) for details on:
- Reporting bugs & features
- Development setup
- Contributing via Pull Requests
- Code of Conduct
- Reporting of security issues

## License

This project is licensed under the Apache License 2.0 - see the [LICENSE](LICENSE) file for details.

## Security

See [SECURITY](SECURITY.md) for how to report a vulnerability.
