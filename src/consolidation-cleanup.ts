/** Deterministic post-dispose cleanup for ephemeral consolidation worker artifacts. */

import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const WORKER_SESSION_ID_PATTERN = /^session-memory-review-[a-f0-9]{64}-attempt-[1-9]\d*$/u

export interface EphemeralCleanupResult {
  readonly removed: readonly string[]
}

/**
 * Remove only DSH internal artifacts whose exact name matches the plugin-owned
 * deterministic `workerSessionId`. Never scans or touches user Sessions.
 */
export function cleanupEphemeralWorkerArtifacts(
  dshHome: string,
  workerSessionId: string,
): EphemeralCleanupResult {
  if (!WORKER_SESSION_ID_PATTERN.test(workerSessionId)) {
    return { removed: [] }
  }
  const removed: string[] = []

  const shadowDir = join(dshHome, 'compaction-spine', 'shadow', workerSessionId)
  if (removeIfPresent(shadowDir, true)) removed.push(shadowDir)

  const projCacheFile = join(dshHome, 'storages', 'session_projcache', 'sessions', `${workerSessionId}.json`)
  if (removeIfPresent(projCacheFile, false)) removed.push(projCacheFile)

  const sessionsRoot = join(dshHome, 'sessions')
  if (existsSync(sessionsRoot)) {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const wsDir = join(sessionsRoot, entry.name)
      const candidate = join(wsDir, workerSessionId)
      if (removeIfPresent(candidate, true)) {
        removed.push(candidate)
        if (entry.name.includes('consolidator-workspace') && isEmptyDirectory(wsDir)) {
          if (removeIfPresent(wsDir, true)) removed.push(wsDir)
        }
      }
    }
  }

  return { removed }
}

function removeIfPresent(targetPath: string, recursive: boolean): boolean {
  if (!existsSync(targetPath)) return false
  rmSync(targetPath, { recursive, force: true })
  return !existsSync(targetPath)
}

function isEmptyDirectory(directory: string): boolean {
  try {
    return readdirSync(directory).length === 0
  } catch {
    return false
  }
}
