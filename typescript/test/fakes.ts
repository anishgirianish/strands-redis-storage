// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

/**
 * In-memory stand-ins for a Redis server and for each supported client library, so the
 * unit tests run offline.
 *
 * The fakes model the behaviour the adapters depend on, including the awkward parts:
 * ioredis and node-redis stringify a plain `Uint8Array`, node-redis returns text unless a
 * type mapping asks for bytes, the Upstash client JSON-parses replies, `SCAN` pages by
 * keys examined (so pages can be empty) and may return a key twice, and a cluster
 * answers `SCAN` one node at a time. The integration tests under test/integ check the
 * same behaviour against the real libraries and servers.
 */

interface Entry {
  value: Buffer
  expiresAt: number | undefined
}

/** Translates a Redis glob pattern (`*`, `?`, `[...]`, `\` escapes) to a regular expression. */
function globToRegExp(pattern: string): RegExp {
  const escape = (char: string): string => char.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!
    if (char === '\\' && i + 1 < pattern.length) {
      source += escape(pattern[++i]!)
    } else if (char === '*') {
      source += '[\\s\\S]*'
    } else if (char === '?') {
      source += '[\\s\\S]'
    } else if (char === '[') {
      const close = pattern.indexOf(']', i + 1)
      if (close === -1) {
        source += '\\['
        continue
      }
      let body = pattern.slice(i + 1, close)
      const negated = body.startsWith('^')
      if (negated) body = body.slice(1)
      source += `[${negated ? '^' : ''}${body.replace(/[\\\]^]/g, '\\$&')}]`
      i = close
    } else {
      source += escape(char)
    }
  }
  return new RegExp(`^${source}$`)
}

/** One Redis node: a keyspace with expiry, driven by a clock the test controls. */
export class FakeRedisServer {
  private readonly _entries = new Map<string, Entry>()
  private _nowMs = 1_000_000
  /** Every command this node received, in order, for request-shape assertions. */
  readonly commands: string[] = []

  /** Moves this node's clock forward, expiring whatever is due. */
  advance(ms: number): void {
    this._nowMs += ms
  }

  private _live(key: string): Entry | undefined {
    const entry = this._entries.get(key)
    if (entry?.expiresAt !== undefined && entry.expiresAt <= this._nowMs) {
      this._entries.delete(key)
      return undefined
    }
    return entry
  }

  get(key: string): Buffer | null {
    this.commands.push('GET')
    return this._live(key)?.value ?? null
  }

  set(key: string, value: Buffer, ttlMs?: number): void {
    this.commands.push(ttlMs === undefined ? 'SET' : 'SET PX')
    if (ttlMs !== undefined && (!Number.isInteger(ttlMs) || ttlMs <= 0)) {
      throw new Error('ERR invalid expire time in set')
    }
    this._entries.set(key, { value, expiresAt: ttlMs === undefined ? undefined : this._nowMs + ttlMs })
  }

  del(key: string): number {
    this.commands.push('DEL')
    const existed = this._live(key) !== undefined
    this._entries.delete(key)
    return existed ? 1 : 0
  }

  pexpire(key: string, ttlMs: number): number {
    this.commands.push('PEXPIRE')
    const entry = this._live(key)
    if (!entry) return 0
    entry.expiresAt = this._nowMs + ttlMs
    return 1
  }

  /** Remaining time to live in ms: -2 when the key is missing, -1 when it has no expiry. */
  pttl(key: string): number {
    const entry = this._live(key)
    if (!entry) return -2
    return entry.expiresAt === undefined ? -1 : entry.expiresAt - this._nowMs
  }

  /** Live keys, in insertion order. */
  keys(): string[] {
    return [...this._entries.keys()].filter((key) => this._live(key) !== undefined)
  }

  /**
   * One `SCAN` call. `count` bounds the keys examined, not the keys returned, so a page
   * can be empty while the cursor is still non-zero. Every page after the first repeats
   * the previous page's last key, modelling the duplicates real `SCAN` may return.
   */
  scan(cursor: string, pattern: string, count: number): [string, string[]] {
    this.commands.push('SCAN')
    const all = this.keys()
    const start = Number(cursor)
    const end = start + count
    const examined = all.slice(start === 0 ? 0 : start - 1, end)
    const matcher = globToRegExp(pattern)
    return [end >= all.length ? '0' : String(end), examined.filter((key) => matcher.test(key))]
  }
}

function utf8(buffer: Buffer | null): string | null {
  return buffer === null ? null : buffer.toString('utf8')
}

/** Picks the node a key lives on. Any stable spread will do; real clusters use CRC16. */
function nodeFor(servers: FakeRedisServer[], key: string): FakeRedisServer {
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  return servers[hash % servers.length]!
}

/** How ioredis and node-redis serialize a command argument. */
function tcpArgument(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return Buffer.from(value)
  // A plain Uint8Array is NOT treated as bytes by these clients: it is stringified.
  return Buffer.from(String(value), 'utf8')
}

/**
 * A client with the ioredis / iovalkey shape. One server makes a standalone `Redis`;
 * several make a `Cluster`, which adds `nodes()`.
 *
 * @param servers - The node or nodes behind the client
 * @param options - The client's own options; `keyPrefix` rewrites key arguments only
 */
export function fakeIoredis(servers: FakeRedisServer[], options: { keyPrefix?: string } = {}): object {
  const prefix = options.keyPrefix ?? ''
  const route = (key: string): [FakeRedisServer, string] => [nodeFor(servers, prefix + key), prefix + key]
  const scanOn =
    (server: FakeRedisServer) =>
    async (cursor: string, ...args: (string | number)[]): Promise<[string, string[]]> => {
      if (args[0] !== 'MATCH' || args[2] !== 'COUNT') throw new Error(`unexpected SCAN arguments: ${args.join(' ')}`)
      return server.scan(cursor, String(args[1]), Number(args[3]))
    }
  const client = {
    options,
    getBuffer: async (key: string) => {
      const [server, full] = route(key)
      return server.get(full)
    },
    get: async (key: string) => {
      const [server, full] = route(key)
      return utf8(server.get(full))
    },
    set: async (key: string, value: unknown, ...args: (string | number)[]) => {
      const [server, full] = route(key)
      if (args.length === 0) server.set(full, tcpArgument(value))
      else if (args[0] === 'PX' && args.length === 2) server.set(full, tcpArgument(value), Number(args[1]))
      else throw new Error(`unexpected SET arguments: ${args.join(' ')}`)
      return 'OK'
    },
    del: async (key: string) => {
      const [server, full] = route(key)
      return server.del(full)
    },
    pexpire: async (key: string, ttlMs: number) => {
      const [server, full] = route(key)
      return server.pexpire(full, ttlMs)
    },
  }
  if (servers.length === 1) return { ...client, scan: scanOn(servers[0]!) }
  return {
    ...client,
    scan: async () => {
      throw new Error('SCAN on a Cluster instance only reaches one node; iterate nodes("master") instead')
    },
    nodes: (role: string) => {
      if (role !== 'master') throw new Error(`unexpected role: ${role}`)
      return servers.map((server) => ({ scan: scanOn(server) }))
    },
  }
}

/**
 * A client with the node-redis v5+ shape. One server makes a `createClient` client;
 * several make a `createCluster` client, which adds `masters` and `nodeClient()`.
 *
 * @param servers - The node or nodes behind the client
 */
export function fakeNodeRedis(servers: FakeRedisServer[]): object {
  const build = (returnBytes: boolean): Record<string, unknown> => {
    const client: Record<string, unknown> = {
      withTypeMapping: (mapping: Record<number, unknown>) => build(mapping[36] === Buffer),
      get: async (key: string) => {
        const value = nodeFor(servers, key).get(key)
        return returnBytes ? value : utf8(value)
      },
      set: async (key: string, value: unknown, options?: { expiration?: { type: string; value: number } }) => {
        if (options !== undefined && options.expiration?.type !== 'PX') {
          throw new Error(`unexpected SET options: ${JSON.stringify(options)}`)
        }
        nodeFor(servers, key).set(key, tcpArgument(value), options?.expiration?.value)
        return 'OK'
      },
      del: async (key: string) => nodeFor(servers, key).del(key),
      pExpire: async (key: string, ttlMs: number) => nodeFor(servers, key).pexpire(key, ttlMs),
    }
    const scanOn = (server: FakeRedisServer) => async (cursor: string, options: { MATCH: string; COUNT: number }) => {
      const [next, keys] = server.scan(cursor, options.MATCH, options.COUNT)
      return { cursor: next, keys }
    }
    if (servers.length === 1) {
      client.scan = scanOn(servers[0]!)
    } else {
      client.masters = servers.map((server) => ({ server }))
      // Like the real method, this depends on `this`, so calling it unbound fails.
      client.nodeClient = async function (this: Record<string, unknown>, node: { server: FakeRedisServer }) {
        if (this?.masters === undefined) throw new TypeError('nodeClient called without its cluster as `this`')
        return { scan: scanOn(node.server) }
      }
    }
    return client
  }
  return build(false)
}

/**
 * A client with the `@upstash/redis` shape: strings only, replies JSON-parsed unless
 * `automaticDeserialization` is off.
 *
 * @param server - The node behind the REST endpoint
 * @param options - The client's own options
 */
export function fakeUpstash(server: FakeRedisServer, options: { automaticDeserialization?: boolean } = {}): object {
  const deserialize = options.automaticDeserialization ?? true
  return {
    get: async (key: string) => {
      const text = utf8(server.get(key))
      if (text === null || !deserialize) return text
      try {
        return JSON.parse(text) as unknown
      } catch {
        return text
      }
    },
    set: async (key: string, value: unknown, setOptions?: { px: number }) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      server.set(key, Buffer.from(text, 'utf8'), setOptions?.px)
      return 'OK'
    },
    del: async (key: string) => server.del(key),
    pexpire: async (key: string, ttlMs: number) => server.pexpire(key, ttlMs),
    scan: async (cursor: string, scanOptions: { match: string; count: number }) =>
      server.scan(cursor, scanOptions.match, scanOptions.count),
  }
}
