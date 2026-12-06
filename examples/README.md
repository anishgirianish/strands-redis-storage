# Examples

Runnable, self-contained examples for strands-redis-storage. Each directory
stands alone: a walkthrough README, one script, and nothing shared, so you can
copy a directory into your own project and start from there. Where a README
shows sample output, it is the actual output of a run against Valkey 8.

## Start here

| | Example | What it shows | The Redis angle |
|---|---|---|---|
| 🔄 | [session-resume](./session-resume/) | A conversation survives a restart: a brand-new process picks up the thread from a persisted snapshot | One `GET` on the hot path of every agent turn |
| ⏳ | [ttl-sessions](./ttl-sessions/) | Ephemeral state that expires itself, on a fixed or a sliding clock, with no cleanup job to write | Native key expiry: set on write, enforced by the server |
| 🏢 | [multi-tenant](./multi-tenant/) | Tenants and environments share one Redis; listings and reads provably never cross the boundary | Key prefixes and namespaced views |
| 🗜️ | [compression](./compression/) | A conversation snapshot stored in a fraction of the memory, readable with compression on or off | Fewer bytes of RAM per session |
| ☁️ | [serverless-upstash](./serverless-upstash/) | The same storage over HTTP, for functions that cannot hold a TCP connection | The Upstash REST client, with binary data intact |

If you are new to the package, run them in that order: each example
introduces one capability.

## Picking by problem

- "My agent forgets everything on redeploy" → [session-resume](./session-resume/)
- "Anonymous sessions are piling up in my Redis" → [ttl-sessions](./ttl-sessions/)
- "A session should stay alive while the user is active" → [ttl-sessions](./ttl-sessions/)
- "One Redis, many customers, zero crossover" → [multi-tenant](./multi-tenant/)
- "Staging and production share an instance" → [multi-tenant](./multi-tenant/)
- "Agent state is eating my Redis memory" → [compression](./compression/)
- "I deploy to Lambda / Vercel / Workers" → [serverless-upstash](./serverless-upstash/)

## Running the examples

Every example except serverless-upstash needs a Redis or Valkey server
reachable over TCP. One command starts a local one:

```bash
docker run --rm -d --name agent-redis -p 6379:6379 valkey/valkey:8
```

The scripts read the server address from `--url` or `REDIS_URL`, and default
to `redis://127.0.0.1:6379`.

```bash
npm install @strands-agents/sdk strands-redis-storage ioredis tsx
cd ttl-sessions
npx tsx ttl-sessions.ts
```

Only session-resume invokes a model. It uses the agent's default model, which
in the Strands SDK is Amazon Bedrock, so it needs credentials for that; the
other examples exercise the storage directly and need nothing but Redis.

Each example writes under its own `example:<name>:` key prefix and deletes
what it wrote, so it is safe to run against a server that holds other data.

## Contributing an example

Keep the shape: one directory, one README that a reader can follow without
running anything, one script that runs end to end against a real server, and
no imports from sibling examples. If it shows something the table above
doesn't already cover, we'd love to see it.
