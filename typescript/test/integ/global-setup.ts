// Copyright strands-redis-storage contributors.
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const composeFile = fileURLToPath(new URL('./docker-compose.yml', import.meta.url))

/**
 * Runs `docker compose` against the integration backends.
 *
 * Asynchronous on purpose: a blocking call here stalls the test runner while it is
 * shutting its workers down.
 */
function compose(...args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', '-f', composeFile, ...args], { stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`docker compose ${args.join(' ')} exited with code ${code}`))
    })
  })
}

/**
 * Starts the integration backends and returns the teardown that removes them.
 * With STRANDS_INTEG_SKIP_DOCKER=1 it does nothing, for when the same ports are already served.
 */
export default async function setup(): Promise<() => Promise<void>> {
  if (process.env.STRANDS_INTEG_SKIP_DOCKER === '1') return async () => {}
  await compose('up', '-d', '--wait')
  return () => compose('down', '-v')
}
