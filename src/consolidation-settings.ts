/** Persistent consolidation preferences and active DSH model catalog projection. */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse, stringify } from 'yaml'
import type { ConsolidationWorkerConfig } from './consolidation-worker.ts'
import type {
  ConsolidationModelCatalogResponse,
  ConsolidationModelSelection,
  MemoryRevision,
} from './protocol.ts'

const SETTINGS_FORMAT = 3

export interface MemoryLlmCatalog {
  listProviders(): Array<{ id: string; name: string }>
  listModels(provider: string): Promise<Array<{
    provider: string
    id: string
    name: string
    description?: string
    inputModalities?: readonly string[]
  }>>
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ defaultMaxTokens?: number }>
  prepareCall?(
    config: {
      readonly provider: string
      readonly model: string
      readonly maxTokens?: number
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly config: Record<string, unknown>
    stream(options: Record<string, unknown>): AsyncIterable<unknown>
  }>
}

export interface ConsolidationSettingsView {
  readonly selection: ConsolidationModelSelection
  readonly debugEnabled: boolean
  readonly persistWorkerSessions: boolean
  readonly revision: MemoryRevision
}

/** Plugin-owned settings file; memory Markdown remains the only authoritative memory data. */
export class ConsolidationSettingsStore {
  readonly path: string

  constructor(
    root: string,
    private readonly defaults: Pick<ConsolidationWorkerConfig, 'provider' | 'model'> & {
      readonly persistWorkerSessions?: boolean
    },
    private readonly warn?: (message: string) => void,
  ) {
    this.path = join(root, 'settings.yml')
  }

  read(): ConsolidationSettingsView {
    const fallback = {
      selection: validateSelection(this.defaults),
      debugEnabled: false,
      persistWorkerSessions: this.defaults.persistWorkerSessions ?? false,
    }
    if (!existsSync(this.path)) {
      return { ...fallback, revision: settingsRevision(fallback) }
    }
    try {
      const settings = parseSettings(readFileSync(this.path, 'utf8'))
      return { ...settings, revision: settingsRevision(settings) }
    } catch (error: unknown) {
      if (this.warn === undefined) throw error
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`dsh-memory: failed to read settings.yml, falling back to defaults: ${message}`)
      return { ...fallback, revision: settingsRevision(fallback) }
    }
  }

  commit(input: {
    expectedRevision: MemoryRevision
    selection: ConsolidationModelSelection
    debugEnabled: boolean
    persistWorkerSessions?: boolean
  }): { status: 'committed'; revision: MemoryRevision } | { status: 'conflict'; currentRevision: MemoryRevision } {
    const current = this.read()
    if (current.revision !== input.expectedRevision) {
      return { status: 'conflict', currentRevision: current.revision }
    }
    const settings = {
      selection: validateSelection(input.selection),
      debugEnabled: validateDebugEnabled(input.debugEnabled),
      persistWorkerSessions: validatePersistWorkerSessions(input.persistWorkerSessions ?? current.persistWorkerSessions),
    }
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`
    let renamed = false
    try {
      writeFileSync(temporary, serializeSettings(settings), { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, this.path)
      renamed = true
    } finally {
      if (!renamed) {
        try {
          rmSync(temporary, { force: true })
        } catch {
          // Preserve the original failure if temporary cleanup also fails.
        }
      }
    }
    return { status: 'committed', revision: settingsRevision(settings) }
  }
}

/** Read active adapters and their text-capable model catalogs from DSH. */
export async function readConsolidationModelCatalog(
  llm: MemoryLlmCatalog,
  settings: ConsolidationSettingsStore,
): Promise<ConsolidationModelCatalogResponse> {
  const current = settings.read()
  const results = await Promise.all(llm.listProviders().map(async (provider) => {
    try {
      const models = (await llm.listModels(provider.id))
        .filter(model => model.inputModalities === undefined || model.inputModalities.includes('text'))
        .map((model) => {
          const description = typeof model.description === 'string' ? model.description.trim() : ''
          return {
            id: model.id,
            name: model.name,
            ...(description === '' ? {} : { description }),
          }
        })
      return { provider: { id: provider.id, name: provider.name, models }, failure: undefined }
    } catch (error: unknown) {
      return {
        provider: undefined,
        failure: { provider: provider.id, message: safeDiagnosticMessage(error) },
      }
    }
  }))
  return {
    available: true,
    selection: current.selection,
    debugEnabled: current.debugEnabled,
    persistWorkerSessions: current.persistWorkerSessions,
    revision: current.revision,
    providers: results.flatMap(result => result.provider === undefined ? [] : [result.provider]),
    failures: results.flatMap(result => result.failure === undefined ? [] : [result.failure]),
  }
}

export function selectionIsAvailable(
  catalog: ConsolidationModelCatalogResponse,
  selection: ConsolidationModelSelection,
): boolean {
  return catalog.providers.some(provider => provider.id === selection.provider
    && provider.models.some(model => model.id === selection.model))
}

/** Respect the selected model's adapter-owned output cap while retaining a plugin cost ceiling. */
export async function resolveConsolidationOutputTokens(
  llm: MemoryLlmCatalog,
  selection: ConsolidationModelSelection,
  ceiling: number,
  signal?: AbortSignal,
): Promise<number> {
  if (!Number.isSafeInteger(ceiling) || ceiling < 1) {
    throw new TypeError('consolidation output-token ceiling must be a positive safe integer')
  }
  const model = await llm.resolveModelInfo(selection.provider, selection.model, signal)
  const modelLimit = model.defaultMaxTokens
  if (modelLimit === undefined) return ceiling
  if (!Number.isSafeInteger(modelLimit) || modelLimit < 1) {
    throw new TypeError('DSH model output-token limit must be a positive safe integer')
  }
  return Math.min(ceiling, modelLimit)
}

function parseSettings(source: string): Omit<ConsolidationSettingsView, 'revision'> {
  let value: unknown
  try {
    value = parse(source)
  } catch (cause: unknown) {
    throw new TypeError('Memory consolidation settings are not valid YAML', { cause })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Memory consolidation settings must be an object')
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort().join(',')
  if (record.format === 1 && keys === 'format,model,provider') {
    return {
      selection: validateSelection({ provider: record.provider, model: record.model }),
      debugEnabled: false,
      persistWorkerSessions: false,
    }
  }
  if (record.format === 2 && keys === 'debug,format,model,provider') {
    return {
      selection: validateSelection({ provider: record.provider, model: record.model }),
      debugEnabled: validateDebugEnabled(record.debug),
      persistWorkerSessions: false,
    }
  }
  if (record.format !== SETTINGS_FORMAT || keys !== 'debug,format,model,persistWorkerSessions,provider') {
    throw new TypeError('Memory consolidation settings have missing or unknown fields')
  }
  return {
    selection: validateSelection({ provider: record.provider, model: record.model }),
    debugEnabled: validateDebugEnabled(record.debug),
    persistWorkerSessions: validatePersistWorkerSessions(record.persistWorkerSessions),
  }
}

function validateSelection(value: { provider: unknown; model: unknown }): ConsolidationModelSelection {
  if (typeof value.provider !== 'string' || value.provider.trim() === '' || /[\r\n]/u.test(value.provider)) {
    throw new TypeError('consolidation provider must be a non-empty single line')
  }
  if (typeof value.model !== 'string' || value.model.trim() === '' || /[\r\n]/u.test(value.model)) {
    throw new TypeError('consolidation model must be a non-empty single line')
  }
  return { provider: value.provider, model: value.model }
}

function validateDebugEnabled(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new TypeError('consolidation debug must be a boolean')
  return value
}

function validatePersistWorkerSessions(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new TypeError('consolidation persistWorkerSessions must be a boolean')
  return value
}

function serializeSettings(settings: Omit<ConsolidationSettingsView, 'revision'>): string {
  return stringify({
    format: SETTINGS_FORMAT,
    provider: settings.selection.provider,
    model: settings.selection.model,
    debug: settings.debugEnabled,
    persistWorkerSessions: settings.persistWorkerSessions,
  }, { lineWidth: 0 })
}

function settingsRevision(settings: Omit<ConsolidationSettingsView, 'revision'>): MemoryRevision {
  return `sha256:${createHash('sha256').update(serializeSettings(settings), 'utf8').digest('hex')}` as MemoryRevision
}

function safeDiagnosticMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message
    .replace(/(?:sk|key|token)-[A-Za-z0-9._-]{8,}/gu, '[REDACTED]')
    .replace(/[\r\n]+/gu, ' ')
    .trim() || 'model catalog failed'
}
