/**
 * Resume a conversation after a restart, with session state in Redis.
 *
 * Run 1 tells the agent a fact and exits, taking the process (and all in-memory
 * state) with it. Run 2 constructs a brand-new agent with the same session id
 * and asks about the fact. The answer comes from the snapshot that
 * `SessionManager` persisted to Redis, not from anything held in memory.
 *
 * Prerequisites:
 *   - A Redis or Valkey server (see README.md).
 *   - Credentials for the agent's model. With no model configured, the SDK
 *     uses its default Amazon Bedrock model.
 *
 * Usage:
 *   npx tsx session-resume.ts tell "My rental car is a blue Nissan Micra"
 *   npx tsx session-resume.ts ask "What car am I driving?"
 */

import { parseArgs } from 'node:util'

import { Agent, SessionManager } from '@strands-agents/sdk'
import { Redis } from 'ioredis'
import { RedisStorage } from 'strands-redis-storage'

const SESSION_ID = 'session-resume-demo'

/**
 * Construct an agent whose session state lives in Redis.
 *
 * A new process starts with no in-memory state; if a snapshot for
 * SESSION_ID exists in Redis, the session manager restores it here.
 */
function buildAgent(redis: Redis): Agent {
  const storage = new RedisStorage(redis)
  const session = new SessionManager({ sessionId: SESSION_ID, storage })
  return new Agent({ sessionManager: session })
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      url: { type: 'string', default: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
    },
    allowPositionals: true,
  })

  const [verb, message] = positionals
  if ((verb !== 'tell' && verb !== 'ask') || message === undefined) {
    console.error('usage: npx tsx session-resume.ts [--url REDIS_URL] {tell,ask} message')
    process.exit(2)
  }

  // The client is yours: RedisStorage never opens or closes it.
  const redis = new Redis(values.url)
  try {
    await buildAgent(redis).invoke(message)
  } finally {
    await redis.quit()
  }
}

await main()
