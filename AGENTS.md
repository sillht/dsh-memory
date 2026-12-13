# AGENTS.md

**DSH Memory Lite** (`@sillht/dsh-memory-lite`) is a lightweight, local-first Markdown memory plugin for DeepSeek Harness (DSH `>=0.3.0-rc.1 <0.4.0-0`). It stores authoritative memory as readable Markdown under `$DSH_HOME/memory`, exposes only the current Workspace to an Agent, and runs stealth, direct-LLM offline consolidation over historical DSH Sessions.

## Start here

Before changing behavior, read:

1. [README.md](README.md) (or [README.en.md](README.en.md)) for the shipped surface, installation, and design summary;
2. [docs/architecture.md](docs/architecture.md) for the implemented components and request flows;
3. [docs/design.md](docs/design.md) for stable product decisions and deliberate exclusions;
4. [docs/session-consolidation.md](docs/session-consolidation.md) for the direct-LLM stealth consolidation protocol, receipts, and recovery semantics;
5. [docs/roadmap.md](docs/roadmap.md) for the current baseline and planned milestones;
6. [docs/development.md](docs/development.md) for verification, smoke scripts, and manual release commands;
7. [CHANGELOG.md](CHANGELOG.md) for version history and differences from upstream `hr98w/dsh-memory`.

Read the relevant record under `docs/decisions/implemented/` before changing an established architectural choice.

## Product boundaries

- Keep the product Session-native, local-first, lightweight, and usable without an external memory provider, vector database, or graph database.
- Markdown files under `$DSH_HOME/memory` are authoritative. Indexes (`MEMORY.md`), UI views, consolidation receipts, in-chat markers, and debug logs are derived or operational data.
- Persistent scopes are `global` and `workspace`. Do not add Agent, Preset, Session, provider, or cross-Workspace scopes without an explicit design change.
- **Offline consolidation never modifies `GLOBAL.md`**: enforced in three layers (prompt instructions, `memory_review_propose` tool schema, and Host commit validation). `GLOBAL.md` is updated only via manual editing in the Settings UI or explicit user-instructed online `memory_update`.
- **Stealth direct-LLM consolidation by default**: offline consolidation calls DSH `ctx.llm.prepareCall()` directly without creating temporary DSH Sessions or a consolidator workspace; the audit-session path is opt-in via `persistWorkerSessions`.
- Workspace recall uses progressive disclosure: inject `MEMORY.md`, then let the Agent open only relevant detailed files with existing file tools.
- Do not add a model-facing `memory_recall` tool. Reconsider this only if ordinary file search proves insufficient and evidence is recorded.
- Online writes and offline consolidation must go through `MemoryStore`; Consumers must not write `$DSH_HOME/memory` directly.
- The model may propose memory changes. Deterministic Host code owns scope resolution, validation, revision checks, and atomic commits. Session consolidation must minimize and redact model-facing evidence before commit.
- Model-visible memory must be reconstructable from the DSH Session log.
- Do not expose or search other Workspaces from an Agent turn.

## Repository layout

```text
src/index.ts                       Host Cordis entry, prompt/tool Consumers, RPC wiring
src/memory-store.ts                Markdown storage, validation, revisions, atomic commits
src/protocol.ts                    Host/Browser wire types and runtime parsers
src/host-contracts.ts              Typed contracts for DSH Host services
src/dsh-runtime.d.ts               Ambient types for DSH runtime / session-store modules
src/dsh-tools.d.ts                 Ambient types for DSH tool definitions
src/consolidation-evidence.ts      Session evidence extraction, redaction, and size limits
src/consolidation-worker.ts        Direct-LLM stealth & audit-session consolidation worker
src/consolidation-runner.ts        Serial run orchestration, commit barrier, crash recovery
src/consolidation-receipt.ts       Receipt persistence, state machine, commit coordinator
src/consolidation-replay.ts        Audit-session proposal replay for crash recovery
src/consolidation-settings.ts      settings.yml parsing, model catalog, defaults
src/consolidation-workspace.ts     Audit-mode workspace resolution
src/consolidation-debug-log.ts     Optional JSONL debug trace logger
src/session-catalog.ts             Workspace session discovery, cold title lookup, in-chat coverage
src/session-consolidator.ts        Single-session consolidation facade
src/in-chat-markers.ts             Persistent in-chat memory_update marker store
src/client/                        Browser Cordis entry, single-column themed UI, serial queue
tests/                             Unit and assembled plugin tests (Vitest)
scripts/                           Local RPC and concurrency verification scripts
docs/architecture.md               Implemented structure and request flows
docs/design.md                     Stable product rules and deliberate exclusions
docs/session-consolidation.md      Offline consolidation protocol, states, and config
docs/roadmap.md                    Current baseline and ordered milestones
docs/development.md                Commands, verification, and manual npm release workflow
docs/decisions/implemented/        Durable non-trivial decisions (ADRs)
CHANGELOG.md                       Version history and fork evolution notes
cordis.patch.yml                   Bundle layer that inserts the Host entry
```

The repository root is also the npm package root. Host and Browser run in separate Cordis trees and communicate only through validated Connection RPC values.

## Commands

```sh
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run check
npm pack --dry-run
```

Use `pnpm run check` before handing off a code change. Run the narrower command while iterating, then the full local check once. Releases use manual local `npm publish` with 2FA (see [docs/development.md](docs/development.md)). Do not publish, push, create a remote, or change npm ownership unless the user explicitly requests it.

## Implementation rules

- TypeScript is strict ESM. Keep exported contracts typed and avoid `any`.
- Every Cordis registration is a reversible effect. Use `ctx.effect()`, `ctx.on()`, or a registration API whose disposer is owned by an effect.
- Declare every service read through `ctx.get()` in Cordis `inject`; optional Web-only capabilities belong in optional child fibers.
- Keep Host, model Tool, Session worker, and Browser UI as Consumers of `MemoryStore`.
- Treat the Host/Browser wire as hostile input: parse request and response values at runtime on both sides.
- Browser RPC stays loopback-only. The Browser must never submit a memory root, absolute path, Workspace key, or cwd.
- Workspace mutation scope comes from the executing Agent Session. Browser Workspace selection must resolve an opaque id through a Host registry.
- Use revision-checked writes. A mismatch returns conflict; never silently overwrite or automatically rerun a model.
- Workspace updates publish a complete valid generation and rebuild `MEMORY.md`. Do not expose partial files or a stale index.
- Keep Workspace frontmatter limited to `name`, `description`, and `metadata.type` until a real consumer requires another field.
- Do not silently truncate memory or Session evidence beyond the documented evidence-folding rules. Fail explicitly (`evidence-too-large`, `timeout`, etc.) when an external limit prevents processing.
- Generated `lib/` artifacts are build output; do not edit them by hand.

## Tests and evidence

- Storage changes: cover parsing, invalid frontmatter, revision conflicts, atomic replacement, and deterministic index generation.
- Protocol changes: test valid and invalid request and response values.
- Plugin wiring changes: prove Headless can load without Web services and Web registers the expected Host/Client surfaces.
- Consolidation & recovery changes: cover stealth direct-LLM calls, audit-mode replay, commit barrier checks, in-chat coverage detection, and error classification.
- UI changes: build the client and verify behavior in a real installed DSH Web settings page.
- Installation changes: install the built local package into an isolated Web profile, check `--dump-config`, clean boot logs, `__DSH_BOOT__`, the client bundle response, and one representative RPC.

Report only checks actually run.

## Documentation and decisions

- Keep each fact in one home. Link instead of copying large blocks between README, architecture, design, session-consolidation, roadmap, and development docs.
- Update README, `CHANGELOG.md`, and `docs/architecture.md` when behavior ships.
- Update `docs/roadmap.md` when a milestone starts, completes, or changes order.
- Change `docs/design.md` only for durable product decisions, not implementation narration.
- Add `docs/decisions/implemented/<kind>/<date>-<slug>.md` for non-trivial architecture, behavior, security, persistence, or protocol choices. Use `Problem`, `Decision`, `Alternatives considered`, and `Consequences`.
- Keep prose current-state and concise. Do not preserve review history or reasoning transcripts in code comments.

## Current status & priority

DSH Memory Lite `v1.4.0` is shipped for DSH `>=0.3.0-rc.1 <0.4.0-0` with stealth direct-LLM consolidation, serial background queue, in-chat coverage detection, failure guidance, and DSH-themed single-column UI. Current priority (`v1.4.1`) is audit hardening (commit barrier `cwd` normalization, crash recovery robustness, single-workspace fault isolation, UI state sync and unsaved-draft protection) and keeping documentation aligned with implementation; see [docs/roadmap.md](docs/roadmap.md).
