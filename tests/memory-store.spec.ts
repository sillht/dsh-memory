import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  defaultMemoryRoot,
  MarkdownMemoryStore,
  MemoryConflictError,
  MemoryValidationError,
} from '../src/memory-store.ts'

const roots: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function store(): MarkdownMemoryStore {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-'))
  roots.push(root)
  return new MarkdownMemoryStore(new Context(), root)
}

describe('MarkdownMemoryStore', () => {
  it.each(['global', 'workspace'])('rejects one competing %s write within the same Store', async (kind) => {
    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/concurrent')
    const revision = kind === 'global'
      ? (await memory.readGlobal()).revision
      : (await memory.readWorkspace(scope)).revision
    const outcomes = await Promise.allSettled(['first', 'second'].map(name => kind === 'global'
      ? memory.commitGlobal({ expectedRevision: revision, content: name })
      : memory.commitWorkspace({ scope, expectedRevision: revision, changes: [{ action: 'put', record: {
        name, description: name, type: 'project', content: name,
      } }] })))
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.find(result => result.status === 'rejected')
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(MemoryConflictError)
    if (kind === 'global') expect((await memory.readGlobal()).content).toBe('first\n')
    else expect((await memory.readWorkspace(scope)).records.map(record => record.name)).toEqual(['first'])
  })

  it.each(['memory', 'MEMORY', 'Memory'])('rejects reserved index name %s without changing a generation', async (name) => {
    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/reserved')
    await memory.commitWorkspace({ scope, expectedRevision: (await memory.readWorkspace(scope)).revision,
      changes: [{ action: 'put', record: { name: 'existing-note', description: 'Keep this.', type: 'project', content: 'Original.' } }],
    })
    const before = await memory.readWorkspace(scope)
    await expect(memory.commitWorkspace({ scope, expectedRevision: before.revision,
      changes: [
        { action: 'delete', name: 'existing-note' },
        { action: 'put', record: { name, description: 'Invalid.', type: 'project', content: 'Must not publish.' } },
      ],
    })).rejects.toThrow(/reserved/)
    expect(await memory.readWorkspace(scope)).toEqual(before)
    expect(readFileSync(join(scope.directory, 'MEMORY.md'), 'utf8')).toBe(before.index)
  })

  it('initializes and revision-checks GLOBAL.md', async () => {
    const memory = store()
    memory.initialize()
    const initial = await memory.readGlobal()
    expect(initial.content).toContain('# Global Memory')

    const committed = await memory.commitGlobal({
      expectedRevision: initial.revision,
      content: '# Global Memory\n\n- Prefer Chinese.\n\n',
    })
    expect(committed.revision).not.toBe(initial.revision)
    expect((await memory.readGlobal()).content).toBe('# Global Memory\n\n- Prefer Chinese.\n')

    await expect(memory.commitGlobal({
      expectedRevision: initial.revision,
      content: '# stale\n',
    })).rejects.toBeInstanceOf(MemoryConflictError)
  })

  it('publishes validated Workspace records with a generated index', async () => {
    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/example')
    const empty = await memory.readWorkspace(scope)

    const committed = await memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [{
        action: 'put',
        record: {
          name: 'review-before-publish',
          description: 'Run focused checks before publishing.',
          type: 'feedback',
          content: 'Run the smallest relevant checks before publishing.\n\n**Why:** Avoid preventable regressions.\n\n**How to apply:** Select checks from the changed surface.\n',
        },
      }],
    })
    const view = await memory.readWorkspace(scope)
    expect(view.revision).toBe(committed.revision)
    expect(view.records).toHaveLength(1)
    expect(view.index).toContain('[review-before-publish](review-before-publish.md)')
    expect(readFileSync(join(scope.directory, 'MEMORY.md'), 'utf8')).toBe(view.index)
    expect(readFileSync(join(scope.directory, 'review-before-publish.md'), 'utf8')).toContain('type: feedback')
  })

  it('discovers Workspaces through opaque ids without exposing Host paths', async () => {
    const memory = store()
    memory.initialize()
    const scopes = [memory.scopeForCwd('/work/zeta-project'), memory.scopeForCwd('/work/alpha-project')]
    for (const [index, scope] of scopes.entries()) {
      const empty = await memory.readWorkspace(scope)
      await memory.commitWorkspace({
        scope,
        expectedRevision: empty.revision,
        changes: [{ action: 'put', record: {
          name: `project-note-${index}`,
          description: `Project note ${index}.`,
          type: 'project',
          content: `Workspace ${index}.\n`,
        } }],
      })
    }

    const catalog = memory.listWorkspaces()
    expect(catalog.workspaces.map(entry => entry.displayName)).toEqual(['alpha-project', 'zeta-project'])
    expect(catalog.workspaces.every(entry => /^workspace:[a-f0-9]{64}$/u.test(entry.workspaceId))).toBe(true)
    expect(JSON.stringify(catalog)).not.toContain(scopes[0]!.key)
    expect(JSON.stringify(catalog)).not.toContain(scopes[0]!.directory)

    const selected = catalog.workspaces[0]!
    const view = memory.readWorkspaceById(selected.workspaceId)
    expect(view).toMatchObject({
      workspaceId: selected.workspaceId,
      displayName: 'alpha-project',
      recordCount: 1,
      records: [{ name: 'project-note-1', type: 'project' }],
    })
    expect(JSON.stringify(view)).not.toContain(scopes[1]!.directory)
    expect(memory.readWorkspaceById(`workspace:${'f'.repeat(64)}` as typeof selected.workspaceId)).toBeUndefined()
  })

  it('commits one canonical Workspace batch through an opaque id', async () => {
    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/browser-edit')
    const empty = await memory.readWorkspace(scope)
    await memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [{ action: 'put', record: {
        name: 'old-record',
        description: 'Will be replaced.',
        type: 'project',
        content: 'Old.\n',
      } }],
    })
    const summary = memory.listWorkspaces().workspaces[0]!
    const before = memory.readWorkspaceById(summary.workspaceId)!
    const committed = await memory.commitWorkspaceById({
      workspaceId: summary.workspaceId,
      expectedRevision: before.revision,
      changes: [
        { action: 'delete', name: 'old-record' },
        { action: 'put', record: {
          name: 'new-record',
          description: 'Created in the same generation.',
          type: 'feedback',
          content: 'New.\n',
        } },
      ],
    })
    expect(committed?.revision).not.toBe(before.revision)
    expect(memory.readWorkspaceById(summary.workspaceId)?.records).toEqual([{
      name: 'new-record',
      description: 'Created in the same generation.',
      type: 'feedback',
      content: 'New.\n',
    }])

    await expect(memory.commitWorkspaceById({
      workspaceId: summary.workspaceId,
      expectedRevision: before.revision,
      changes: [{ action: 'put', record: {
        name: 'stale-record',
        description: 'Must conflict.',
        type: 'project',
        content: 'Stale.\n',
      } }],
    })).rejects.toBeInstanceOf(MemoryConflictError)

    const stable = memory.readWorkspaceById(summary.workspaceId)!
    await expect(memory.commitWorkspaceById({
      workspaceId: summary.workspaceId,
      expectedRevision: stable.revision,
      changes: [
        { action: 'put', record: {
          name: 'out-of-order',
          description: 'Must not publish.',
          type: 'project',
          content: 'Invalid batch.\n',
        } },
        { action: 'delete', name: 'new-record' },
      ],
    })).rejects.toBeInstanceOf(MemoryValidationError)
    expect(memory.readWorkspaceById(summary.workspaceId)?.revision).toBe(stable.revision)
  })

  it('deletes a record as one revision-checked Workspace generation', async () => {
    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/delete')
    const empty = await memory.readWorkspace(scope)
    const created = await memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [{ action: 'put', record: {
        name: 'temporary-reference',
        description: 'A reference that will be removed.',
        type: 'reference',
        content: 'https://example.com\n',
      } }],
    })
    const deleted = await memory.commitWorkspace({
      scope,
      expectedRevision: created.revision,
      changes: [{ action: 'delete', name: 'temporary-reference' }],
    })
    expect(deleted.operation).toBe('delete')
    expect((await memory.readWorkspace(scope)).records).toEqual([])
  })

  it('rejects unsafe record names before writing', async () => {
    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/reject')
    const empty = await memory.readWorkspace(scope)
    await expect(memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [{ action: 'put', record: {
        name: '../escape',
        description: 'Must not leave the Workspace directory.',
        type: 'project',
        content: 'unsafe\n',
      } }],
    })).rejects.toBeInstanceOf(MemoryValidationError)
  })

  it('resolves only canonical receipt-owned Workspace keys', () => {
    const memory = store()
    const scope = memory.scopeForCwd('/work/recovery-target')
    expect(memory.workspaceTargetForKey(scope.key)).toEqual({
      key: scope.key,
      directory: scope.directory,
    })
    expect(() => memory.workspaceTargetForKey('../escape')).toThrow(MemoryValidationError)
    expect(() => memory.workspaceTargetForKey('not-a-workspace-key')).toThrow(MemoryValidationError)
  })

  it('renders only Global memory when a Session has no cwd', () => {
    const memory = store()
    memory.initialize()
    expect(memory.renderContext()).toContain('### Global Memory')
    expect(memory.renderContext()).not.toContain('### Current Workspace Memory Index')
    expect(memory.renderContext()).not.toContain('Revision:')
    expect(memory.renderContext()).not.toContain('sha256:')
  })

  it('resolves defaultMemoryRoot from DSH_HOME or os.homedir without falling back to cwd', () => {
    const prevDshHome = process.env.DSH_HOME
    const prevHome = process.env.HOME
    try {
      delete process.env.DSH_HOME
      delete process.env.HOME
      expect(defaultMemoryRoot()).toBe(join(homedir(), '.dsh', 'memory'))

      process.env.DSH_HOME = '   '
      expect(defaultMemoryRoot()).toBe(join(homedir(), '.dsh', 'memory'))

      const customHome = join(tmpdir(), 'custom-dsh-home')
      process.env.DSH_HOME = customHome
      expect(defaultMemoryRoot()).toBe(join(resolve(customHome), 'memory'))
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  })

  it('preserves original non-ASCII and spaced Workspace display names while keeping ASCII directory keys', async () => {
    const memory = store()
    memory.initialize()
    const cases = [
      { cwd: '/secret-parent/工作区', expectedDisplayName: '工作区', expectedSlug: 'workspace' },
      { cwd: '/secret-parent/07-工作区', expectedDisplayName: '07-工作区', expectedSlug: '07' },
      { cwd: '/secret-parent/工作区1', expectedDisplayName: '工作区1', expectedSlug: '1' },
      { cwd: '/secret-parent/My Project 工作区', expectedDisplayName: 'My Project 工作区', expectedSlug: 'my-project' },
    ]

    for (const item of cases) {
      const scope = memory.scopeForCwd(item.cwd)
      expect(scope.key).toMatch(new RegExp(`^${item.expectedSlug}-[a-f0-9]{16}$`, 'u'))
      expect(memory.workspaceDisplayNameForCwd(item.cwd)).toBe(item.expectedDisplayName)
      expect(memory.workspaceReferenceForCwd(item.cwd).displayName).toBe(item.expectedDisplayName)

      const empty = await memory.readWorkspace(scope)
      await memory.commitWorkspace({
        scope,
        expectedRevision: empty.revision,
        changes: [{ action: 'put', record: {
          name: 'note',
          description: 'Chinese workspace test.',
          type: 'project',
          content: 'Body.\n',
        } }],
      })
    }

    const rootCwd = resolve('/')
    expect(memory.workspaceDisplayNameForCwd(rootCwd)).toBe('workspace')
    expect(memory.workspaceReferenceForCwd(rootCwd).displayName).toBe('workspace')

    const catalog = memory.listWorkspaces()
    expect(catalog.workspaces.map(entry => entry.displayName).sort())
      .toEqual(cases.map(item => item.expectedDisplayName).sort())
    for (const item of cases) {
      const ref = memory.workspaceReferenceForCwd(item.cwd)
      const view = memory.readWorkspaceById(ref.workspaceId)
      expect(view?.displayName).toBe(item.expectedDisplayName)
      const serialized = JSON.stringify(view)
      const normalizedCwd = resolve(item.cwd)
      expect(serialized).not.toContain(normalizedCwd)
      expect(serialized).not.toContain(JSON.stringify(normalizedCwd).slice(1, -1))
      expect(serialized).not.toContain('secret-parent')
    }
  })

  it('retains workspace metadata across Browser edits, deletes, and clearing without affecting revision', async () => {
    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/中文工作区')
    const empty = await memory.readWorkspace(scope)
    const created = await memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [{ action: 'put', record: {
        name: 'alpha',
        description: 'Initial note.',
        type: 'project',
        content: 'Alpha.\n',
      } }],
    })

    const metadataPath = join(scope.directory, '.workspace.json')
    expect(existsSync(metadataPath)).toBe(true)
    expect(JSON.parse(readFileSync(metadataPath, 'utf8'))).toMatchObject({
      displayName: '中文工作区',
      recordUpdatedAt: { alpha: expect.any(Number) },
    })

    const ref = memory.workspaceReferenceForCwd('/work/中文工作区')
    // Removing metadata must not change the computed revision
    rmSync(metadataPath)
    const withoutMetadata = await memory.readWorkspace(scope)
    expect(withoutMetadata.revision).toBe(created.revision)
    // Restore metadata via commitWorkspace with cwd
    const updated = await memory.commitWorkspace({
      scope,
      expectedRevision: created.revision,
      changes: [{ action: 'put', record: {
        name: 'alpha',
        description: 'Updated note.',
        type: 'project',
        content: 'Alpha v2.\n',
      } }],
    })
    expect(existsSync(metadataPath)).toBe(true)

    // Browser-side edit (no cwd) must preserve metadata
    const afterBrowserEdit = await memory.commitWorkspaceById({
      workspaceId: ref.workspaceId,
      expectedRevision: updated.revision,
      changes: [{ action: 'put', record: {
        name: 'beta',
        description: 'Second note.',
        type: 'feedback',
        content: 'Beta.\n',
      } }],
    })
    expect(memory.readWorkspaceById(ref.workspaceId)?.displayName).toBe('中文工作区')

    // Clearing all records through Browser-side delete must still preserve metadata
    const afterClear = await memory.commitWorkspaceById({
      workspaceId: ref.workspaceId,
      expectedRevision: afterBrowserEdit!.revision,
      changes: [
        { action: 'delete', name: 'alpha' },
        { action: 'delete', name: 'beta' },
      ],
    })
    expect(afterClear).toBeDefined()
    expect(memory.readWorkspaceById(ref.workspaceId)).toMatchObject({
      displayName: '中文工作区',
      recordCount: 0,
      records: [],
    })
    expect(existsSync(metadataPath)).toBe(true)
    expect(JSON.parse(readFileSync(metadataPath, 'utf8'))).toEqual({ displayName: '中文工作区' })
  })

  it('falls back safely when legacy directories lack metadata or have corrupted metadata', async () => {
    const memory = store()
    memory.initialize()
    const legacyScope = memory.scopeForCwd('/work/07-工作区')
    const corruptScope = memory.scopeForCwd('/work/工作区1')

    for (const scope of [legacyScope, corruptScope]) {
      mkdirSync(scope.directory, { recursive: true })
      writeFileSync(join(scope.directory, 'MEMORY.md'), '<!-- Generated by dsh-memory. Do not edit directly. -->\n', 'utf8')
    }
    writeFileSync(join(corruptScope.directory, '.workspace.json'), '{not-json', 'utf8')

    expect(memory.readWorkspaceById(memory.workspaceReferenceForCwd('/work/07-工作区').workspaceId)?.displayName)
      .toBe('07')
    expect(memory.readWorkspaceById(memory.workspaceReferenceForCwd('/work/工作区1').workspaceId)?.displayName)
      .toBe('1')

    // Invalid displayName content (multiline / empty) also falls back safely
    writeFileSync(join(corruptScope.directory, '.workspace.json'), JSON.stringify({ displayName: 'bad\nname' }), 'utf8')
    expect(memory.readWorkspaceById(memory.workspaceReferenceForCwd('/work/工作区1').workspaceId)?.displayName)
      .toBe('1')
    writeFileSync(join(corruptScope.directory, '.workspace.json'), JSON.stringify({ displayName: '   ' }), 'utf8')
    expect(memory.readWorkspaceById(memory.workspaceReferenceForCwd('/work/工作区1').workspaceId)?.displayName)
      .toBe('1')
  })

  it('backfills missing metadata for existing legacy directories on read without creating absent directories', () => {
    const memory = store()
    memory.initialize()
    const existingScope = memory.scopeForCwd('/work/老项目目录')
    const absentScope = memory.scopeForCwd('/work/未建目录项目')

    mkdirSync(existingScope.directory, { recursive: true })
    writeFileSync(join(existingScope.directory, 'MEMORY.md'), '<!-- Generated by dsh-memory. Do not edit directly. -->\n', 'utf8')
    expect(existsSync(join(existingScope.directory, '.workspace.json'))).toBe(false)

    memory.renderContextSnapshot('/work/老项目目录')
    memory.renderContextSnapshot('/work/未建目录项目')

    expect(existsSync(join(existingScope.directory, '.workspace.json'))).toBe(true)
    expect(memory.listWorkspaces().workspaces).toMatchObject([{ displayName: '老项目目录' }])
    expect(existsSync(absentScope.directory)).toBe(false)
  })

  it('self-heals corrupted metadata on sync and no-op commitWorkspace, and keeps same-named Workspaces distinct', async () => {
    const memory = store()
    memory.initialize()
    const firstScope = memory.scopeForCwd('/work/team-a/工作区')
    const secondScope = memory.scopeForCwd('/work/team-b/工作区')
    const record = {
      name: 'shared-note',
      description: 'Same-named workspace note.',
      type: 'project' as const,
      content: 'Content.\n',
    }

    const firstEmpty = await memory.readWorkspace(firstScope)
    const firstCommitted = await memory.commitWorkspace({
      scope: firstScope,
      expectedRevision: firstEmpty.revision,
      changes: [{ action: 'put', record }],
    })
    const secondEmpty = await memory.readWorkspace(secondScope)
    await memory.commitWorkspace({
      scope: secondScope,
      expectedRevision: secondEmpty.revision,
      changes: [{ action: 'put', record }],
    })

    // Corrupt first workspace metadata and verify no-op commitWorkspace self-heals it
    const firstMetadata = join(firstScope.directory, '.workspace.json')
    writeFileSync(firstMetadata, '{corrupted', 'utf8')
    expect(memory.readWorkspaceById(memory.workspaceReferenceForCwd('/work/team-a/工作区').workspaceId)?.displayName)
      .toBe('workspace')
    const noopResult = await memory.commitWorkspace({
      scope: firstScope,
      expectedRevision: firstCommitted.revision,
      changes: [{ action: 'put', record }],
    })
    expect(noopResult.revision).toBe(firstCommitted.revision)
    expect(memory.readWorkspaceById(memory.workspaceReferenceForCwd('/work/team-a/工作区').workspaceId)?.displayName)
      .toBe('工作区')

    // Corrupt second workspace metadata and verify syncWorkspaceMetadata self-heals it
    const secondMetadata = join(secondScope.directory, '.workspace.json')
    writeFileSync(secondMetadata, JSON.stringify({ displayName: 'bad\nname' }), 'utf8')
    expect(memory.readWorkspaceById(memory.workspaceReferenceForCwd('/work/team-b/工作区').workspaceId)?.displayName)
      .toBe('workspace')
    memory.syncWorkspaceMetadata('/work/team-b/工作区')
    expect(memory.readWorkspaceById(memory.workspaceReferenceForCwd('/work/team-b/工作区').workspaceId)?.displayName)
      .toBe('工作区')

    // Invalid cwd passed to syncWorkspaceMetadata must never throw
    expect(() => memory.syncWorkspaceMetadata('relative/path')).not.toThrow()

    // Two same-named workspaces from different parents stay distinct and stably ordered
    const listed = memory.listWorkspaces().workspaces
    expect(listed).toHaveLength(2)
    expect(listed.map(entry => entry.displayName)).toEqual(['工作区', '工作区'])
    expect(new Set(listed.map(entry => entry.workspaceId)).size).toBe(2)
  })

  it('rejects empty or whitespace-only GLOBAL.md replacements while allowing non-empty edits', async () => {
    const memory = store()
    memory.initialize()
    const initial = await memory.readGlobal()

    for (const blank of ['', '   ', '\n\t  \r\n']) {
      await expect(memory.commitGlobal({
        expectedRevision: initial.revision,
        content: blank,
      })).rejects.toBeInstanceOf(MemoryValidationError)
    }

    expect((await memory.readGlobal()).content).toBe(initial.content)

    const trimmed = await memory.commitGlobal({
      expectedRevision: initial.revision,
      content: '# Global Memory\n',
    })
    expect(trimmed.operation).toBe('update')
    expect((await memory.readGlobal()).content).toBe('# Global Memory\n')
  })

  it('isolates a corrupted Workspace directory during listWorkspaces so healthy Workspaces remain visible', async () => {
    const memory = store()
    memory.initialize()
    const healthyScope = memory.scopeForCwd('/work/healthy-ws')
    const corruptScope = memory.scopeForCwd('/work/corrupt-ws')
    const empty = await memory.readWorkspace(healthyScope)
    await memory.commitWorkspace({
      scope: healthyScope,
      expectedRevision: empty.revision,
      changes: [{ action: 'put', record: {
        name: 'good-note',
        description: 'Healthy record.',
        type: 'project',
        content: 'Healthy.\n',
      } }],
    })
    mkdirSync(corruptScope.directory, { recursive: true })
    writeFileSync(join(corruptScope.directory, 'broken.md'), 'not-valid-frontmatter', 'utf8')

    const listed = memory.listWorkspaces()
    expect(listed.workspaces).toHaveLength(1)
    expect(listed.workspaces[0]?.displayName).toBe('healthy-ws')
  })

  it('tracks recordUpdatedAt in .workspace.json and sorts readWorkspaceById newest-first while keeping MEMORY.md A-Z', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-15T10:00:00.000Z'))

    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/recency')
    const { workspaceId } = memory.workspaceReferenceForCwd('/work/recency')
    const empty = await memory.readWorkspace(scope)

    const first = await memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [
        { action: 'put', record: { name: 'alpha-old', description: 'Alpha', type: 'project', content: 'A.\n' } },
        { action: 'put', record: { name: 'beta-keep', description: 'Beta', type: 'project', content: 'B.\n' } },
      ],
    })

    vi.advanceTimersByTime(1000)
    const second = await memory.commitWorkspace({
      scope,
      expectedRevision: first.revision,
      changes: [
        { action: 'put', record: { name: 'zebra-new', description: 'Zebra', type: 'project', content: 'Z.\n' } },
      ],
    })

    vi.advanceTimersByTime(1000)
    const third = await memory.commitWorkspace({
      scope,
      expectedRevision: second.revision,
      changes: [
        // Re-putting beta-keep with identical normalized content must NOT bump its timestamp.
        { action: 'put', record: { name: 'beta-keep', description: 'Beta', type: 'project', content: 'B.\n' } },
        { action: 'put', record: { name: 'alpha-old', description: 'Alpha updated', type: 'project', content: 'A2.\n' } },
      ],
    })

    const view = memory.readWorkspaceById(workspaceId)
    expect(view?.records.map(r => r.name)).toEqual(['alpha-old', 'zebra-new', 'beta-keep'])
    expect(view?.index).toBe(
      '<!-- Generated by dsh-memory. Do not edit directly. -->\n\n'
      + '- [alpha-old](alpha-old.md) — Alpha updated\n'
      + '- [beta-keep](beta-keep.md) — Beta\n'
      + '- [zebra-new](zebra-new.md) — Zebra\n',
    )

    // Deleting a record cleans up its key from .workspace.json
    await memory.commitWorkspaceById({
      workspaceId,
      expectedRevision: third.revision,
      changes: [{ action: 'delete', name: 'zebra-new' }],
    })
    const meta = JSON.parse(readFileSync(join(scope.directory, '.workspace.json'), 'utf8')) as {
      displayName?: string
      recordUpdatedAt?: Record<string, number>
    }
    expect(meta.displayName).toBe('recency')
    expect(Object.keys(meta.recordUpdatedAt ?? {}).sort()).toEqual(['alpha-old', 'beta-keep'])
    expect(meta.recordUpdatedAt?.['alpha-old']).toBeGreaterThan(meta.recordUpdatedAt?.['beta-keep'] ?? 0)
  })

  it('places legacy untimestamped records after timestamped ones in A-Z order and preserves timestamps on metadata backfill', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-15T11:00:00.000Z'))

    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/legacy-sort')
    const { workspaceId } = memory.workspaceReferenceForCwd('/work/legacy-sort')
    const empty = await memory.readWorkspace(scope)

    const first = await memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [
        { action: 'put', record: { name: 'legacy-z', description: 'LZ', type: 'project', content: 'LZ.\n' } },
        { action: 'put', record: { name: 'legacy-a', description: 'LA', type: 'project', content: 'LA.\n' } },
      ],
    })

    // Simulate legacy workspace without recordUpdatedAt or displayName
    rmSync(join(scope.directory, '.workspace.json'), { force: true })

    vi.advanceTimersByTime(1000)
    await memory.commitWorkspace({
      scope,
      expectedRevision: first.revision,
      changes: [
        { action: 'put', record: { name: 'fresh-mid', description: 'Fresh', type: 'project', content: 'F.\n' } },
      ],
    })

    const view = memory.readWorkspaceById(workspaceId)
    expect(view?.records.map(r => r.name)).toEqual(['fresh-mid', 'legacy-a', 'legacy-z'])

    // Remove displayName only, keep recordUpdatedAt, then trigger syncWorkspaceMetadata and no-op commit
    const metaPath = join(scope.directory, '.workspace.json')
    const currentMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as { recordUpdatedAt?: Record<string, number> }
    writeFileSync(metaPath, JSON.stringify({ recordUpdatedAt: currentMeta.recordUpdatedAt }), 'utf8')
    memory.syncWorkspaceMetadata('/work/legacy-sort')

    const afterBackfill = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      displayName?: string
      recordUpdatedAt?: Record<string, number>
    }
    expect(afterBackfill.displayName).toBe('legacy-sort')
    expect(afterBackfill.recordUpdatedAt).toEqual(currentMeta.recordUpdatedAt)

    // Corrupted or prototype-polluting .workspace.json must degrade gracefully
    writeFileSync(metaPath, '{"displayName":"legacy-sort","recordUpdatedAt":{"__proto__":999,"fresh-mid":-5,"legacy-a":"bad"}}', 'utf8')
    const degraded = memory.readWorkspaceById(workspaceId)
    expect(degraded?.records.map(r => r.name)).toEqual(['fresh-mid', 'legacy-a', 'legacy-z'])
  })

  it('handles equal timestamps with A-Z tie-breaker, avoids prototype lookup for constructor, and preserves timestamps on no-op commit backfill', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-15T12:00:00.000Z'))

    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/tie-break')
    const { workspaceId } = memory.workspaceReferenceForCwd('/work/tie-break')
    const empty = await memory.readWorkspace(scope)

    const first = await memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [
        { action: 'put', record: { name: 'zeta-same', description: 'Z', type: 'project', content: 'Z.\n' } },
        { action: 'put', record: { name: 'alpha-same', description: 'A', type: 'project', content: 'A.\n' } },
        { action: 'put', record: { name: 'constructor', description: 'C', type: 'project', content: 'C.\n' } },
      ],
    })

    // Remove constructor from recordUpdatedAt while keeping others, verifying prototype lookup does not break sort
    const metaPath = join(scope.directory, '.workspace.json')
    const parsedMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      displayName?: string
      recordUpdatedAt?: Record<string, number>
    }
    if (parsedMeta.recordUpdatedAt) Reflect.deleteProperty(parsedMeta.recordUpdatedAt, 'constructor')
    writeFileSync(metaPath, JSON.stringify({ recordUpdatedAt: parsedMeta.recordUpdatedAt }), 'utf8')

    // No-op commitWorkspace with identical record content should backfill displayName without clobbering recordUpdatedAt
    await memory.commitWorkspace({
      scope,
      expectedRevision: first.revision,
      changes: [
        { action: 'put', record: { name: 'alpha-same', description: 'A', type: 'project', content: 'A.\n' } },
      ],
    })

    const afterNoOp = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      displayName?: string
      recordUpdatedAt?: Record<string, number>
    }
    expect(afterNoOp.displayName).toBe('tie-break')
    expect(afterNoOp.recordUpdatedAt).toEqual(parsedMeta.recordUpdatedAt)

    const view = memory.readWorkspaceById(workspaceId)
    expect(view?.records.map(r => r.name)).toEqual(['alpha-same', 'zeta-same', 'constructor'])
  })

  it('rejects put content starting with YAML frontmatter while allowing Markdown horizontal rules and reading legacy double-frontmatter files', async () => {
    const memory = store()
    memory.initialize()
    const scope = memory.scopeForCwd('/work/frontmatter-guard')
    const { workspaceId } = memory.workspaceReferenceForCwd('/work/frontmatter-guard')
    const empty = await memory.readWorkspace(scope)

    const nestedFrontmatter = '---\nname: foo\ndescription: bar\nmetadata:\n  type: project\n---\n\nBody\n'
    await expect(memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [{ action: 'put', record: { name: 'foo', description: 'Outer', type: 'project', content: nestedFrontmatter } }],
    })).rejects.toThrow(/frontmatter/i)

    // Legitimate Markdown horizontal rules (---) must still be accepted
    const valid = await memory.commitWorkspace({
      scope,
      expectedRevision: empty.revision,
      changes: [
        { action: 'put', record: { name: 'rule-top', description: 'Top HR', type: 'project', content: '---\n\n# Section\n\n---\n' } },
        { action: 'put', record: { name: 'rule-mid', description: 'Mid HR', type: 'project', content: 'Body\n\n---\n\nMore\n' } },
      ],
    })
    expect(valid.operation).toBe('update')

    const crlfWithLeadingSpace = '\r\n  \r\n---\r\nname: foo\r\ndescription: bar\r\n---\r\nBody\r\n'
    await expect(memory.commitWorkspaceById({
      workspaceId,
      expectedRevision: valid.revision,
      changes: [{ action: 'put', record: { name: 'foo', description: 'Outer', type: 'project', content: crlfWithLeadingSpace } }],
    })).rejects.toThrow(/frontmatter/i)

    // Trailing whitespace on delimiters and YAML `...` closing delimiter must also be rejected
    const trailingSpaceAndDots = '--- \nname: foo\n... \n\nBody\n'
    await expect(memory.commitWorkspace({
      scope,
      expectedRevision: valid.revision,
      changes: [{ action: 'put', record: { name: 'foo', description: 'Outer', type: 'project', content: trailingSpaceAndDots } }],
    })).rejects.toThrow(/frontmatter/i)

    // Horizontal rule followed by a blank line and colon-containing prose must NOT be misclassified as frontmatter
    const hrWithColonProse = await memory.commitWorkspace({
      scope,
      expectedRevision: valid.revision,
      changes: [{ action: 'put', record: { name: 'rule-colon', description: 'HR with colon prose', type: 'project', content: '---\n\nNote: this is valid Markdown.\n\n---\n' } }],
    })
    expect(hrWithColonProse.operation).toBe('create')

    // Legacy double-frontmatter file already on disk must remain readable and repairable
    writeFileSync(
      join(scope.directory, 'legacy-double.md'),
      '---\nname: legacy-double\ndescription: Outer\nmetadata:\n  type: project\n---\n\n---\nname: legacy-double\ndescription: Inner\nmetadata:\n  type: project\n---\n\nOld body.\n',
      'utf8',
    )
    const readWithLegacy = await memory.readWorkspace(scope)
    const legacyRecord = readWithLegacy.records.find(r => r.name === 'legacy-double')
    expect(legacyRecord?.description).toBe('Outer')
    expect(legacyRecord?.content).toContain('Inner')
    expect(memory.readWorkspaceById(workspaceId)?.records.some(r => r.name === 'legacy-double')).toBe(true)

    const repaired = await memory.commitWorkspace({
      scope,
      expectedRevision: readWithLegacy.revision,
      changes: [{ action: 'put', record: { name: 'legacy-double', description: 'Outer', type: 'project', content: 'Old body.\n' } }],
    })
    expect(repaired.operation).toBe('update')
  })
})
