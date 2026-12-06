// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StorageError } from '@strands-agents/sdk'

import { decodeValue, encodeValue } from './codec.js'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const repetitive = bytes('snapshot '.repeat(2000))

describe('encodeValue', () => {
  it('frames raw bytes behind a 0x00 header', async () => {
    expect(await encodeValue(new Uint8Array([7, 8, 9]), false, false)).toEqual(new Uint8Array([0, 7, 8, 9]))
  })

  it('frames an empty value as the header alone', async () => {
    expect(await encodeValue(new Uint8Array(0), false, false)).toEqual(new Uint8Array([0]))
    expect(await encodeValue(new Uint8Array(0), true, false)).toEqual(new Uint8Array([0]))
  })

  it('gzips behind a 0x01 header when that shrinks the value', async () => {
    const encoded = (await encodeValue(repetitive, true, false)) as Uint8Array
    expect(encoded[0]).toBe(1)
    expect(encoded.byteLength).toBeLessThan(repetitive.byteLength / 10)
  })

  it('stores uncompressed when compression does not shrink the value', async () => {
    expect(await encodeValue(new Uint8Array([1, 2, 3]), true, false)).toEqual(new Uint8Array([0, 1, 2, 3]))
  })

  it('produces the text form as b64: plus the base64 of the binary form', async () => {
    expect(await encodeValue(new Uint8Array([7, 8, 9]), false, true)).toBe('b64:AAcICQ==')
  })
})

describe('decodeValue', () => {
  it.each([
    ['raw binary', false, false],
    ['gzip binary', true, false],
    ['raw text', false, true],
    ['gzip text', true, true],
  ])('round-trips the %s form', async (_label, compress, asText) => {
    const encoded = await encodeValue(repetitive, compress, asText)
    expect(await decodeValue(encoded, 'k')).toEqual(repetitive)
  })

  it('decodes the text form when a TCP client returns it as bytes', async () => {
    const text = (await encodeValue(repetitive, true, true)) as string
    expect(await decodeValue(bytes(text), 'k')).toEqual(repetitive)
  })

  it("returns a caller's own gzip file untouched", async () => {
    const gzipFile = new Uint8Array(gzipSync(repetitive))
    for (const compress of [false, true]) {
      const decoded = await decodeValue(await encodeValue(gzipFile, compress, false), 'k')
      expect(Buffer.from(decoded).equals(Buffer.from(gzipFile))).toBe(true)
    }
  })

  it('returns a plain Uint8Array that does not alias the stored buffer', async () => {
    const stored = Buffer.from([0, 1, 2, 3])
    const decoded = await decodeValue(stored, 'k')
    expect(decoded.constructor).toBe(Uint8Array)
    decoded[0] = 99
    expect([...stored]).toEqual([0, 1, 2, 3])
  })

  it('rejects a value with no format header, naming the key', async () => {
    const attempts = [bytes('written by something else'), 'plain text', new Uint8Array([0x7f]), new Uint8Array(0)]
    for (const stored of attempts) {
      await expect(decodeValue(stored, 'session/x')).rejects.toThrow(
        "Value at 'session/x' was not written by strands-redis-storage (unrecognized format header)"
      )
    }
    await expect(decodeValue('nope', 'k')).rejects.toBeInstanceOf(StorageError)
  })

  it('rejects a value marked gzip that is not gzip, keeping the cause', async () => {
    const error = await decodeValue(new Uint8Array([1, 2, 3, 4]), 'k').then(
      () => undefined,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(StorageError)
    expect((error as Error).message).toBe("Value at 'k' is marked as gzip but could not be decompressed")
    expect((error as Error).cause).toBeInstanceOf(Error)
  })
})

describe('without Buffer (edge runtimes)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([false, true])('produces and reads the same text form using only web APIs (compress: %s)', async (zip) => {
    const data = Uint8Array.from({ length: 100_000 }, (_, index) => (index * 7) & 0xff)
    const withBuffer = await encodeValue(data, zip, true)

    vi.stubGlobal('Buffer', undefined)
    const withoutBuffer = await encodeValue(data, zip, true)
    const decoded = await decodeValue(withBuffer, 'k')
    const decodedFromBytes = await decodeValue(new TextEncoder().encode(withoutBuffer as string), 'k')
    vi.unstubAllGlobals()

    expect(withoutBuffer).toBe(withBuffer)
    expect(decoded).toEqual(data)
    expect(decodedFromBytes).toEqual(data)
  })
})
