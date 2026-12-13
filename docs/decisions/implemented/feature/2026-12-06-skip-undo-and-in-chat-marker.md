# Skip / Undo Skip & In-Chat Consolidation Marker

> **Status: Partially Superseded** — Workspace-only offline consolidation and `skip`/`unskip` remain active; `in-chat-committed` coverage detection (requiring no newer user message after the last successful workspace `memory_update`) and the UI re-consolidate (`forceInChat`) action were refined in [2026-12-13-direct-llm-stealth-inchat-coverage-and-failure-ux.md](../architecture/2026-12-13-direct-llm-stealth-inchat-coverage-and-failure-ux.md).

- Date: 2026-12-06
- Status: Implemented

## Context

Users wanted explicit control over whether a completed Session should be consolidated, without deleting original chat logs, and wanted Sessions that already committed Workspace memory via `memory_update` during live chat to avoid redundant manual consolidation prompts. In addition, offline Session consolidation must never mutate `GLOBAL.md`.

## Decision

1. **Workspace-only Session Consolidation**: Remove `replace-global` from the worker tool schema and reject `replace-global` in `parseChange()` while preserving historical receipt deserialization compatibility.
2. **Terminal Marker States**: Add `'skipped'` and `'in-chat-committed'` to `ConsolidationReceiptState` and `SessionReceiptState`.
3. **Skip & Undo Skip**:
   - Add `SessionConsolidationRunner.skip()` (`sessions/skip`) to write a zero-attempt `'skipped'` receipt for the current `sourceRevision` without invoking any model.
   - Treat `'skipped'` on the current `sourceRevision` as an idempotent terminal state in `runner.run()`.
   - Add `SessionConsolidationRunner.unskip()` (`sessions/unskip`) backed by `ConsolidationReceiptStore.deleteSkipped()`, which only deletes pure zero-attempt `'skipped'` receipts and refuses when a `committing` transaction is pending.
4. **In-Chat Consolidation Marker**:
   - Persist pending `{ sessionId, workspaceKey }` markers in `$DSH_HOME/memory/reviews/in-chat-markers.json` via `InChatConsolidationStore` when `memory_update` (`update_workspace`) commits successfully.
   - Promote eligible ended Sessions to `'in-chat-committed'` in `SessionCatalog.list()` under the review lock, aborting promotion if any receipt already exists on disk.
   - Clear pending markers on `runner.run()`, `runner.skip()`, and `runner.unskip()` so stale markers cannot leak into later revisions.
