// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { StorageError } from '@strands-agents/sdk'

/**
 * Stored value format.
 *
 * Binary form: one header byte, then the payload.
 *   0x00  payload is the caller's bytes
 *   0x01  payload is the caller's bytes, gzip-compressed
 *
 * Text form: the ASCII string `b64:` followed by the base64 of the binary form. Used
 * with clients that can only carry strings (the Upstash REST client).
 *
 * The header is what makes switching compression on or off safe for existing data: a
 * read never guesses from the payload, so a caller's own gzip file is returned untouched.
 */
const HEADER_RAW = 0x00
const HEADER_GZIP = 0x01
const TEXT_PREFIX = 'b64:'
/** `TEXT_PREFIX` as bytes, for recognizing the text form in a value read as bytes. */
const TEXT_PREFIX_BYTES = [0x62, 0x36, 0x34, 0x3a]
/** Chunk size for the `btoa` fallback, small enough to spread into `String.fromCharCode`. */
const BASE64_CHUNK_BYTES = 0x8000

/**
 * Runs bytes through a web-standard compression or decompression stream.
 *
 * Only web-standard APIs are used in this module (no `node:zlib`), so it also runs on
 * the edge runtimes the Upstash REST client targets.
 *
 * @param data - Bytes to feed into the stream
 * @param stream - A fresh `CompressionStream` or `DecompressionStream`
 * @returns The stream's complete output
 */
async function transform(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const writer = stream.writable.getWriter()
  // Write and read concurrently: the readable side applies backpressure.
  const written = writer.write(data).then(() => writer.close())
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = stream.readable.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value as Uint8Array
      chunks.push(chunk)
      total += chunk.byteLength
    }
    await written
  } catch (error: unknown) {
    // The read side failed first; keep the write side from surfacing as an unhandled rejection.
    written.catch(() => {})
    throw error
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Base64-encodes bytes, with `Buffer` where it exists and `btoa` elsewhere. */
function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  let binary = ''
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK_BYTES))
  }
  return btoa(binary)
}

/** Decodes base64 text, with `Buffer` where it exists and `atob` elsewhere. */
function fromBase64(text: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buffer = Buffer.from(text, 'base64')
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  }
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** Prepends the one-byte format header to a payload. */
function frame(header: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.byteLength + 1)
  out[0] = header
  out.set(payload, 1)
  return out
}

/**
 * Encodes caller bytes into the stored form.
 *
 * @param data - The caller's bytes
 * @param compress - Whether to gzip; a value that does not shrink is stored uncompressed
 * @param asText - Whether to produce the text form instead of the binary form
 * @returns The value to hand to the Redis client
 */
export async function encodeValue(data: Uint8Array, compress: boolean, asText: boolean): Promise<Uint8Array | string> {
  let framed: Uint8Array | undefined
  if (compress && data.byteLength > 0) {
    const zipped = await transform(data, new CompressionStream('gzip'))
    if (zipped.byteLength < data.byteLength) framed = frame(HEADER_GZIP, zipped)
  }
  framed ??= frame(HEADER_RAW, data)
  return asText ? `${TEXT_PREFIX}${toBase64(framed)}` : framed
}

/**
 * Decodes a stored value back into the caller's bytes. Accepts the binary and the text
 * form regardless of how the reading instance is configured.
 *
 * @param stored - The value as the Redis client returned it
 * @param key - The normalized key, for error messages
 * @returns The caller's bytes, as a plain `Uint8Array` that aliases no driver buffer
 * @throws {@link StorageError} if the value was not written by this package or is corrupt
 */
export async function decodeValue(stored: Uint8Array | string, key: string): Promise<Uint8Array> {
  let framed: Uint8Array
  if (typeof stored === 'string') {
    if (!stored.startsWith(TEXT_PREFIX)) throw unrecognized(key)
    framed = fromBase64(stored.slice(TEXT_PREFIX.length))
  } else if (TEXT_PREFIX_BYTES.every((byte, index) => stored[index] === byte)) {
    // A TCP client reading a value that was written in the text form.
    framed = fromBase64(new TextDecoder().decode(stored.subarray(TEXT_PREFIX.length)))
  } else {
    framed = stored
  }

  const header = framed[0]
  if (header === HEADER_RAW) {
    const out = new Uint8Array(framed.byteLength - 1)
    out.set(framed.subarray(1))
    return out
  }
  if (header === HEADER_GZIP) {
    try {
      return await transform(framed.subarray(1), new DecompressionStream('gzip'))
    } catch (error: unknown) {
      throw new StorageError(`Value at '${key}' is marked as gzip but could not be decompressed`, { cause: error })
    }
  }
  throw unrecognized(key)
}

/** Builds the error for a value that carries neither format header. */
function unrecognized(key: string): StorageError {
  return new StorageError(`Value at '${key}' was not written by strands-redis-storage (unrecognized format header)`)
}
