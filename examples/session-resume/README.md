# Resume a session after a restart

An agent holds its conversation in process memory, so a deploy, a crash, or a
serverless environment being recycled ends the conversation. This example
persists the agent's state to Redis through `SessionManager`, so a brand-new
process picks up exactly where the last one stopped.

## How it works

`SessionManager` snapshots the agent after each invocation and writes the
snapshot through the `Storage` contract. Handing it a `RedisStorage` makes
Redis the backend:

```ts
const storage = new RedisStorage(new Redis(url))
const session = new SessionManager({ sessionId: 'session-resume-demo', storage })
const agent = new Agent({ sessionManager: session })
```

When the agent initializes, the manager looks for the latest snapshot under the
session id and restores it if present. That is the whole resume mechanism:
there is no separate restore call, and no difference between the code for the
first run and the hundredth.

Everything the manager writes sits under the session id, so one Redis serves
any number of sessions:

```text
strands:session-resume-demo/scopes/agent/<agentId>/snapshots/snapshot_latest.json
```

## Run it

Start a server (once) and provide credentials for your model. With no model
configured, the Strands SDK uses its default Amazon Bedrock model:

```bash
docker run --rm -d --name agent-redis -p 6379:6379 valkey/valkey:8

npm install @strands-agents/sdk strands-redis-storage ioredis tsx
```

Tell the agent something, then let the process exit:

```bash
npx tsx session-resume.ts tell "My rental car is a blue Nissan Micra, parked in bay 42"
```

Ask about it from a completely new process:

```bash
npx tsx session-resume.ts ask "What car am I driving and where is it parked?"
```

The second process starts with nothing in memory. Its answer comes from the
snapshot in Redis.

This example calls a model, so its output depends on the model you run it
with and no sample is shown here. The save-and-resume behaviour itself is
covered by the package's test suite, which drives a real `Agent` and
`SessionManager` through this exact flow with a scripted model.

## Why Redis here

Session state sits on the hot path of every agent turn: it is loaded before
each model call. A Redis `GET` is a single in-memory lookup, and because the
state lives outside the process, any instance behind a load balancer can serve
the next turn of any session.

Add `ttlSeconds` to the storage and abandoned sessions clean themselves up;
see [ttl-sessions](../ttl-sessions/).

## Clean up

```bash
docker stop agent-redis
```
