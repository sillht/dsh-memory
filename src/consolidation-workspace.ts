/** Dedicated DSH Workspace placement for internal consolidation audit Sessions. */

import { mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session'

export const CONSOLIDATION_WORKSPACE_TITLE = 'Memory Consolidation'
export const CONSOLIDATION_WORKSPACE_DIRECTORY = 'consolidator-workspace'

/** Match only the plugin-owned operational cwd without resolving arbitrary Session paths. */
export function isConsolidationWorkspaceCwd(cwd: string | undefined, directory: string): boolean {
  if (cwd === undefined || !isAbsolute(cwd)) return false
  const candidate = resolve(cwd)
  const expected = resolve(directory)
  if (samePath(candidate, expected)) return true
  try {
    return samePath(candidate, realpathSync(expected))
  } catch {
    return false
  }
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

export interface MemoryWorkspace {
  readonly path: string
  attachSession(sessionId: SessionId): Promise<void>
}

export interface MemoryWorkspaceCreator {
  create(path: string, title?: string): Promise<MemoryWorkspace>
}

/** DSH registry capabilities shared by worker placement and Session archive filtering. */
export interface MemoryWorkspaceRegistry extends MemoryWorkspaceCreator {
  readonly archivedSessionIds: readonly string[]
}

export interface PreparedConsolidationWorkspace {
  readonly cwd: string
  attachSession(sessionId: SessionId): Promise<void>
}

export interface ConsolidationWorkspacePlacement {
  prepare(): Promise<PreparedConsolidationWorkspace>
}

/** Keep worker logs physically separate and attach them to a native DSH Workspace when available. */
export class DedicatedConsolidationWorkspace implements ConsolidationWorkspacePlacement {
  constructor(
    readonly directory: string,
    private readonly getRegistry: () => MemoryWorkspaceCreator | undefined = () => undefined,
    private readonly shouldRegisterWorkspace: () => boolean = () => true,
  ) {}

  async prepare(): Promise<PreparedConsolidationWorkspace> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const directory = realpathSync(this.directory)
    if (!this.shouldRegisterWorkspace()) {
      return { cwd: directory, attachSession: async () => undefined }
    }
    const registry = this.getRegistry()
    if (registry === undefined) {
      return { cwd: directory, attachSession: async () => undefined }
    }
    const workspace = await registry.create(directory, CONSOLIDATION_WORKSPACE_TITLE)
    if (!samePath(workspace.path, directory)) {
      throw new Error(`consolidation Workspace resolved to an unexpected path: ${workspace.path}`)
    }
    return {
      cwd: workspace.path,
      attachSession: sessionId => workspace.attachSession(sessionId),
    }
  }
}
