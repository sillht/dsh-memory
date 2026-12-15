# Architecture

本文只描述 **DSH Memory Lite**（`@sillht/dsh-memory-lite`）已经实现的代码结构和请求流。稳定产品规则见 [design.md](design.md)，未实现工作见 [roadmap.md](roadmap.md)。

## 组件图

```text
Agent step                         Web Browser
    │                                   │
    │ Prompt context / memory_update    │ Connection RPC /memory
    ▼                                   ▼
┌──────────────────────────────────────────────────┐
│ Host Cordis plugin: @sillht/dsh-memory-lite      │
│                                                  │
│ Prompt + Tool ────────────────► MemoryStore      │
│ Session catalog ──────────────► SessionPersistence│
│ Consolidation runner ─► direct ctx.llm (stealth) │
│          │              └─► optional audit Agent │
│          ├─► receipts/debug                      │
│          └─► MemoryStore CAS                     │
└───────────────────────┬──────────────────────────┘
                        ▼
             $DSH_HOME/memory Markdown
```

仓库是一个 npm Bundle 包，但运行时有两个独立 Cordis 树：Host entry 运行在 Node 进程，Browser entry 运行在网页。二者只能通过 Connection RPC 交换受校验的 wire value，Browser 不直接访问 Host `ctx` 或文件系统。

## 文件与职责

| 文件 | 职责 |
|---|---|
| `src/index.ts` | Host Cordis entry；组合 Service、Prompt、Tool 和 Connection RPC Consumer |
| `src/memory-store.ts` | Markdown Provider；格式校验、revision、CAS、scope lock、原子发布和索引重建 |
| `src/memory-observation.ts` | 将每次动态 context 的 Host-only revision 绑定到 live Agent，并为模型写入提供 CAS 前置条件 |
| `src/protocol.ts` | Host/Browser 共用的 wire 类型和双侧运行时解析 |
| `src/host-contracts.ts` | DSH 宿主服务的最小类型契约定义（零 `@deepseek-ai/dsh-*` 硬依赖） |
| `src/dsh-runtime.d.ts` | DSH 运行时与 `@deepseek-ai/dsh-session-store` 的环境模块类型声明 |
| `src/dsh-tools.d.ts` | DSH 工具注册接口的环境类型声明 |
| `src/client/index.ts` | Browser Cordis entry；注册中英文字典、插件级 `ConsolidationQueue` 与 `settings.section`，并封装 `/memory` Client |
| `src/client/consolidation-queue.ts` | 插件级客户端串行整理队列；支持点击排队、去重、取消/清空排队，关闭设置页不中断执行 |
| `src/session-catalog.ts` | 基于 SessionPersistence snapshot、live Agent registry、可选 DSH 归档状态与 `header.origin` 的只读资格投影，冷标题读取（`sessionData.getStatesFromCache`）、分叉标记透传，以及按最后一次工作区 `memory_update` 后有无新用户消息精准提升 `in-chat-committed` |
| `src/session-persistence-adapter.ts` | 统一新旧 DSH persistence API；新版使用只读 handle 读取完整逻辑事件并释放资源 |
| `src/consolidation-identity.ts` | review 与内部 worker Session 的稳定身份格式 |
| `src/session-consolidator.ts` | M3 Host 核心；冻结稳定 Session 逻辑事件与目标 Workspace generation |
| `src/consolidation-evidence.ts` | 基于 `@deepseek-ai/dsh-session-store` `foldSurface()` 提取模型可见 turn evidence、凭据脱敏、失败工具 ≤300 字符摘要与超大代码块/纯文本折叠 |
| `src/consolidation-proposal.ts` | M3 proposal 的封闭解析、evidence 校验、规范化与来源 Workspace preview（离线整理仅允许 Workspace `put/delete`/`no-change`；历史 `replace-global` 仅保留只读回放兼容） |
| `src/consolidation-worker.ts` | M3 多轮 worker；隔离模型路由、Prompt 与工具能力，默认无痕模式直连 DSH `ctx.llm.prepareCall()`（零会话、零缓存残留），开启审计模式时走受控 Agent/Session |
| `src/consolidation-cleanup.ts` | 无痕模式清理器；严格校验 worker session id 格式后精准删除 DSH 内部 shadow/projcache/sessions 残留 |
| `src/consolidation-workspace.ts` | 为内部 worker 准备专属 cwd；仅在开启 `persistWorkerSessions` 时创建或复用 `Memory Consolidation` Workspace 并挂接审计 Session |
| `src/consolidation-settings.ts` | 插件整理模型、Debug 开关与 `persistWorkerSessions`（`format: 3`，向后兼容 1/2，文件损坏时安全降级）的 CAS 配置，以及 DSH 活跃文本模型目录投影 |
| `src/consolidation-debug.ts` | 设置开启时写入每次 attempt 的脱敏、append-only JSONL 运维诊断，并对外暴露解析后的真实绝对路径 |
| `src/consolidation-receipt.ts` | M3 receipt 与事务核心；review lock、durable intent、Workspace CAS、crash-window 收敛，以及损坏 receipt 文件隔离 |
| `src/consolidation-replay.ts` | 从持久化 worker Session 的逻辑事件重建并重新校验 proposal plan（兼容 DSH v4 与旧版 plugin source 格式） |
| `src/consolidation-runner.ts` | M3 手动整理编排；串联 prepare、多轮 worker、`MALFORMED_RESPONSE` 自动重试 1 次、失败 receipt、replay/无痕恢复、skip/unskip 与 commit |
| `src/client/MemorySection.tsx` | 响应式全局记忆、工作区记忆（横向胶囊切换、派生索引抽屉、单条记录默认折叠与右置 SVG 箭头）、会话整理（含分叉标签）与设置界面；内部 revision 不直接展示 |
| `src/client/styles.ts` | 绑定 DSH 官方 `--dsw-alias-*` / `--dsw-radius-*` 主题变量的局部样式表注入，自动随浅色 / 深色及各类 DSH 主题插件联动 |
| `src/client/locales.ts` | Memory 设置页完整的 `zh` / `en` 文案字典 |
| `cordis.patch.yml` | Bundle patch；插入 `dsh-memory` row，并为标准 Web Connection 补充 HTTP 路由注册依赖 |

## MemoryStore

`MarkdownMemoryStore` 是 `ctx.memoryStore` 的 Service Provider。模型工具、Browser API 和 `SessionConsolidator` 都是 Consumer，不直接操作文件。

Global revision 是规范化后 `GLOBAL.md` UTF-8 内容的 SHA-256。Workspace revision 按文件名排序，对每个详细文件的文件名和完整 UTF-8 内容做长度前缀哈希；派生的 `MEMORY.md` 不参与 revision。

Workspace commit 在同一 scope 的进程内锁中完成：读取并比较 revision，构造下一代完整 record 集合，写到 sibling staging 目录，交换当前目录，再删除 backup。Global commit 使用同目录临时文件加 rename。所有 Markdown 统一保留一个末尾换行。`.workspace.json` 除 `displayName` 外还记录每条记忆的 `recordUpdatedAt` 时间戳（仅在新增或实质变更时更新）；设置页 `readWorkspaceById` 按最近更新倒序返回记录（无时间戳老记录兜底按 A → Z 沉底），而面向模型的 `MEMORY.md` 索引与 `revision` 保持按名称 A → Z 确定性不变。

锁属于 MemoryStore 实例，不是跨进程文件锁。双进程受控交错诊断已复现 Global 与 Workspace 的 lost update：两者读到同一旧版本后分别提交，均返回成功，最后只保留后写者的变化。共享 `$DSH_HOME` 当前要求单写入进程；跨进程锁、读取一致性与 receipt 协调尚未实现。复现命令见 [development.md](development.md#多进程写入诊断)。

记录校验保留 `memory` 名称，防止详细文件 `memory.md` 与索引 `MEMORY.md` 在大小写不敏感的磁盘上互相覆盖。同时，`validateWorkspaceChanges` 对 `put` 提交强制拦截开头包含 YAML frontmatter 的 `content`（防止模型将旧文件全文连同 frontmatter 一并写入导致双 frontmatter，同时保留对磁盘已有历史双 frontmatter 文件的读取与修复兼容性）。非法名称或非法内容在生成目录前被拒绝，整个 batch 保持未提交。

`previewWorkspaceChanges()` 是 Workspace batch 的纯计算边界。preview 与 commit 共享记录校验、内容规范化、排序、索引和 revision 算法；语义未变化的 batch 保留当前 revision 且不交换目录。

## Workspace identity

当前使用 lexical absolute cwd 作为身份输入：`path.resolve(cwd)` 后计算 SHA-256 的前 16 个十六进制字符，并以 cwd basename 的安全 slug 作为可读前缀：

```text
<slug>-<sha256(normalized-absolute-cwd)[0:16]>
```

该规则不调用 `realpath`，因此 symlink 别名是不同 Workspace；目录移动也产生新 Workspace。这样不会因目录暂时不存在而改变身份，也不会在 Prompt assembly 中触发外部文件系统解析。显式迁移/合并属于后续能力。

## Agent 读取流程

```text
AgentLoop assembles one step
  -> dsh-memory static rules section
  -> dsh-memory dynamic context provider
  -> read GLOBAL.md
  -> resolve current Session header.cwd
  -> derive current workspace key
  -> validate detailed records and derive MEMORY.md in memory
  -> retain Global/Workspace revisions in an Agent-bound Host observation
  -> return only Global + current index + detailed directory
  -> existing runtime-context projection logs changed snapshots
  -> Agent uses normal read/grep/glob for selected detailed files
```

Prompt provider 是同步 API，因此 `MemoryStore.renderContext()` 使用同步、完整文件读取。Mutation 通过 rename 发布，避免 provider 读到半个文件。格式损坏会使 assembly 显式失败，不会静默丢掉记忆。

## Agent 写入流程

```text
memory_update(change without revision)
  -> DSH tool schema validates the discriminated union
  -> resolve the live Agent and its latest prompt-time observation
  -> resolve Global or exec.agent.session.header.cwd
  -> MemoryStore lock + revision compare
  -> validate name/description/type/content
  -> publish Global file or complete Workspace generation
  -> advance the Agent's Host-only observation to the new revision
  -> return committed scope + change count without exposing revision
  -> normal DSH tool lifecycle logs call and result
```

普通 Agent 不读取、计算或提交 revision。动态 context 组装时，`MemoryObservationRegistry` 以 live Agent 对象为弱引用 key，保存该 Agent 实际看到的 Global 与当前 Workspace generation；工具提交时只能使用这份 observation，缺失、scope 不匹配或已经过期都会拒绝。成功的 Workspace batch 只发布一个 generation，并在同一 Agent 继续调用工具前推进 observation。Tool 不接收 memory root、Workspace key、cwd 或任意路径，Workspace scope 永远来自当前执行 Agent。Browser 草稿与 Consolidator receipt 仍显式持有 revision，因为它们是跨请求的 Host/UI 事务，不使用 live Agent observation。

## Browser 请求流程

Bundle 对标准 `connection` row（同时匹配 id 与包名）设置 `inject: [webStartup, webServer]`：当前 DSH 的该 row 从 `webStartup` 求值 `trustedHosts` 配置，而通用 RPC 注册仍从 provider context 读取 `webServer`；两者缺一都会让 Connection 或 memory RPC 子 fiber 失败。模块声明的 `credentials` 仍由 Loader 合并；不改认证或请求处理逻辑。当前 DSH 的 `connection.rpc.handle()` 没有 per-channel authority 参数，memory 通道沿用 Connection 的标准 Host/Origin 与 browser-auth 准入，Browser 支持本机与反代/云端 Web 访问，Host 侧在收到 `peer` 元数据时校验 `peer.principal?.kind === 'owner'`（非 `owner` 返回 `forbidden`）。Headless 没有该 row 时补丁警告并跳过，不创建 Connection。自定义 Connection row 的额外依赖需由后加载的用户 patch 保留，因为 Bundle patch 的 `inject` 字段是替换而非追加。背景与移除条件见 [兼容性决策](decisions/implemented/bug-fix/2026-09-10-connection-webserver-injection.md)。

```text
Memory Settings
  -> ctx.connection.rpc.call('/memory', endpoint, payload)
  -> Connection applies the Host/Origin and browser-auth fence
  -> Host dsh-memory handler validates payload
  -> MemoryStore
  -> Host validates/constructs response
  -> Browser parses unknown response again
  -> component renders or reports error
```

当前 endpoints 是 `status`、`global/read`、`global/replace`、`workspaces/list`、`workspace/read`、`workspace/commit`、`sessions/list`、`sessions/consolidate`、`sessions/skip`、`sessions/unskip`、`models/read` 和 `models/select`。Host 从合法 Workspace 目录派生稳定 opaque id，Browser 只用该 id 选择详情或提交变更；所有 Workspace wire value 均不暴露 cwd、内部 key 或绝对路径。未显式设置 `DSH_HOME` 时，`defaultMemoryRoot()` 统一按 `os.homedir()` 解析（兼容 Windows Desktop 与 Web），避免落入 `process.cwd()`。

下文的 `listSnapshots()` / `inspect()` 是插件内部 persistence 接口。Host 组装时通过 `adaptSessionPersistence()` 适配：新版 DSH 使用 `list({ signal })` 与 `open(id, 'read', { signal })` → `read(0, undefined, { signal })`，在 `finally` 中关闭 handle；旧版直接使用原接口。会话列表、整理输入与 worker 恢复共用这一边界，不获取写权限、不截断历史、不扫描文件，保留 snapshot revision 和前后稳定性检查。详见 [Session persistence 兼容决策](decisions/implemented/bug-fix/2026-09-10-session-persistence-handles.md)。

Workspace 编辑先保留在 Browser 草稿中；派生索引（`MEMORY.md`）通过工具栏「查看索引 / 隐藏索引」抽屉按钮按需查看，每条详细记录默认折叠为紧凑单行摘要，按需点击展开编辑或通过「全部展开 / 全部折叠」切换（新增记录自动展开，切换工作区时重置为默认折叠）。保存时 Browser 根据已读取 generation 构造确定性的 delete-then-put batch，并连同 expected revision 一次提交；Host 双重解析后重新通过 opaque id 解析目录，再调用 `MemoryStore` 做 CAS 和完整 generation 发布。冲突只返回当前 revision，不覆盖或清除 Browser 草稿。

Session 列表连续调用两次 `SessionPersistence.listSnapshots()`，以 source-qualified revision 判断观察期间是否稳定，再通过 live Agent registry 否决正在运行的 Session，并使用 `MemoryStore` 的 cwd 规则投影 opaque Workspace id 与显示名。内部 `session-memory-review-…-attempt-…` worker id、cwd 属于 `$DSH_HOME/memory/consolidator-workspace` 的全部 Session、非顶层附属 Session（`header.origin !== undefined`，即 `subagent` 与 `side` 会话），以及可选 `WorkspaceRegistry` 标记的归档 Session 都在分类前排除，因此不会进入 Browser 分组或成为整理来源；`SessionConsolidator.prepare()` 在完整历史读取前重复执行内部 cwd、非顶层 `origin` 与归档拒绝，稳定重观察后和 commit barrier 前再次检查归档状态，防止绕过列表直接调用 endpoint。普通顶层分叉会话（`header.origin === undefined` 且 `header.isSeeded === true`）保留并向前端透传 `forked: true`，在卡片标题旁展示「分叉」标签。DSH 归档只隐藏 Session，不删除其持久化文件；没有 `WorkspaceRegistry` 的 Headless 组合继续使用原有的持久化与 live 判断。标题来自 DSH 日志中的最新 `session/title` 事件：live Session 读取 `sessionProjections.snapshot()`，cold Session 通过 `ctx.sessionData.getStatesFromCache(header, ['title'], { acceptLowerFormatVersion: true })` 仅解码 `title` 字段；服务缺失或读取异常时记录一次性去重 `ctx.logger.warn` 并降级为无标题。列表不扫描 JSONL、不读取完整事件，也不调用模型；它附带最新 receipt 的浏览器安全摘要，并区分该 receipt 是否属于当前 source revision。Browser 将当前 revision 上的 `committed` 或 `no-change` 投影为“已整理”并隐藏操作按钮（`in-chat-committed` 对话内已整理保留“重新整理”按钮）；失败 receipt 或新增对话后的旧 receipt 仍允许显式重试。Browser 按 opaque Workspace id 分组，保留无 cwd 或不可解析条目的“未归属”分组，不按可能重名的显示名合并。若相关 Host 服务不存在，`sessions/list` 返回显式 unavailable 状态，Headless 组合仍可加载。

`sessions/consolidate` 接受 Session id（以及重新整理时的可选 `forceInChat`），并同步等待一次显式 attempt。Browser 侧由插件级 `ConsolidationQueue` 统一串行调度：用户可连续点击多个会话加入队列、点击取消排队或清空排队，且关闭 Settings 面板后队列在后台继续执行，不再锁死整张会话表。`sessions/skip` 与 `sessions/unskip` 用于零模型调用地忽略/撤销忽略当前 `sourceRevision` 的会话。Host 在明确注入 `sessionPersistence`、`agents`、`sessions`、`systemPrompt`、`tools` 和 `llm` 的可选 child fiber 中组装 consolidator、受限 worker、receipt store、replay 与 runner；服务缺失时 endpoint 明确不可用，不影响其他 Consumers。响应仅返回终态、恢复标记、review id、attempt、变化数量与解析后的 `debugLogPath`，不暴露模型路由、cwd、Workspace key 或 revision。Browser 双重解析响应，完成后刷新列表，因此同 revision 的终态 receipt 和后续新增对话形成的新 revision 都能被识别。

worker 监听自身 scope 的 `agent/error`：Agent loop 收敛到 idle 后若捕获到错误，才归类为 Provider 失败；创建、flush、dispose 和其他未知异常归类为内部错误。遇到 `MALFORMED_RESPONSE` 或工具参数 JSON 解析错误导致的 `provider-failed` 时，runner 自动重试 1 次。用户开启 Debug 后，新 attempt 会把阶段、route、计数和脱敏错误链追加到 `<memoryRoot>/debug/<review-id>/attempt-<n>.jsonl`（界面展示 Host 解析后的真实绝对路径）；默认关闭。日志不复制 evidence、memory/proposal 正文，写日志失败只产生 Host warning，不改变 receipt 结果。

`models/read` 从可选 `llm` 服务的 `listProviders()` 与 `listModels()` 投影当前活跃且支持文本输入的模型。`models/select` 重新验证 route 仍在活跃目录中，再以 revision CAS 原子保存 `$DSH_HOME/memory/settings.yml`（`format: 3`，含整理模型、Debug 开关与 `persistWorkerSessions`）并更新后续 attempt 使用的 worker route；若 `settings.yml` 损坏则记录 warning 并安全降级为默认配置。Browser 不读取配置文件、Provider 凭据或环境变量。

M3 的第一条 Host 边界由 `SessionConsolidator.prepare()` 实现：先取得唯一 snapshot 并排除 live/无 cwd Session，再通过 `SessionPersistence.inspect()` 读取完整逻辑事件（若底层文件在检查期间被删除导致 `ENOENT`，转为结构化 `not-found` 错误而非未捕获异常），同时读取 Global 与当前 Workspace generation，最后重新观察 snapshot 与 live registry。只有 source metadata/revision 未变化时才返回克隆事件、确定性 turn evidence、Global content/revision、Workspace records/revision、consolidator version 与 review id。`src/consolidation-evidence.ts` 使用 `@deepseek-ai/dsh-session-store` 的 `foldSurface()` 保留当前消息 surface；每轮只投影真实 user 文本、compaction replacement summary、最后一条非空 assistant 文本和工具名称/状态（失败工具保留脱敏后的末尾 ≤300 字符摘要），排除普通插件 context、request 元数据、chunks、生命周期事件及工具参数/结果正文。该阶段不调用模型、不写 receipt，也不修改记忆；后续提交仍必须再次检查 source 并通过 `MemoryStore` CAS 检查目标 Workspace。

第二条 Host 边界由 `SessionConsolidator.planProposal()` 实现。它把 worker 输出视为不可信值，拒绝未知字段、离线 `replace-global`、非法 record、空或越界 evidence、同名多次变化和不存在的删除目标；合法变化规范化为按名称排序的 Workspace delete-then-put batch（历史 `replace-global` 仅保留只读回放兼容）。随后调用 `MemoryStore` 共享 preview 算法计算 Workspace 的 planned revision；无语义变化时收敛为 `no-change`。该阶段仍不写 receipt 或 memory。

第三条边界由 `SessionConsolidationWorker.run()` 实现。默认以**真·无痕模式（`persistWorkerSessions: false`）**运行：当宿主提供 `ctx.llm.prepareCall()` 时，直接在内存中通过 `ctx.llm.prepareCall()` + `call.stream()` 驱动多轮 `memory_review_propose` 工具调用循环，不创建任何 DSH Agent/Session，也不创建 `consolidator-workspace` 目录，从根源消除侧栏「未分组」与 `session_projcache` 异步回写残留（仅在不支持 `prepareCall` 的旧/自定义宿主上回退到 `agents.create()` + `src/consolidation-cleanup.ts` 清理）。当用户在设置页主动开启「保留整理审计会话」（`persistWorkerSessions: true`）时，才使用 `$DSH_HOME/memory/consolidator-workspace` 创建独立 Agent/Session 并在 flush 成功后挂接到 `Memory Consolidation` Workspace。该运行归属不改变 target Workspace，后者始终来自冻结的 source scope。worker 使用设置页保存的 provider/model；仅在设置文件不存在时使用 Bundle 配置的默认 route。单次请求期望输出预算默认 8192，Host 通过 DSH `llm.resolveModelInfo()` 取它与 adapter-owned `defaultMaxTokens` 的较小值。工具仅支持来源 Workspace `put/delete` 与 `no-change`（Global 只在设置页手动编辑或在对话内由 `memory_update` 显式修改）。`final=false` 可校验草稿并继续下一步，只有校验通过的 `final=true` 才结束。动态输入默认最多 256 KiB（`262144` bytes），整个多轮 attempt 受 `180_000` ms timeout 约束（超时精准归类为 `timeout`）。

当前整理链路已通过真实 Web / Desktop 使用验证，完整状态机与数据契约见 [session-consolidation.md](session-consolidation.md)。

`ConsolidationCommitCoordinator` 实现提交屏障：在同一 review lock 内二次确认 source、比较 frozen Workspace revision，先原子写入不含记忆正文的 `committing` receipt，再通过 `MemoryStore` 执行 CAS。恢复时若开启了审计持久化则从 worker Session 重建完整 plan；无痕模式下若临时 worker Session 不存在，则先检查目标 Workspace 是否已达到 `plannedAfterRevision`（已达到则收敛为 `committed`），否则将该陈旧 receipt 标记为 `internal-error` 并允许安全重跑。`committed`、`no-change` 与 `skipped` 终态直接幂等返回；损坏的 `reviews/*.md` 在列表与恢复扫描时会被隔离并记录 warning，不阻断其他会话。

`SessionConsolidationRunner` 在 review lock 内检查既有终态、计算 attempt、执行一个可多轮交互的 worker，并把最终 proposal 交给提交屏障。严格空事件 Session 直接形成 `no-change`，不创建 worker。取消、source changed、非法 proposal、Provider 失败和内部编排错误形成带 attempt 分类的终态 receipt；失败只能由下一次显式调用重试。并发触发同一 review 时，后进入者读取先完成的终态，不会再次调用模型。

若已有 `committing` receipt，runner 通过 `WorkerSessionPlanReplay` 调用 `SessionPersistence.inspect()`，从 worker 的 user-role evidence 和唯一 `final=true` proposal tool call 重建 plan，再由 receipt hash 与 before/after revision 校验后恢复，绝不重新调用模型。该路径只读取后端无关的逻辑事件，不扫描 JSONL。

runner 在 prepare 新 revision 前扫描受控的 `reviews/review-*.md`，按 source Session 查找最早的 `committing` receipt。即使 source 已增长，它也先用 receipt 的 Host-owned Workspace key 定位目标，从旧 worker evidence 重建 plan 并完成或收敛旧事务；本次调用不会同时启动新 review。下一次显式触发才处理 source 的新 revision。

后续 endpoint 见 [roadmap.md](roadmap.md)；新增 endpoint 时必须同时增加 Host 与 Browser 的非法 wire-value 测试。

## 当前缺口

- 跨进程文件写锁与并发读取协调；
- 自动整理、访问记录与淘汰。

实现顺序和验收条件见 [roadmap.md](roadmap.md)。这些能力必须复用现有 `MemoryStore`，不能从 UI、工具或 worker 绕过校验与 revision。
