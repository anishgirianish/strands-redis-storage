// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

/**
 * Backend-independent contract tests for a Strands `Storage` implementation.
 *
 * Nothing in here knows about Redis: a backend supplies a factory and gets the whole
 * suite. Behaviour is checked against the SDK's own `InMemoryStorage` wherever the two
 * should agree, so the suite follows the SDK rather than this repository's reading of it.
 */
import { randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { Agent, Model, SessionManager, StorageError } from '@strands-agents/sdk'
import type { BaseModelConfig, Message, ModelStreamEvent, Storage } from '@strands-agents/sdk'
import { InMemoryStorage } from '@strands-agents/sdk/storage'

export interface ConformanceOptions {
  ttlSeconds?: number
  compression?: 'gzip' | 'none'
}

/**
 * Creates a storage over the data set named by `scope`. Two calls with the same scope
 * must see the same data, whatever options they pass; different scopes must be isolated.
 */
export type StorageFactory = (scope: string, options?: ConformanceOptions) => Storage

const NAMESPACED = Symbol.for('strands.storage.namespaced')
const encoder = new TextEncoder()
const bytes = (text: string): Uint8Array => encoder.encode(text)
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Hooks a backend can supply to the suite. */
export interface ConformanceHooks {
  /**
   * Lets `ms` milliseconds pass for the backend. Defaults to really waiting; a fake with
   * its own clock advances it instead, so the expiry tests take no time.
   */
  sleep?: (ms: number) => Promise<void>
}

/** A model that answers every turn with fixed text, so an Agent can run offline. */
class ScriptedModel extends Model<BaseModelConfig> {
  constructor(private readonly _reply: string) {
    super()
  }
  override updateConfig(): void {}
  override getConfig(): BaseModelConfig {
    return {}
  }
  override async *stream(_messages: Message[]): AsyncIterable<ModelStreamEvent> {
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: this._reply } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}

function messageTexts(agent: Agent): string[] {
  return agent.messages.map((message) =>
    message.content.map((block) => ('text' in block && typeof block.text === 'string' ? block.text : '')).join('')
  )
}

/**
 * Registers the contract tests in the enclosing `describe`.
 *
 * @param getFactory - Returns the factory; called inside each test, so it may depend on a `beforeAll`
 * @param hooks - Optional backend hooks
 */
export function runStorageConformance(getFactory: () => StorageFactory, hooks?: ConformanceHooks): void {
  const sleep = hooks?.sleep ?? realSleep
  const create = (options?: ConformanceOptions, scope: string = randomUUID()): Storage => getFactory()(scope, options)

  describe('binary round-trips', () => {
    const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index)
    const large = new Uint8Array(1024 * 1024)
    for (let i = 0; i < large.length; i++) large[i] = (i * 31 + (i >> 8)) & 0xff

    const cases: [string, Uint8Array][] = [
      ['an empty array', new Uint8Array(0)],
      ['a single null byte', new Uint8Array([0])],
      ['null bytes around data', new Uint8Array([0, 0, 1, 0, 255, 0, 0])],
      ['every byte value', allBytes],
      ['invalid UTF-8', new Uint8Array([0xc3, 0x28, 0xff, 0xfe, 0x80])],
      ['multi-byte UTF-8 text', bytes('héllo wörld — 日本語 — 🧵')],
      ['JSON', bytes(JSON.stringify({ a: [1, 2, { b: null }], c: 'x' }))],
      ['one megabyte', large],
      // Starts with the same bytes this library uses to mark its own formats.
      ['data that looks like a format header', new Uint8Array([0x01, 0x1f, 0x8b, 0x08])],
      ['data that looks like the text marker', bytes('b64:AAAA')],
    ]

    for (const compression of ['none', 'gzip'] as const) {
      for (const [label, data] of cases) {
        it(`preserves ${label} (compression: ${compression})`, async () => {
          const storage = create({ compression })
          await storage.write('k', data)
          const result = await storage.read('k')
          expect(result).toBeInstanceOf(Uint8Array)
          expect(result!.constructor).toBe(Uint8Array)
          expect(Buffer.from(result!).equals(Buffer.from(data))).toBe(true)
        })
      }
    }

    it('does not alias the caller buffer', async () => {
      const storage = create()
      const data = new Uint8Array([1, 2, 3])
      await storage.write('k', data)
      data[0] = 99
      const first = await storage.read('k')
      first![1] = 99
      expect(Array.from((await storage.read('k'))!)).toEqual([1, 2, 3])
    })

    it('stores only the viewed range of a larger buffer', async () => {
      const storage = create()
      const backing = new Uint8Array([9, 9, 1, 2, 3, 9, 9])
      await storage.write('k', backing.subarray(2, 5))
      expect(Array.from((await storage.read('k'))!)).toEqual([1, 2, 3])
    })
  })

  describe('write, read, delete', () => {
    it('overwrites an existing value', async () => {
      const storage = create()
      await storage.write('k', bytes('first, and rather longer'))
      await storage.write('k', bytes('second'))
      expect(await storage.read('k')).toEqual(bytes('second'))
      expect(await storage.list('')).toEqual(['k'])
    })

    it('reads null, not undefined, for a missing key', async () => {
      const storage = create()
      expect(await storage.read('missing')).toBeNull()
      expect(await storage.read('deeply/nested/missing')).toBeNull()
    })

    it('deletes a value', async () => {
      const storage = create()
      await storage.write('k', bytes('v'))
      await storage.delete('k')
      expect(await storage.read('k')).toBeNull()
      expect(await storage.list('')).toEqual([])
    })

    it('deletes idempotently', async () => {
      const storage = create()
      await expect(storage.delete('never-existed')).resolves.toBeUndefined()
      await storage.write('k', bytes('v'))
      await storage.delete('k')
      await expect(storage.delete('k')).resolves.toBeUndefined()
    })

    it('handles concurrent writes to different keys', async () => {
      const storage = create()
      const keys = Array.from({ length: 50 }, (_, index) => `c/${String(index).padStart(2, '0')}`)
      await Promise.all(keys.map((key) => storage.write(key, bytes(key))))
      expect(await storage.list('c/')).toEqual(keys)
      const values = await Promise.all(keys.map((key) => storage.read(key)))
      expect(values).toEqual(keys.map(bytes))
    })
  })

  describe('list', () => {
    it('returns an empty array when nothing matches', async () => {
      const storage = create()
      expect(await storage.list('')).toEqual([])
      await storage.write('a/b', bytes('v'))
      expect(await storage.list('zzz')).toEqual([])
    })

    it('lists hierarchically by prefix, sorted', async () => {
      const storage = create()
      for (const key of ['s/2/b', 's/1/z', 's/1/a', 's/10/a', 't/1/a', 'root']) await storage.write(key, bytes(key))
      expect(await storage.list('s/1/')).toEqual(['s/1/a', 's/1/z'])
      expect(await storage.list('s/')).toEqual(['s/1/a', 's/1/z', 's/10/a', 's/2/b'])
      expect(await storage.list('')).toEqual(['root', 's/1/a', 's/1/z', 's/10/a', 's/2/b', 't/1/a'])
    })

    it('treats the prefix as a string prefix, not a path segment', async () => {
      const storage = create()
      for (const key of ['s/1/a', 's/10/a', 's/2/a']) await storage.write(key, bytes(key))
      expect(await storage.list('s/1')).toEqual(['s/1/a', 's/10/a'])
    })

    it("lists everything for '' and '/'", async () => {
      const storage = create()
      for (const key of ['b', 'a/x', 'a/y']) await storage.write(key, bytes(key))
      expect(await storage.list('')).toEqual(['a/x', 'a/y', 'b'])
      expect(await storage.list('/')).toEqual(['a/x', 'a/y', 'b'])
    })

    it('sorts the way JavaScript sorts strings', async () => {
      const storage = create()
      const keys = ['B', 'a', 'A', 'b', '_x', '10', '9', 'é', 'z', 'Z', '~', 'a-b', 'a_b', 'a.b', 'a b']
      for (const key of keys) await storage.write(key, bytes(key))
      expect(await storage.list('')).toEqual([...keys].sort())
    })
  })

  describe('key handling', () => {
    it('normalizes redundant, leading and trailing slashes', async () => {
      const storage = create()
      await storage.write('a//b///c', bytes('v'))
      expect(await storage.read('a/b/c')).toEqual(bytes('v'))
      expect(await storage.read('/a/b/c/')).toEqual(bytes('v'))
      expect(await storage.list('')).toEqual(['a/b/c'])
      expect(await storage.list('a//b')).toEqual(['a/b/c'])
      await storage.delete('//a/b//c')
      expect(await storage.list('')).toEqual([])
    })

    it.each(['', '/', '///'])('rejects the empty key %j', async (key) => {
      const storage = create()
      await expect(storage.write(key, bytes('v'))).rejects.toBeInstanceOf(StorageError)
      await expect(storage.read(key)).rejects.toBeInstanceOf(StorageError)
      await expect(storage.delete(key)).rejects.toBeInstanceOf(StorageError)
    })

    it.each(['..', '../x', 'a/../b', 'a/b/..', '/../etc/passwd'])('rejects the traversal key %j', async (key) => {
      const storage = create()
      await expect(storage.write(key, bytes('v'))).rejects.toBeInstanceOf(StorageError)
      await expect(storage.read(key)).rejects.toBeInstanceOf(StorageError)
      await expect(storage.delete(key)).rejects.toBeInstanceOf(StorageError)
      await expect(storage.list(key)).rejects.toBeInstanceOf(StorageError)
      expect(() => storage.namespace!(key)).toThrow(StorageError)
    })

    it('rejects backslashes', async () => {
      const storage = create()
      await expect(storage.write('a\\b', bytes('v'))).rejects.toBeInstanceOf(StorageError)
      await expect(storage.list('a\\')).rejects.toBeInstanceOf(StorageError)
    })

    it('allows dots that are not a traversal segment', async () => {
      const storage = create()
      for (const key of ['a..b', '.hidden', 'a/.../b', 'file.tar.gz', '.']) {
        await storage.write(key, bytes(key))
        expect(await storage.read(key)).toEqual(bytes(key))
      }
    })

    const special = [
      'star*key',
      'question?key',
      'bracket[abc]key',
      '[a-z]',
      'percent%key',
      'under_score',
      'colon:key',
      'space key',
      'hash#key',
      'brace{tag}key',
      'quote\'"`key',
      'dash-dot.tilde~',
      'emoji-🧵/日本語',
      'tab\tkey',
      'new\nline',
    ]

    it('round-trips special characters in keys', async () => {
      const storage = create()
      for (const key of special) await storage.write(key, bytes(key))
      for (const key of special) expect(await storage.read(key)).toEqual(bytes(key))
      expect(await storage.list('')).toEqual([...special].sort())
    })

    it('never treats wildcard characters in a prefix as wildcards', async () => {
      const storage = create()
      const keys = ['a*b/1', 'aXb/1', 'aXXb/1', 'a?b/1', 'a[X]b/1', 'a%b/1', 'a_b/1', 'ab/1']
      for (const key of keys) await storage.write(key, bytes(key))
      expect(await storage.list('a*b/')).toEqual(['a*b/1'])
      expect(await storage.list('a?b/')).toEqual(['a?b/1'])
      expect(await storage.list('a[X]b/')).toEqual(['a[X]b/1'])
      expect(await storage.list('a%b/')).toEqual(['a%b/1'])
      expect(await storage.list('a_b/')).toEqual(['a_b/1'])
      expect(await storage.list('a%')).toEqual(['a%b/1'])
      expect(await storage.list('a_')).toEqual(['a_b/1'])
      expect(await storage.list('*')).toEqual([])
      expect(await storage.list('?')).toEqual([])
      expect(await storage.list('%')).toEqual([])
      expect(await storage.list('_')).toEqual([])
    })
  })

  describe('namespace', () => {
    it('prefixes writes and strips the prefix from list results', async () => {
      const root = create()
      const scoped = root.namespace!('tenant')
      await scoped.write('a/b', bytes('v'))
      expect(await scoped.read('a/b')).toEqual(bytes('v'))
      expect(await scoped.list('')).toEqual(['a/b'])
      expect(await scoped.list('a/')).toEqual(['a/b'])
      expect(await root.read('tenant/a/b')).toEqual(bytes('v'))
      expect(await root.list('')).toEqual(['tenant/a/b'])
    })

    it('nests', async () => {
      const root = create()
      const inner = root.namespace!('a').namespace!('b/c')
      await inner.write('k', bytes('v'))
      expect(await inner.list('')).toEqual(['k'])
      expect(await root.namespace!('a').list('')).toEqual(['b/c/k'])
      expect(await root.list('')).toEqual(['a/b/c/k'])
      expect(await root.namespace!('a/b').namespace!('c').read('k')).toEqual(bytes('v'))
    })

    it('isolates sibling namespaces, including ones that share a string prefix', async () => {
      const root = create()
      const one = root.namespace!('user/1')
      const ten = root.namespace!('user/10')
      await one.write('k', bytes('one'))
      await ten.write('k', bytes('ten'))
      expect(await one.read('k')).toEqual(bytes('one'))
      expect(await ten.read('k')).toEqual(bytes('ten'))
      expect(await one.list('')).toEqual(['k'])
      await one.delete('k')
      expect(await ten.read('k')).toEqual(bytes('ten'))
    })

    it('does not mutate the storage it was created from', async () => {
      const root = create()
      root.namespace!('x')
      await root.write('k', bytes('v'))
      expect(await root.list('')).toEqual(['k'])
    })

    it('normalizes the namespace prefix', async () => {
      const root = create()
      await root.namespace!('/a//b/').write('k', bytes('v'))
      expect(await root.list('')).toEqual(['a/b/k'])
      await root.namespace!('').write('top', bytes('v'))
      expect(await root.list('')).toEqual(['a/b/k', 'top'])
    })

    it('rejects an empty key instead of touching the parent key', async () => {
      const root = create()
      await root.write('ns', bytes('parent'))
      const scoped = root.namespace!('ns')
      await expect(scoped.read('')).rejects.toBeInstanceOf(StorageError)
      await expect(scoped.read('/')).rejects.toBeInstanceOf(StorageError)
      await expect(scoped.write('', bytes('x'))).rejects.toBeInstanceOf(StorageError)
      await expect(scoped.delete('')).rejects.toBeInstanceOf(StorageError)
      expect(await root.read('ns')).toEqual(bytes('parent'))
    })

    it('marks views, and only views, as already namespaced', () => {
      const root = create()
      expect(NAMESPACED in root).toBe(false)
      expect(NAMESPACED in root.namespace!('a')).toBe(true)
      expect(NAMESPACED in root.namespace!('a').namespace!('b')).toBe(true)
    })
  })

  describe('compression', () => {
    it('reads compressed data with compression off, and the reverse', async () => {
      const scope = randomUUID()
      const plain = create({ compression: 'none' }, scope)
      const zipped = create({ compression: 'gzip' }, scope)
      const data = bytes('snapshot '.repeat(2000))
      await zipped.write('written-zipped', data)
      await plain.write('written-plain', data)
      for (const storage of [plain, zipped]) {
        expect(await storage.read('written-zipped')).toEqual(data)
        expect(await storage.read('written-plain')).toEqual(data)
      }
    })

    it("returns a caller's own gzip file unchanged", async () => {
      const scope = randomUUID()
      const data = new Uint8Array(gzipSync(bytes('already gzip '.repeat(100))))
      for (const writer of ['none', 'gzip'] as const) {
        await create({ compression: writer }, scope).write('k', data)
        for (const reader of ['none', 'gzip'] as const) {
          const result = await create({ compression: reader }, scope).read('k')
          expect(Buffer.from(result!).equals(Buffer.from(data))).toBe(true)
        }
      }
    })
  })

  describe('expiry', () => {
    it('stops returning and listing a value after ttlSeconds', async () => {
      const scope = randomUUID()
      const expiring = create({ ttlSeconds: 1 }, scope)
      const permanent = create(undefined, scope)
      await expiring.write('session/expiring', bytes('v'))
      await permanent.write('session/permanent', bytes('v'))
      expect(await expiring.read('session/expiring')).toEqual(bytes('v'))
      expect(await expiring.list('session/')).toEqual(['session/expiring', 'session/permanent'])
      await sleep(1500)
      expect(await expiring.read('session/expiring')).toBeNull()
      expect(await expiring.list('session/')).toEqual(['session/permanent'])
      expect(await permanent.read('session/permanent')).toEqual(bytes('v'))
    })

    it('restarts the clock when a value is overwritten', async () => {
      const storage = create({ ttlSeconds: 2 })
      await storage.write('k', bytes('first'))
      await sleep(1300)
      await storage.write('k', bytes('second'))
      await sleep(1300)
      expect(await storage.read('k')).toEqual(bytes('second'))
    })
  })

  describe('agreement with the SDK InMemoryStorage', () => {
    it('gives the same answers for the same sequence of operations', async () => {
      const subject = create()
      const reference = new InMemoryStorage()
      const outcome = async (run: () => Promise<unknown>): Promise<unknown> => {
        try {
          return { value: await run() }
        } catch (error) {
          return { threw: error instanceof StorageError ? 'StorageError' : String(error) }
        }
      }
      const both = async (run: (storage: Storage) => Promise<unknown>): Promise<void> => {
        expect(await outcome(() => run(subject))).toEqual(await outcome(() => run(reference)))
      }

      const keys = [
        'a',
        'a/b',
        'a//b/c',
        '/a/b/d/',
        'ab',
        'a b',
        'x/y/z',
        'x/y',
        'X/y',
        '',
        '/',
        '..',
        'a/../b',
        'a\\b',
      ]
      for (const key of keys) await both((storage) => storage.write(key, bytes(`value of ${key}`)))
      const prefixes = ['', '/', 'a', 'a/', 'a/b', 'a/b/', 'a//b//', '/a', 'x', 'x/', 'x/y', 'X', 'nope', '..', 'a\\']
      for (const prefix of prefixes) await both((storage) => storage.list(prefix))
      for (const key of [...keys, 'missing']) await both((storage) => storage.read(key))
      for (const name of ['a', 'a/', '/a/b/', 'x//y', '', '..']) {
        await both(async (storage) => storage.namespace!(name).list(''))
        await both(async (storage) => storage.namespace!(name).list('b'))
        await both(async (storage) => storage.namespace!(name).read('b'))
        await both(async (storage) => storage.namespace!(name).read(''))
      }
      for (const key of ['a/b', 'missing', '']) await both((storage) => storage.delete(key))
      await both((storage) => storage.list(''))
    })
  })

  describe('with the SDK', () => {
    it('persists an agent session through SessionManager and restores it in a new agent', async () => {
      const scope = randomUUID()
      const first = new Agent({
        model: new ScriptedModel('Noted: blue.'),
        sessionManager: new SessionManager({ sessionId: 'session-1', storage: create(undefined, scope) }),
        printer: false,
      })
      await first.invoke('My favourite colour is blue.')
      expect(messageTexts(first)).toEqual(['My favourite colour is blue.', 'Noted: blue.'])

      const stored = await create(undefined, scope).list('')
      expect(stored.length).toBeGreaterThan(0)
      expect(stored.every((key) => key.includes('session-1'))).toBe(true)

      const second = new Agent({
        model: new ScriptedModel('You said blue.'),
        sessionManager: new SessionManager({ sessionId: 'session-1', storage: create(undefined, scope) }),
        printer: false,
      })
      await second.invoke('What is my favourite colour?')
      expect(messageTexts(second)).toEqual([
        'My favourite colour is blue.',
        'Noted: blue.',
        'What is my favourite colour?',
        'You said blue.',
      ])
    })

    it('keeps sessions apart and deletes one without touching the other', async () => {
      const scope = randomUUID()
      const managers = ['session-a', 'session-b'].map(
        (sessionId) => new SessionManager({ sessionId, storage: create({ compression: 'gzip' }, scope) })
      )
      for (const sessionManager of managers) {
        const agent = new Agent({ model: new ScriptedModel('ok'), sessionManager, printer: false })
        await agent.invoke(`hello from ${sessionManager.sessionId}`)
      }
      const storage = create(undefined, scope)
      const before = await storage.list('')
      expect(before.some((key) => key.includes('session-a'))).toBe(true)
      expect(before.some((key) => key.includes('session-b'))).toBe(true)

      await managers[0]!.deleteSession()
      const after = await storage.list('')
      expect(after.some((key) => key.includes('session-a'))).toBe(false)
      expect(after).toEqual(before.filter((key) => key.includes('session-b')))
    })

    it('serves as agent-level storage that a session manager inherits', async () => {
      const scope = randomUUID()
      const build = (reply: string): Agent =>
        new Agent({
          model: new ScriptedModel(reply),
          storage: create(undefined, scope),
          sessionManager: new SessionManager({ sessionId: 'inherited' }),
          printer: false,
        })
      await build('first reply').invoke('first question')
      const resumed = build('second reply')
      await resumed.invoke('second question')
      expect(messageTexts(resumed)).toEqual(['first question', 'first reply', 'second question', 'second reply'])
      const keys = await create(undefined, scope).list('')
      expect(keys.length).toBeGreaterThan(0)
      expect(keys.every((key) => key.startsWith('session/'))).toBe(true)
    })

    it("holds the context manager's stash next to the session", async () => {
      const scope = randomUUID()
      const agent = new Agent({
        model: new ScriptedModel('ok'),
        storage: create(undefined, scope),
        sessionManager: new SessionManager({ sessionId: 'stashed' }),
        contextManager: 'auto',
        printer: false,
      })
      await agent.invoke('first question')
      await agent.invoke('second question')
      const keys = await create(undefined, scope).list('')
      expect(keys.some((key) => key.startsWith('session/stashed/'))).toBe(true)
      expect(keys.some((key) => key.startsWith('context/stashed/'))).toBe(true)
      expect(keys.every((key) => key.startsWith('session/') || key.startsWith('context/'))).toBe(true)
    })
  })
}
