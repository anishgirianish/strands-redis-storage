// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { StorageError } from '@strands-agents/sdk'

/**
 * Thrown when a key or prefix is rejected before any Redis command is sent: an empty
 * key, a `..` segment, or a backslash.
 *
 * Extends the SDK's `StorageError`, so `catch (e) { if (e instanceof StorageError) }`
 * keeps working. Catch this subclass to tell a caller mistake from a backend failure.
 */
export class StorageKeyError extends StorageError {
  /**
   * @param message - Description of what is wrong with the key or prefix
   * @param options - Optional error options, including `cause`
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'StorageKeyError'
  }
}

/**
 * Thrown when a `RedisStorage` is constructed with an unsupported client or an invalid
 * option, or a write is given an invalid per-write option.
 *
 * Extends the SDK's `StorageError`.
 */
export class StorageConfigError extends StorageError {
  /**
   * @param message - Description of the unsupported client or invalid option
   * @param options - Optional error options, including `cause`
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'StorageConfigError'
  }
}
