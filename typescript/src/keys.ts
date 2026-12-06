// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { StorageKeyError } from './errors.js'

/**
 * Symbol the SDK looks for to tell that a storage is already scoped, so its subsystems
 * (context offloader, memory stores) do not apply their default prefix a second time.
 *
 * The SDK registers it with `Symbol.for`, which is what lets a third-party backend set
 * the same symbol without importing an SDK internal.
 */
export const NAMESPACED = Symbol.for('strands.storage.namespaced')

/**
 * Validates and normalizes a storage key: collapses runs of `/`, strips leading and
 * trailing `/`, and rejects empty keys, `..` segments and backslashes.
 *
 * Behaviourally identical to the Strands SDK's internal key normalization, which is not
 * part of the public API surface. Reimplemented here so this package does not depend on
 * unexported SDK internals while still producing keys that are byte-for-byte consistent
 * with the shipped `Storage` implementations. The unit tests compare the two.
 *
 * @param key - The raw key to normalize
 * @returns The normalized key
 * @throws {@link StorageKeyError} if the key is empty, or contains a `..` segment or a backslash
 */
export function normalizeKey(key: string): string {
  if (key.includes('\\')) {
    throw new StorageKeyError(`Invalid storage key '${key}': backslashes are not allowed`)
  }
  const segments = key.split('/').filter(Boolean)
  if (segments.length === 0) {
    throw new StorageKeyError('Storage key must not be empty')
  }
  if (segments.includes('..')) {
    throw new StorageKeyError(`Invalid storage key '${key}': '..' path segments are not allowed`)
  }
  return segments.join('/')
}

/**
 * Normalizes a list prefix: collapses slash runs, strips leading slashes, and preserves
 * a single trailing slash when the caller supplied one. Unlike a key, an empty prefix is
 * valid and matches everything.
 *
 * Matches the Strands SDK's internal prefix normalization (see {@link normalizeKey}).
 *
 * @param prefix - The raw prefix to normalize
 * @returns The normalized prefix
 * @throws {@link StorageKeyError} if the prefix contains a `..` segment or a backslash
 */
export function normalizePrefix(prefix: string): string {
  if (prefix.includes('\\')) {
    throw new StorageKeyError(`Invalid storage prefix '${prefix}': backslashes are not allowed`)
  }
  const parts = prefix.split('/')
  const segments = parts.filter(Boolean)
  if (segments.includes('..')) {
    throw new StorageKeyError(`Invalid storage prefix '${prefix}': '..' path segments are not allowed`)
  }
  const joined = segments.join('/')
  return parts[parts.length - 1] === '' && joined ? `${joined}/` : joined
}

/**
 * Escapes the characters Redis treats as glob syntax in a `SCAN MATCH` pattern, so a
 * literal `*`, `?`, `[`, `]` or `\` in a key or prefix only ever matches itself.
 *
 * @param literal - Text that must match exactly
 * @returns The text with every glob metacharacter backslash-escaped
 */
export function escapeGlob(literal: string): string {
  return literal.replace(/[\\*?[\]]/g, '\\$&')
}
