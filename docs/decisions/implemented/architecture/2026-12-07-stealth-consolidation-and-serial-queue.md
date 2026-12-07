# Stealth Consolidation & Plugin-Scoped Serial Queue

- Date: 2026-12-07
- Status: Implemented (`@sillht/dsh-memory` v1.1.0 – v1.2.1)

## Context

Real-world daily usage on DSH Desktop surfaced two major UX and hygiene issues in manual Session consolidation:

1. **Table-wide UI lock & lost work on panel close**: Previously, triggering consolidation for one Session disabled the entire Sessions table until the attempt finished, and closing the Settings panel could discard in-flight UI state. Users with multiple finished Sessions had to wait for each one individually.
2. **Temporary session and workspace pollution**: Previously, every consolidation attempt flushed a worker Session to disk and created/reused a `Memory Consolidation` Workspace in DSH's sidebar. Even without explicit `sessions.flush()`, DSH's runtime also wrote internal shadow/cache directories (`compaction-spine/shadow/<workerId>`, `storages/session_projcache/sessions/<workerId>`) that accumulated over time.

## Decision

1. **Plugin-Scoped Click-to-Queue Serial Execution (`src/client/consolidation-queue.ts`, v1.1.0)**:
   - Instantiate a single `ConsolidationQueue` at the Browser plugin `apply()` level (`src/client/index.ts`) rather than inside React component state, so closing or switching away from Settings never interrupts queued runs.
   - Execute queued Sessions strictly serially (one RPC at a time) with deduplication, per-row button disabling, click-to-dequeue (`排队中 #N（点击取消）`), and an on-demand `清空排队 (N)` button shown only when items are waiting.
2. **Stealth Consolidation by Default (`src/consolidation-cleanup.ts`, `src/consolidation-settings.ts`, v1.2.0)**:
   - Add `persistWorkerSessions: boolean` (default `false`) to `settings.yml` (`format: 3`, backward-compatible with `format: 1` and `2`), exposed in Settings as an opt-in "Keep consolidation audit sessions" checkbox.
   - When `persistWorkerSessions === false`, skip `sessions.flush()`, skip `WorkspaceRegistry.create(..., 'Memory Consolidation')`, and after `handle.dispose()` run deterministic cleanup restricted strictly to exact worker IDs matching `/^session-memory-review-[a-f0-9]{64}-attempt-[1-9]\d*$/u` under `compaction-spine/shadow/`, `storages/session_projcache/sessions/`, and `sessions/*/`.
   - Handle stealth `committing` crash recovery gracefully in `SessionConsolidationRunner`: if the ephemeral worker Session is absent, converge to `committed` when the target Workspace already matches `plannedAfterRevision`; otherwise mark the stale receipt `internal-error` and allow a clean re-run.
3. **Defensive Resilience Hardening (v1.2.1)**:
   - Map `ENOENT` during `inspect()` to a structured `SessionConsolidationError('not-found', ...)`, isolate corrupted `reviews/*.md` files during receipt scans with warnings, and safely fall back to defaults with a warning when `settings.yml` is corrupted.

## Consequences

- Daily manual consolidation leaves zero temporary sessions, zero extra sidebar Workspaces, and zero shadow/cache accumulation unless the user explicitly enables audit persistence or Debug logging.
- Users can queue multiple Sessions in a few clicks and immediately return to normal chat while consolidation drains serially in the background.
- Historical audit replay remains fully available whenever "Keep consolidation audit sessions" is enabled.
