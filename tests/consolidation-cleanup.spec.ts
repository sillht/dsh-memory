import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanupEphemeralWorkerArtifacts } from '../src/consolidation-cleanup.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('cleanupEphemeralWorkerArtifacts', () => {
  it('removes only exact workerSessionId artifacts and preserves all user sessions', () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-memory-cleanup-'))
    roots.push(dshHome)
    const workerId = `session-memory-review-${'a'.repeat(64)}-attempt-1`
    const userId = 'session-11111111-2222-3333-4444-555555555555'

    const workerShadow = join(dshHome, 'compaction-spine', 'shadow', workerId)
    const userShadow = join(dshHome, 'compaction-spine', 'shadow', userId)
    mkdirSync(workerShadow, { recursive: true })
    mkdirSync(userShadow, { recursive: true })
    writeFileSync(join(workerShadow, 'owner'), '12345')
    writeFileSync(join(userShadow, 'owner'), '12345')

    const projCacheDir = join(dshHome, 'storages', 'session_projcache', 'sessions')
    mkdirSync(projCacheDir, { recursive: true })
    const workerCache = join(projCacheDir, `${workerId}.json`)
    const userCache = join(projCacheDir, `${userId}.json`)
    writeFileSync(workerCache, '{}')
    writeFileSync(userCache, '{}')

    const consolidatorWs = join(dshHome, 'sessions', '--C-Users-test-.dsh-memory-consolidator-workspace--')
    const workerSessionDir = join(consolidatorWs, workerId)
    const userWs = join(dshHome, 'sessions', '--C-Users-test-project--')
    const userSessionDir = join(userWs, userId)
    mkdirSync(workerSessionDir, { recursive: true })
    mkdirSync(userSessionDir, { recursive: true })
    writeFileSync(join(workerSessionDir, 'session.v4.jsonl.zstd'), 'data')
    writeFileSync(join(userSessionDir, 'session.v4.jsonl.zstd'), 'data')

    const result = cleanupEphemeralWorkerArtifacts(dshHome, workerId)

    expect(result.removed.length).toBeGreaterThanOrEqual(3)
    expect(existsSync(workerShadow)).toBe(false)
    expect(existsSync(workerCache)).toBe(false)
    expect(existsSync(workerSessionDir)).toBe(false)
    expect(existsSync(consolidatorWs)).toBe(false)

    expect(existsSync(userShadow)).toBe(true)
    expect(existsSync(userCache)).toBe(true)
    expect(existsSync(userSessionDir)).toBe(true)
  })

  it('refuses to delete anything for non-worker session ids', () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-memory-cleanup-guard-'))
    roots.push(dshHome)
    const userId = 'session-11111111-2222-3333-4444-555555555555'
    const userShadow = join(dshHome, 'compaction-spine', 'shadow', userId)
    mkdirSync(userShadow, { recursive: true })

    expect(cleanupEphemeralWorkerArtifacts(dshHome, userId)).toEqual({ removed: [] })
    expect(existsSync(userShadow)).toBe(true)
  })
})
