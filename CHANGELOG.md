# Changelog

All notable changes to `@sillht/dsh-memory` are documented in this file.

## [1.2.1] - 2026-12-07

### Fixed
- **Defensive resilience** ([#2](https://github.com/sillht/dsh-memory/issues/2), [#3](https://github.com/sillht/dsh-memory/pull/3)):
  - Gracefully convert `ENOENT` during `SessionConsolidator.prepare()` into a structured `not-found` consolidation error instead of surfacing raw internal filesystem errors.
  - Isolate corrupted `reviews/*.md` files during receipt scans (`listAll` / `listCommittingBySourceSession`) with a warning log instead of failing the entire session list.
  - Fall back safely to default consolidation settings with a warning log when `settings.yml` is corrupted at Host runtime.

## [1.2.0] - 2026-12-06

### Added
- **Stealth consolidation (default on)**:
  - Added `persistWorkerSessions` setting (default `false`, `settings.yml` format v3 with backward-compatible v1/v2 reads) and an opt-in Settings UI checkbox (`保留整理审计会话` / `Keep consolidation audit Sessions`).
  - When disabled (default), consolidation runs purely in memory without calling `sessions.flush()`, without registering a `Memory Consolidation` workspace, and without modifying `workspace.json`.
  - Added deterministic post-dispose cleanup (`src/consolidation-cleanup.ts`) restricted strictly to plugin-owned `session-memory-review-<hash>-attempt-<N>` IDs to remove DSH shadow/cache residue safely.
  - Added `committing` recovery fallback so stealth runs never deadlock on `pending-recovery`.

## [1.1.0] - 2026-12-06

### Added
- **Plugin-scoped serial consolidation queue**:
  - Added `ConsolidationQueue` (`src/client/consolidation-queue.ts`) instantiated at browser plugin scope (`src/client/index.ts`) so closing the Settings panel does not interrupt queued consolidation runs.
  - Removed global button lockout on the Sessions tab: users can click multiple sessions consecutively to queue them, click a queued button (`排队中 #N（点击取消）`) to dequeue, or clear pending items when queued.

## [1.0.0] - 2026-12-06

### Changed
- Reset package version line to `1.0.0` to cleanly separate `@sillht/dsh-memory` from upstream `0.1.x`.

### Fixed
- Resolved `defaultMemoryRoot()` via `os.homedir()` instead of falling back to `process.cwd()` on Windows when `DSH_HOME`/`HOME` are unset (`06a593a`).
- Exposed real absolute `debugLogPath` (via `debug.pathFor()`) and resolved `debugLocation` in Settings UI instead of displaying unexpanded `$DSH_HOME` templates (`06a593a`).
- Added 1x automatic retry in `SessionConsolidationRunner` for malformed tool JSON `provider-failed` (`MALFORMED_RESPONSE`) errors, plus JSON hygiene guidance in worker rules (`42d0e8c`).
- Fixed `WorkerSessionPlanReplay` to accept DSH format v4 `{ kind: 'plugin:dsh-memory' }` evidence sources while remaining compatible with legacy format (`42d0e8c`).
