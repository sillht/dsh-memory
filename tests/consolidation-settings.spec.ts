import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConsolidationSettingsStore,
  readConsolidationModelCatalog,
  resolveConsolidationOutputTokens,
  selectionIsAvailable,
} from '../src/consolidation-settings.ts'
import { parseConsolidationModelCatalogResponse } from '../src/protocol.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function setup(): { root: string; store: ConsolidationSettingsStore } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-settings-'))
  roots.push(root)
  return { root, store: new ConsolidationSettingsStore(root, { provider: 'default', model: 'cheap' }) }
}

describe('ConsolidationSettingsStore', () => {
  it('persists one CAS-checked model selection without credentials', () => {
    const { store } = setup()
    const initial = store.read()
    expect(initial.selection).toEqual({ provider: 'default', model: 'cheap' })
    expect(initial.debugEnabled).toBe(false)
    expect(initial.persistWorkerSessions).toBe(false)
    const committed = store.commit({
      expectedRevision: initial.revision,
      selection: { provider: 'openai', model: 'gpt-small' },
      debugEnabled: true,
    })
    expect(committed.status).toBe('committed')
    expect(store.read().selection).toEqual({ provider: 'openai', model: 'gpt-small' })
    expect(store.read().debugEnabled).toBe(true)
    expect(store.read().persistWorkerSessions).toBe(false)
    expect(readFileSync(store.path, 'utf8')).toBe('format: 3\nprovider: openai\nmodel: gpt-small\ndebug: true\npersistWorkerSessions: false\n')
    expect(store.commit({
      expectedRevision: initial.revision,
      selection: { provider: 'other', model: 'other' },
      debugEnabled: false,
    })).toMatchObject({ status: 'conflict' })
  })

  it('rejects malformed settings files in strict mode and falls back safely when warn is provided', () => {
    const { root, store } = setup()
    writeFileSync(join(root, 'settings.yml'), 'format: 1\nprovider: ok\nmodel: ok\nsecret: no\n')
    expect(() => store.read()).toThrow(/unknown fields/)

    const warnings: string[] = []
    const resilient = new ConsolidationSettingsStore(
      root,
      { provider: 'default', model: 'cheap' },
      message => warnings.push(message),
    )
    expect(resilient.read()).toMatchObject({
      selection: { provider: 'default', model: 'cheap' },
      debugEnabled: false,
      persistWorkerSessions: false,
    })
    expect(warnings).toHaveLength(1)
  })

  it('reads format 1 and format 2 settings with persistWorkerSessions disabled', () => {
    const { root, store } = setup()
    writeFileSync(join(root, 'settings.yml'), 'format: 1\nprovider: existing\nmodel: cheap\n')
    expect(store.read()).toMatchObject({
      selection: { provider: 'existing', model: 'cheap' },
      debugEnabled: false,
      persistWorkerSessions: false,
    })
    writeFileSync(join(root, 'settings.yml'), 'format: 2\nprovider: existing\nmodel: cheap\ndebug: true\n')
    expect(store.read()).toMatchObject({
      selection: { provider: 'existing', model: 'cheap' },
      debugEnabled: true,
      persistWorkerSessions: false,
    })
  })

  it('projects active text models and isolates one provider catalog failure', async () => {
    const { store } = setup()
    const catalog = await readConsolidationModelCatalog({
      listProviders: () => [{ id: 'active', name: 'Active' }, { id: 'broken', name: 'Broken' }],
      async listModels(provider) {
        if (provider === 'broken') throw new Error('catalog offline')
        return [
          { provider, id: 'text', name: 'Text', inputModalities: ['text'] },
          { provider, id: 'image', name: 'Image', inputModalities: ['image'] },
        ]
      },
      async resolveModelInfo() { return {} },
    }, store)
    expect(catalog.providers).toEqual([{ id: 'active', name: 'Active', models: [{ id: 'text', name: 'Text' }] }])
    expect(catalog.failures).toEqual([{ provider: 'broken', message: 'catalog offline' }])
    expect(selectionIsAvailable(catalog, { provider: 'active', model: 'text' })).toBe(true)
    expect(selectionIsAvailable(catalog, { provider: 'active', model: 'image' })).toBe(false)
  })

  it('caps the desired output budget at each selected model adapter limit', async () => {
    const calls: unknown[] = []
    const llm = {
      listProviders: () => [],
      async listModels() { return [] },
      async resolveModelInfo(provider: string, model: string, signal?: AbortSignal) {
        calls.push({ provider, model, signal })
        if (model === 'unknown-cap') return {}
        return { defaultMaxTokens: model === 'small' ? 2048 : 16384 }
      },
    }
    const signal = new AbortController().signal
    await expect(resolveConsolidationOutputTokens(
      llm,
      { provider: 'provider-a', model: 'small' },
      8192,
      signal,
    )).resolves.toBe(2048)
    await expect(resolveConsolidationOutputTokens(
      llm,
      { provider: 'provider-a', model: 'large' },
      8192,
      signal,
    )).resolves.toBe(8192)
    await expect(resolveConsolidationOutputTokens(
      llm,
      { provider: 'provider-a', model: 'unknown-cap' },
      8192,
      signal,
    )).resolves.toBe(8192)
    expect(calls).toEqual([
      { provider: 'provider-a', model: 'small', signal },
      { provider: 'provider-a', model: 'large', signal },
      { provider: 'provider-a', model: 'unknown-cap', signal },
    ])
  })

  it('rejects invalid adapter-owned output limits', async () => {
    await expect(resolveConsolidationOutputTokens({
      listProviders: () => [],
      async listModels() { return [] },
      async resolveModelInfo() { return { defaultMaxTokens: 0 } },
    }, { provider: 'provider-a', model: 'broken' }, 8192)).rejects.toThrow(/model output-token limit/)
  })

  it('omits empty or whitespace-only model descriptions so protocol validation succeeds', async () => {
    const { store } = setup()
    const catalog = await readConsolidationModelCatalog({
      listProviders: () => [{ id: 'p1', name: 'Provider 1' }],
      async listModels(provider) {
        return [
          { provider, id: 'empty-desc', name: 'Empty Desc', description: '' },
          { provider, id: 'blank-desc', name: 'Blank Desc', description: '   \t  ' },
          { provider, id: 'valid-desc', name: 'Valid Desc', description: '  Fast text model  ' },
        ]
      },
      async resolveModelInfo() { return {} },
    }, store)

    expect(catalog.providers).toEqual([{
      id: 'p1',
      name: 'Provider 1',
      models: [
        { id: 'empty-desc', name: 'Empty Desc' },
        { id: 'blank-desc', name: 'Blank Desc' },
        { id: 'valid-desc', name: 'Valid Desc', description: 'Fast text model' },
      ],
    }])
    expect(() => parseConsolidationModelCatalogResponse(catalog)).not.toThrow()
  })
})
