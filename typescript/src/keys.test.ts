// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { StorageError } from '@strands-agents/sdk'
import { InMemoryStorage } from '@strands-agents/sdk/storage'

import { StorageKeyError } from './errors.js'
import { NAMESPACED, escapeGlob, normalizeKey, normalizePrefix } from './keys.js'

describe('normalizeKey', () => {
  it.each([
    ['a', 'a'],
    ['a/b/c', 'a/b/c'],
    ['a//b///c', 'a/b/c'],
    ['/a/b/', 'a/b'],
    ['///a', 'a'],
    ['a..b/.hidden/...', 'a..b/.hidden/...'],
    ['.', '.'],
    ['with space/and:colon', 'with space/and:colon'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeKey(input)).toBe(expected)
  })

  it.each(['', '/', '///'])('rejects the empty key %j', (key) => {
    expect(() => normalizeKey(key)).toThrow(StorageKeyError)
    expect(() => normalizeKey(key)).toThrow('Storage key must not be empty')
  })

  it.each(['..', '../a', 'a/../b', 'a/..'])('rejects the traversal key %j', (key) => {
    expect(() => normalizeKey(key)).toThrow("'..' path segments are not allowed")
  })

  it('rejects backslashes', () => {
    expect(() => normalizeKey('a\\b')).toThrow('backslashes are not allowed')
  })

  it('throws an error that is also the SDK StorageError', () => {
    expect(() => normalizeKey('')).toThrow(StorageError)
  })
})

describe('normalizePrefix', () => {
  it.each([
    ['', ''],
    ['/', ''],
    ['//', ''],
    ['a', 'a'],
    ['a/', 'a/'],
    ['a//', 'a/'],
    ['/a/b', 'a/b'],
    ['a//b/', 'a/b/'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizePrefix(input)).toBe(expected)
  })

  it('rejects traversal segments and backslashes', () => {
    expect(() => normalizePrefix('a/../')).toThrow(StorageKeyError)
    expect(() => normalizePrefix('a\\')).toThrow(StorageKeyError)
  })
})

describe('agreement with the SDK', () => {
  // The SDK does not export its normalization helpers, so compare through the public
  // behaviour of its InMemoryStorage: the key a write is listed under, or that it throws.
  const inputs = ['a', 'a//b', '/a/b/', 'a/./b', '.', 'a b', 'a:b', 'é/🧵', '', '/', '..', 'a/../b', 'a\\b', 'a/..b']

  it.each(inputs)('normalizes the key %j as the SDK does', async (input) => {
    const reference = new InMemoryStorage()
    let expected: string | undefined
    try {
      await reference.write(input, new Uint8Array(0))
      expected = (await reference.list(''))[0]
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(StorageError)
    }
    if (expected === undefined) expect(() => normalizeKey(input)).toThrow(StorageKeyError)
    else expect(normalizeKey(input)).toBe(expected)
  })

  it('uses the symbol the SDK registers for namespaced views', () => {
    expect(NAMESPACED in new InMemoryStorage().namespace('a')).toBe(true)
  })
})

describe('escapeGlob', () => {
  it('leaves ordinary text alone', () => {
    expect(escapeGlob('strands:session/a-b_c.d%e')).toBe('strands:session/a-b_c.d%e')
  })

  it('escapes every glob metacharacter', () => {
    expect(escapeGlob('a*b?c[d]e\\f')).toBe('a\\*b\\?c\\[d\\]e\\\\f')
  })
})
