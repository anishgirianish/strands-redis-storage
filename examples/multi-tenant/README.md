# Tenant and environment isolation on one Redis

An agent platform serving many users has to keep one user's state out of
another user's results, and staging data out of production. This example
shows that with strands-redis-storage both are decisions made once, at
construction time, rather than a filter you have to remember on every call.

## How it works

Two mechanisms, both set once:

**`keyPrefix` separates applications and environments.** Every Redis key a
storage touches starts with its prefix, and its listings never return a key
outside it:

```ts
const production = new RedisStorage(redis, { keyPrefix: 'myapp:prod:' })
const staging = new RedisStorage(redis, { keyPrefix: 'myapp:staging:' })
```

**`namespace()` scopes a storage to one tenant.** The view it returns prefixes
every key and lists relative to itself, so code holding it has no way to name
a key outside it:

```ts
const alice = production.namespace('tenant/alice')
const bob = production.namespace('tenant/bob')
```

The script writes the same logical key, `memories/m1`, for two tenants in
production and for one of them in staging, then proves the boundaries: each
view lists and reads only its own value, an attempt to climb out with `..` is
rejected before Redis is called, and the raw Redis keys show three physically
distinct entries.

## Run it

```bash
docker run --rm -d --name agent-redis -p 6379:6379 valkey/valkey:8

npm install strands-redis-storage ioredis tsx
npx tsx multi-tenant.ts
```

```text
wrote memories/m1 for alice and bob in production, and for alice in staging

alice.list('')        -> ["memories/m1"]
bob.list('')          -> ["memories/m1"]
aliceStaging.list('') -> ["memories/m1"]

alice reads memories/m1        -> Alice drinks oat-milk lattes, decaf after noon
bob reads memories/m1          -> Bob drinks double espressos, no milk ever
aliceStaging reads memories/m1 -> test fixture for alice

alice.read('../bob/memories/m1') -> StorageKeyError
production.list('tenant/') -> ["tenant/alice/memories/m1","tenant/bob/memories/m1"]

raw Redis keys:
  example:multi-tenant:prod:tenant/alice/memories/m1
  example:multi-tenant:prod:tenant/bob/memories/m1
  example:multi-tenant:staging:tenant/alice/memories/m1

demo items cleaned up
```

In an application, hand each tenant's view to that tenant's agent:

```ts
const agent = new Agent({
  storage: production.namespace(`tenant/${tenantId}`),
  sessionManager: new SessionManager({ sessionId }),
})
```

## Scoping is not authorization

These boundaries guarantee that well-behaved application code cannot
accidentally cross tenants. They do not stop a caller who holds the Redis
credentials: anyone who can connect can read any key the credentials allow.
Keeping a hostile caller out belongs to Redis ACLs and your network. An ACL
user can be confined to one key prefix, as the repository README's
[Server requirements and permissions](../../README.md#server-requirements-and-permissions)
shows, which turns the environment boundary into one the server enforces.

Listing is also not partitioned the way reads are: `list()` iterates `SCAN`
over the whole database and keeps what matches, so one very large tenant makes
listing slower for every tenant on the same database.

## Clean up

The script deletes its own demo items. Stop the server when finished:

```bash
docker stop agent-redis
```
