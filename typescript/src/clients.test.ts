// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'

import { FakeRedisServer, fakeIoredis, fakeNodeRedis, fakeUpstash } from '../test/fakes.js'
import { resolveCommands } from './clients.js'
import type { RedisCommands } from './clients.js'
import { StorageConfigError } from './errors.js'

describe('resolveCommands — detection', () => {
  it('recognizes each supported client by shape', () => {
    const server = new FakeRedisServer()
    expect(resolveCommands(fakeIoredis([server])).binary).toBe(true)
    expect(resolveCommands(fakeNodeRedis([server])).binary).toBe(true)
    expect(resolveCommands(fakeUpstash(server)).binary).toBe(false)
  })

  it('returns an object implementing RedisCommands as it is', () => {
    const commands: RedisCommands = {
      binary: false,
      get: async () => null,
      set: async () => {},
      del: async () => {},
      pexpire: async () => {},
      scan: async () => [],
    }
    expect(resolveCommands(commands)).toBe(commands)
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a connection string', 'redis://localhost:6379'],
    ['a number', 6379],
  ])('rejects %s', (_label, value) => {
    expect(() => resolveCommands(value)).toThrow(StorageConfigError)
    expect(() => resolveCommands(value)).toThrow('RedisStorage requires a Redis client instance as its first argument')
  })

  it('rejects an object that is not a Redis client, naming the supported ones', () => {
    for (const value of [{}, { get: () => {}, set: () => {} }, new Map()]) {
      expect(() => resolveCommands(value)).toThrow(
        'Unsupported Redis client. Pass an ioredis, iovalkey, node-redis (v5+) or @upstash/redis client, ' +
          'or an object implementing RedisCommands'
      )
    }
  })

  it('names node-redis v4 specifically', () => {
    const v4 = { commandOptions: () => {}, get: () => {}, set: () => {}, del: () => {}, scan: () => {} }
    expect(() => resolveCommands(v4)).toThrow(
      'node-redis v4 is not supported; upgrade the `redis` package to v5 or later'
    )
    expect(() => resolveCommands({ v4: () => {} })).toThrow(StorageConfigError)
  })
})

describe('resolveCommands — ioredis adapter', () => {
  it('sends bytes as bytes, not as their string form', async () => {
    const server = new FakeRedisServer()
    const commands = resolveCommands(fakeIoredis([server]))
    await commands.set('k', new Uint8Array([0, 255, 1]))
    expect([...server.get('k')!]).toEqual([0, 255, 1])
    expect([...((await commands.get('k')) as Uint8Array)]).toEqual([0, 255, 1])
  })

  it('sends only the viewed range of a larger buffer', async () => {
    const server = new FakeRedisServer()
    const commands = resolveCommands(fakeIoredis([server]))
    await commands.set('k', new Uint8Array([9, 9, 1, 2, 9]).subarray(2, 4))
    expect([...server.get('k')!]).toEqual([1, 2])
  })

  it('passes text through unchanged', async () => {
    const server = new FakeRedisServer()
    await resolveCommands(fakeIoredis([server])).set('k', 'b64:AAcICQ==', 5000)
    expect(server.get('k')!.toString()).toBe('b64:AAcICQ==')
    expect(server.pttl('k')).toBe(5000)
  })

  it('escapes its own keyPrefix in the SCAN pattern and strips it from results', async () => {
    const server = new FakeRedisServer()
    server.set('p[1]:a', Buffer.from('x'))
    server.set('p1:a', Buffer.from('x'))
    const commands = resolveCommands(fakeIoredis([server], { keyPrefix: 'p[1]:' }))
    expect(await commands.scan('*', 100)).toEqual(['a'])
  })
})

describe('resolveCommands — node-redis adapter', () => {
  it('reads bytes through a type mapping rather than as lossy text', async () => {
    const server = new FakeRedisServer()
    const commands = resolveCommands(fakeNodeRedis([server]))
    await commands.set('k', new Uint8Array([0xff, 0xfe, 0x00]))
    expect([...((await commands.get('k')) as Uint8Array)]).toEqual([0xff, 0xfe, 0x00])
  })

  it('sets the expiry with the PX expiration option', async () => {
    const server = new FakeRedisServer()
    const commands = resolveCommands(fakeNodeRedis([server]))
    await commands.set('with', new Uint8Array([1]), 1500)
    await commands.set('without', new Uint8Array([1]))
    expect(server.pttl('with')).toBe(1500)
    expect(server.pttl('without')).toBe(-1)
  })

  it('calls nodeClient with the cluster as `this`', async () => {
    const servers = [new FakeRedisServer(), new FakeRedisServer()]
    servers[0]!.set('a', Buffer.from('x'))
    servers[1]!.set('b', Buffer.from('x'))
    const commands = resolveCommands(fakeNodeRedis(servers))
    expect((await commands.scan('*', 100)).sort()).toEqual(['a', 'b'])
  })

  it('supports del and pexpire', async () => {
    const server = new FakeRedisServer()
    const commands = resolveCommands(fakeNodeRedis([server]))
    await commands.set('k', new Uint8Array([1]))
    await commands.pexpire('k', 700)
    expect(server.pttl('k')).toBe(700)
    await commands.del('k')
    await commands.del('k')
    expect(server.keys()).toEqual([])
  })
})

describe('resolveCommands — Upstash adapter', () => {
  it('refuses raw bytes, which the REST API cannot carry', async () => {
    const commands = resolveCommands(fakeUpstash(new FakeRedisServer()))
    await expect(commands.set('k', new Uint8Array([1]))).rejects.toThrow(
      'The Upstash REST client cannot store raw bytes'
    )
  })

  it('returns a JSON-parsed foreign value as text so it can be reported', async () => {
    const server = new FakeRedisServer()
    server.set('number', Buffer.from('123'))
    server.set('object', Buffer.from('{"a":1}'))
    const commands = resolveCommands(fakeUpstash(server))
    expect(await commands.get('number')).toBe('123')
    expect(await commands.get('object')).toBe('{"a":1}')
    expect(await commands.get('missing')).toBeNull()
  })

  it('sets the expiry with the px option', async () => {
    const server = new FakeRedisServer()
    const commands = resolveCommands(fakeUpstash(server))
    await commands.set('with', 'b64:AA==', 1500)
    await commands.set('without', 'b64:AA==')
    expect(server.pttl('with')).toBe(1500)
    expect(server.pttl('without')).toBe(-1)
  })
})
