# 默认无痕整理与插件级串行排队队列

> **Status: Partially Superseded** — 插件级串行排队队列继续沿用；临时 Agent + `consolidation-cleanup.ts` 清理机制已在 v1.3.4 被原生 `ctx.llm.prepareCall()` 真·无痕直连取代（仅在不支持 `prepareCall` 的宿主上作为 fallback 保留），详见 [2026-12-13-direct-llm-stealth-inchat-coverage-and-failure-ux.md](2026-12-13-direct-llm-stealth-inchat-coverage-and-failure-ux.md)。

- 日期：2026-12-07
- 状态：已实现（`@sillht/dsh-memory` v1.1.0 – v1.2.1）

## 背景

在 DSH Desktop 的日常使用中，原有的手动 Session 整理存在两个影响体验和整洁度的问题：

1. **点击整理会锁死整张表格，且关闭设置页可能中断状态**：以前一次只能点一个会话，整理期间整个列表不可操作，想连续整理多个会话只能干等；如果中途关掉设置面板，组件卸载会导致排队状态丢失。
2. **临时会话与工作区污染**：以前每次整理都会把内部 worker 会话落盘，并在 DSH 侧边栏创建/复用 `Memory Consolidation` 工作区。即便不主动调用 `sessions.flush()`，DSH 运行时仍会在后台产生 `compaction-spine/shadow/<workerId>` 和 `storages/session_projcache/sessions/<workerId>` 等内部缓存目录，长期积累形成垃圾。

## 决策

1. **插件级点击排队串行整理（`src/client/consolidation-queue.ts`，v1.1.0）**
   - 在 Browser 插件 `apply()` 生命周期内实例化全局唯一的 `ConsolidationQueue`（`src/client/index.ts`），不再把队列状态绑在 React 页面组件里，因此关闭或切换设置页面不会中断后台整理。
   - 队列严格串行执行（同一时间只发一个整理请求），支持自动去重、单行禁用、点击 `排队中 #N（点击取消）` 移出队列，以及仅在有排队项时显示的 `清空排队 (N)` 按钮。

2. **默认无痕整理与精准残留清理（`src/consolidation-cleanup.ts`、`src/consolidation-settings.ts`，v1.2.0）**
   - 在 `settings.yml`（升级到 `format: 3`，向后兼容 `format: 1/2`）中新增 `persistWorkerSessions: boolean`（默认 `false`），对应设置页的「保留整理审计会话」可选开关。
   - 当 `persistWorkerSessions === false` 时：跳过 `sessions.flush()`、跳过创建 `Memory Consolidation` 工作区；在 `handle.dispose()` 之后，通过严格正则 `/^session-memory-review-[a-f0-9]{64}-attempt-[1-9]\d*$/u` 校验 worker id，只精准清理 `compaction-spine/shadow/`、`storages/session_projcache/sessions/` 和 `sessions/*/` 下对应的临时痕迹，绝不误删用户正常会话。
   - 同步补齐无痕模式下的 `committing` 崩溃恢复降级分支（`SessionConsolidationRunner`）：若无落盘 worker 会话但目标 Workspace 已达到 `plannedAfterRevision`，直接收敛为 `committed`；否则将陈旧 receipt 标记为 `internal-error` 并允许安全重跑，避免永久卡死。

3. **防御性容错加固（v1.2.1）**
   - `inspect()` 遇到底层会话文件已被外部删除（`ENOENT`）时，映射为结构化 `SessionConsolidationError('not-found', ...)` 而非未捕获异常。
   - 扫描 `reviews/*.md` 时隔离损坏的 receipt 文件并记录 warning，不拖垮其他会话。
   - `settings.yml` 损坏时记录 warning 并安全降级为默认配置。

## 影响与收益

- 日常整理做到「零临时会话、零额外工作区、零 shadow/缓存垃圾堆积」；只有需要排错或审计时才按需勾选「保留整理审计会话」或「记录详细调试日志」。
- 用户可以连续点击多个待整理会话加入队列，然后直接关掉设置页回去正常聊天，后台自动串行跑完。
- 保留了完整的审计回放能力，兼顾日常清爽体验与排查深度。
