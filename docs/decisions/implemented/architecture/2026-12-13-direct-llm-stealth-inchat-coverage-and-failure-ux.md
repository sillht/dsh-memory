# 原生 LLM 真·无痕整理、对话内整理精准判定与失败态指引闭环

- 日期：2026-12-13
- 状态：已实现（`@sillht/dsh-memory` v1.3.4）
- 关联单据：Issue #21 / Issue #22 / Issue #23

## 背景

在 DSH `0.3.0-rc.1` 实际使用中暴露出三处交互与底层机制缺陷：

1. **无痕整理未做到真正隐身且残留投影缓存（#21）**：旧版无痕模式仍调用 `agents.create()` 创建顶层临时会话，因 `consolidator-workspace` 未注册为 DSH 工作区，侧栏会闪现/滞留「未分组」分组；同时 DSH `dsh-session-projection-cache` 在 `session/disposed` 时会异步触发 `void this.flushSoft(session, 'detach')`，导致插件在 `handle.dispose()` 后同步删除的 `session_projcache/sessions/<workerId>.json` 随后又被宿主写回磁盘。
2. **「对话内已整理」中段写入误标全覆盖（#22）**：`InChatConsolidationStore` 仅记录曾调用过 `memory_update`，未检查写入后会话是否继续产生新的用户对话，导致中段写过一次后，后半段全部对话被标为「对话内已整理」且按钮被隐藏，失去补救入口。
3. **整理超时分类缺失与失败态缺少指引（#23）**：`AbortSignal.timeout()` 抛出的 `TimeoutError` 未被 `classifyFailure()` 识别，被误报为 `internal-error` 或 `cancelled`；且失败后离开页面再回来，徽章仍显示「可整理」，未给出针对超 256 KB、超时或模型调用失败的操作指引。

## 决策

1. **默认无痕模式直连 `ctx.llm.prepareCall()`（#21）**：
   - 借鉴 DSH 官方内置后台插件 `dsh-session-title-llm` 的调用方式，当 `!persistWorkerSessions` 且宿主暴露 `ctx.llm.prepareCall()` 时，在内存中直接通过 `prepareCall()` + `call.stream()` 驱动多轮 `memory_review_propose` 工具调用循环，完全复用设置页所选模型、凭据、重试与费用统计；
   - 不创建任何 DSH Agent/Session 与 `consolidator-workspace` 目录，彻底做到 0 会话、0「未分组」、0 `session_projcache` 残留；
   - 仅当用户主动开启「保留整理审计会话」时，继续走 `agents.create()` 并挂接到独立 `Memory Consolidation` 工作区。
2. **按后继用户消息精准判定 `in-chat-committed` 并保留重整入口（#22）**：
   - 在 `SessionCatalog.promoteInChatMarkersIfReady()` 提升前，通过 `hasUserMessagesAfterLastMemoryUpdate()` 解析事件日志（同时兼容 `tool/call` 与 `assistant/message`、`surfaceOp` 折叠，排除 `replace_global` 与 `isError` 失败调用），确认最后一次成功的工作区 `memory_update` 之后没有新的用户消息才提升；否则以 CAS（校验 `recordedAt`）清理过期 marker 并保持可整理；
   - UI 将「对话内已整理」设为中性色调与离线整理区分，并保留「重新整理」按钮，通过 `forceInChat: true` 允许手动触发离线整理。
3. **补齐 `timeout` 终态与失败态持久化操作指引（#23）**：
   - 新增 `ConsolidationTimeoutError` 与 `timeout` 终态，打通 receipt、protocol、runner 与前端全链路；
   - 在会话整理页针对 `evidence-too-large`（内容过长）、`timeout`（整理超时）、`provider-failed`（模型调用失败）和其余异常（整理失败）展示基于 DSH 官方主题变量的警告/错误徽章与持久化操作指引，并对超长会话突出「忽略」操作。

## 影响与验证

- 经过三路独立白板对抗性审查并修复全部 P0/P1（含流式 `tool-call-delta` 缺省/空 `id` 分片、`tool/call` 事件识别、`--mem-danger` CSS 变量修复与全量 token 自动校验测试）；
- `pnpm run check` 全绿（21 个测试文件 / 170 个用例通过），本地 `v1.3.4` 实测通过。
