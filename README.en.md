<p align="center">
  <img src="docs/assets/dsh-memory-lite-logo.svg" alt="DSH Memory Lite logo" width="112" />
</p>

<h1 align="center">DSH Memory Lite</h1>

<p align="center">
  <code>@sillht/dsh-memory-lite</code> — A lightweight, transparent, local-Markdown memory plugin for DeepSeek Harness.
</p>

<p align="center">
  <a href="README.md">中文</a> · English · <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <img src="https://badgen.net/badge/version/1.5.0/2563EB" alt="version 1.5.0" />
  <img src="https://badgen.net/badge/DSH/%3E%3D0.3.0-rc.1/3B82F6" alt="DSH >=0.3.0-rc.1" />
  <img src="https://badgen.net/badge/license/MIT/10B981" alt="MIT license" />
</p>

<div align="center">

[Inspiration](#inspiration) · [Features](#features) · [Install](#install) · [Quick Start](#quick-start) · [Data & Privacy](#data--privacy) · [Docs](#docs)

</div>

> **Fork & Benchmark Notice**: This project is forked from [`hr98w/dsh-memory`](https://github.com/hr98w/dsh-memory) (v0.1.5, MIT License) and renamed to **DSH Memory Lite**. Special thanks to the original author [`hr98w`](https://github.com/hr98w) for the foundational design (the upstream repo includes a LoCoMo-10 benchmark and [interactive report](https://hr98w.github.io/dsh-memory/)). This fork has been heavily customized for personal workflows—including UI redesign, stealth consolidation, UX flows, and consolidation prompt refactoring—and has not re-run the benchmark.

---

## Inspiration

**DSH Memory Lite** combines two simple, proven patterns from modern Coding Agents into a lightweight, human-readable file memory plugin:

- **Inspired by [Claude Code](https://code.claude.com/docs/en/memory)**: Keep a compact `MEMORY.md` index per workspace while storing detailed notes in individual Markdown files that the Agent reads on demand.
- **Inspired by [Codex](https://learn.chatgpt.com/docs/customization/memories)**: Distill reusable project facts and lessons from finished, stable sessions into the corresponding workspace.

**Scope & Non-Goals**:
- Built strictly as **lightweight local-file memory**—no vector database, no knowledge graph, and no external service dependencies.
- Consolidates top-level sessions (including forked sessions) only; automatically excludes `subagent` and `side` sessions.
- **Background consolidation never mutates `GLOBAL.md`**: Global memory is injected into every new session and rarely changes; re-evaluating it on every consolidation wastes tokens and risks corrupting core preferences. `GLOBAL.md` can only be edited manually in Settings or updated explicitly when you ask the Agent to call `memory_update` in chat.

---

## Features

| Capability | Description |
|---|---|
| Local Markdown Storage | Authoritative memory lives as plain, inspectable Markdown files under `$DSH_HOME/memory/` |
| Global / Workspace Isolation | `GLOBAL.md` holds cross-project preferences; project facts stay isolated per workspace |
| Progressive Disclosure | Only `GLOBAL.md` and the current workspace's `MEMORY.md` index are injected; detailed files are read on demand |
| Stealth Consolidation by Default | Calls DSH's native `ctx.llm.prepareCall()` in memory using your chosen consolidation model—zero temporary sessions, zero sidebar "Ungrouped" residue, and zero projection-cache clutter (optional audit session mode available in Settings) |
| Serial Queue & Clear Failure UX | Queue multiple sessions sequentially even after closing Settings; accurate "in-chat consolidated" detection; persistent badges and guidance for oversized, timed-out, or failed runs |
| Theme-Aware Minimal Settings UI | Uses official DSH CSS theme tokens (adapts to light/dark and DSH theme plugins), collapsed-by-default workspace records, and full Chinese/English localization |

---

## Install

### Requirements

- DeepSeek Harness `>=0.3.0-rc.1 <0.4.0-0` (Desktop or `dsh web`; `0.2.x` is no longer supported)
- Building from source requires Node.js `^22.19.0 || >=24.0.0` and `pnpm`

### Install from npm (Recommended)

```sh
# DSH Desktop / default profile
dsh plugin add @sillht/dsh-memory-lite

# For dsh web
dsh plugin --profile web add @sillht/dsh-memory-lite
```

> **Upgrade note**: If you previously installed `@hr98w/dsh-memory` or `@sillht/dsh-memory`, remove the old package before installing `@sillht/dsh-memory-lite` (**uninstalling the plugin never deletes files in `~/.dsh/memory`**). Fully quit and restart DSH Desktop or `dsh web` afterward.

### Install from `.tgz` or Source

```sh
# Option A: offline tarball
dsh plugin add ./sillht-dsh-memory-lite-1.5.0.tgz

# Option B: build from source
pnpm install
pnpm run build
dsh plugin add .
```

---

## Quick Start

1. **Choose a consolidation model**: Activate at least one text model in DSH Models, then open **Settings → Memory → Settings** to pick the provider and model ID dedicated to background **Session Consolidation**. (In-chat `memory_update` calls always use the active chat session's model.)
2. **Edit global preferences**: Update `GLOBAL.md` in the **Global** tab or ask the Agent in chat to write a global preference.
3. **Verify cross-session memory**: Tell the Agent in a workspace chat to remember a project convention, confirm `memory_update` succeeds, then open a new session in the same workspace and ask about it.
4. **Consolidate past sessions**: Open the **Sessions** tab and click **Consolidate** (multiple clicks queue sequentially).
   - **When is a session ready to consolidate?** A session switches from *Running* to *Eligible* once its Agent instance is no longer loaded in DSH memory. If a recently finished chat still shows as *Running*, wait for DSH to release it or **restart DSH**.

---

## Data & Privacy

Actual layout under `$DSH_HOME/memory/` (defaults to `~/.dsh/memory` when `DSH_HOME` is unset):

```text
$DSH_HOME/memory/
├── GLOBAL.md                             # Global memory (injected into all new sessions)
├── settings.yml                          # Plugin settings (consolidation model, Debug & audit toggles)
├── reviews/
│   ├── review-<hash>.md                  # Compact consolidation receipt per review
│   └── in-chat-markers.json              # In-chat memory_update coverage markers
├── debug/<review-id>/attempt-<n>.jsonl   # Written only when Debug logging is enabled (no chat text)
├── consolidator-workspace/               # Created only when "Persist audit sessions" is enabled
└── workspaces/<workspace-key>/
    ├── .workspace.json                   # Original workspace display name
    ├── MEMORY.md                         # Derived workspace index (rebuildable)
    └── <memory-name>.md                  # Authoritative topic memory file
```

- **Access boundary**: The Settings UI and `/memory` RPC channel inherit DSH Connection's Host/Origin and login admission rules (supporting both local Desktop and reverse-proxied/cloud deployments), and enforce `owner` principal authorization whenever the Host provides peer identity metadata; API keys remain managed by DSH.
- **Stealth by default**: Background consolidation runs directly via `ctx.llm.prepareCall()` without spawning temporary sessions or leaving `consolidator-workspace/` / sidebar residue.
- **Data flow**: "Local-first" means authoritative memory is stored on disk, not that inference is offline. Active chats send visible memory context to your chat model, and manual consolidation sends filtered session evidence and workspace memory to your selected consolidation model provider.
- **Sanitized logs & concurrency**: Debug logging is off by default and excludes conversation/memory bodies and credentials. Keep a single DSH process writing to a given `$DSH_HOME`; see [SECURITY.md](SECURITY.md) for security reporting.

---

## Docs

- [Changelog](CHANGELOG.md): Full version history and changes
- [Architecture](docs/architecture.md): Implemented components and Host/Browser flows
- [Design](docs/design.md): Product rules and scope boundaries
- [Session Consolidation](docs/session-consolidation.md): State machine, contracts, and recovery
- [Roadmap](docs/roadmap.md): Completed milestones and future ideas
- [Development Guide](docs/development.md): Checks, verification matrix, and release steps
- [Decision Records](docs/decisions/implemented/): Key architecture and UX decisions

---

## License

Released under the **MIT License** (see [LICENSE](LICENSE)):

- Upstream project: [`hr98w/dsh-memory`](https://github.com/hr98w/dsh-memory) — `Copyright (c) 2026 hr98w` (MIT License)
- Fork & enhancements: [`sillht/dsh-memory-lite`](https://github.com/sillht/dsh-memory-lite) — `Copyright (c) 2026 sillht` (MIT License)
