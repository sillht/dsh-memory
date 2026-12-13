# Session 整理设计

本文维护 **DSH Memory Lite**（`@sillht/dsh-memory-lite`）手动 Session 整理（Consolidator）的当前语义、状态机、数据契约、失败分类与恢复边界。

稳定产品规则见 [design.md](design.md)，已落地代码结构见 [architecture.md](architecture.md)，演进里程碑见 [roadmap.md](roadmap.md)，非平凡架构决策记录在 `docs/decisions/implemented/`。

## 1. 当前实现状态

截至 **v1.4.0**，完整整理闭环均已落地并通过 19 个测试文件 / 166 项单测与真实 DSH Desktop / Web 验证，核心特性包括：稳定输入冻结、来源 Workspace proposal 严格校验、原生 `ctx.llm.prepareCall()` 真·无痕多轮整理、可选「保留整理审计会话」模式、插件级点击排队串行队列、畸形 JSON 自动重试 1 次、精准 `timeout` 分类与失败态持久化指引、`in-chat-committed` 后继用户消息判定与「重新整理」入口、Workspace CAS 提交、跨 source revision 的 pending recovery、`sessions/consolidate` / `skip` / `unskip` RPC、真实路径脱敏 Debug 日志、整理模型选择、缺失会话/损坏文件容错加固，以及 DSH `0.3.0-rc.1+` 兼容（`dsh-session-store`、`sessionData.getStatesFromCache` 冷标题、排除 `subagent`/`side` 附属会话与分叉会话标记）。

## 2. 目标与非目标

### 2.1 目标

- 从一个持久化 Session 的完整逻辑事件中提取可复用的来源 Workspace 记忆（Global 仅支持在插件设置页手动编辑或在对话内通过 `memory_update` 显式修改）；
- 由模型判断语义，由 Host 决定 scope、校验 proposal、检查 revision 并提交；
- 默认以无痕模式运行（不留临时会话、不创建 `Memory Consolidation` 工作区、自动清理 shadow/缓存残留），并在开启审计开关时保留可回放的独立 worker Session；
- 成功、无变化、取消、冲突、非法输出和 Provider 失败都有稳定 receipt；
- 相同 source revision 与 consolidator version 的成功结果幂等，不重复调用模型；
- 崩溃恢复不能导致重复模型调用、部分 Workspace 写入或无法解释的成功状态。

### 2.2 非目标

- 不跨 Workspace 搜索、比较或提升记忆；
- 不自动调度或无人值守后台批处理（支持 UI 手动点击排队串行整理）；
- 不增加向量库、Provider 聚合、importance、tag 或知识图谱；
- 不让 Browser、worker Agent 或 proposal 直接操作 memory root、cwd、Workspace key 或文件路径；
- 不把历史 Session 当作第二份长期记忆，也不复制完整对话到 receipt；
- 不通过离线会话整理修改全局记忆（`GLOBAL.md` 仅支持在插件设置页手动编辑，或在对话内由用户明确要求触发 `memory_update` 写入）；
- 不整理、不合并子 Agent（`subagent`）与侧边对话（`side`），也不对分叉会话做继承前缀截断（原因与重审条件见 [决策记录](decisions/implemented/bug-fix/2026-12-13-dsh-0.3-compat-and-session-filtering.md)）。

## 3. 术语与身份

| 名称 | 含义 |
|---|---|
| source Session | 用户选择作为学习证据的持久化 Session |
| source revision | `SessionPersistence.listSnapshots()` 返回的 source-qualified 不透明 revision |
| target Workspace | 由 source Session 的权威 cwd 解析出的唯一 Workspace |
| target revision | 整理开始时冻结的来源 Workspace revision（`GLOBAL.md` 仅作只读参考，离线整理不修改） |
| worker 执行方式 | 默认无痕模式直连 DSH `ctx.llm.prepareCall()` 在内存中执行（不创建 DSH Session，但 receipt 中仍生成确定性 `workerSessionIdOf(reviewId, attempt)`；仅空白 `no-change`、`skipped`、`in-chat-committed` 为 `null`）；开启审计开关时创建独立 worker Session 保存模型可见输入和 proposal 过程 |
| proposal | worker 提出的结构化 `put | delete | no-change` 语义结果（历史 `replace-global` 仅保留只读回放兼容） |
| review | 一个 source revision、consolidator version 和 target Workspace 的稳定逻辑整理单元 |
| attempt | 同一 review 下的一次 worker 尝试；失败后只能由用户手动重试 |
| receipt | `$DSH_HOME/memory/reviews/<review-id>.md` 下的 Host 权威审计记录 |

### 3.1 Review identity

已确定：review id 由以下值使用长度前缀编码后计算 SHA-256：

```text
consolidator version
+ source Session id
+ source revision
+ target Workspace key
```

它不包含时间、模型名或 attempt，因此同一证据与同一整理语义具有稳定身份。consolidator 的 Prompt、proposal schema、清洗规则或提交语义发生不兼容变化时必须提升 version。

## 4. 完整请求流程

```text
Browser: sessions/consolidate({ sessionId, forceInChat? })
  -> Host 运行时解析 request，接受 Session id 与可选 forceInChat
  -> 重新检查持久化 snapshot 与 live Agent registry
  -> SessionPersistence.inspect() 读取完整逻辑事件
  -> MemoryStore 读取 Global（只读参考）与 source cwd 对应的 Workspace generation
  -> 再次检查 source snapshot 与 live 状态
  -> 生成 review id，并取得 review lock
  -> 已有成功 receipt（含未传 forceInChat 时的 in-chat-committed）：直接返回，不调用模型
  -> 未完成 committing receipt：执行崩溃恢复，不调用模型
  -> 将完整日志投影为紧凑 turn evidence（超 256 KiB 直接写入 evidence-too-large）
  -> 启动一次整理 attempt：
       ├─ 默认无痕模式：直连 ctx.llm.prepareCall() + call.stream() 在内存中多轮调用 memory_review_propose
       └─ 审计模式（persistWorkerSessions: true）：创建独立 worker Agent/Session，flush 后挂接 Memory Consolidation
  -> 唯一通过校验的 final=true proposal 结束 attempt（遇畸形 JSON 自动重试 1 次）
  -> Host 解析、校验并规范化来源 Workspace proposal
  -> no-change：写 terminal receipt，返回
  -> changes：计算预期 post revision
  -> 最后检查 source revision 与 live 状态
  -> 先写 committing receipt
  -> MemoryStore 使用 frozen Workspace revision 做 CAS commit
  -> 写 committed receipt
  -> Browser 刷新 Sessions 与 Workspace 页面
```

UI 中显示的“可以整理”只是一次轻量候选判断，不是授权。真正触发时必须完整重做上述检查。

## 5. 阶段一：候选资格与稳定输入

### 5.1 列表阶段

已确定：Sessions UI 通过两次 `listSnapshots()` 做只读分类，不读取完整事件。只有满足以下条件才显示为候选：

- snapshot id 在两次观察中各出现一次；
- source revision 相同；
- Agent registry 中不存在同 id Agent；
- 属于顶层主线会话（`header.origin === undefined`，自动排除 `subagent` 与 `side` 附属会话；分叉主线会话 `header.isSeeded === true` 保留并展示「分叉」标签）；
- header 带合法绝对 cwd，并能解析为 Workspace。

Agent registry 存在表示 Agent 仍然 live，可能是 `idle` 或 `running`。为了防止 idle Agent 随后继续接收消息，二者都不能整理；UI 当前将其展示为“正在运行”，待 DSH 释放该会话实例或重启 DSH 后即可点击整理。

### 5.2 触发阶段

已确定：触发整理后不信任列表结果。Host 重新执行：

1. 取得唯一的第一次 snapshot；
2. 排除 live、非顶层附属会话（`header.origin !== undefined`）、归档会话、无 cwd 和非法 Workspace；
3. 使用 `SessionPersistence.inspect()` 读取完整逻辑事件，而不是扫描 JSONL；
4. 验证 inspection metadata 与 snapshot 的 id、createdAt、cwd 一致；
5. 读取 Global content/revision 与当前 Workspace records、index 和 revision；
6. 再次读取 snapshot，并再次排除 live；
7. 仅在 source metadata 和 revision 未变化时生成 frozen input。

Global 与 target Workspace 都不在模型调用期间加锁。它们通过 frozen revisions 和最终 `MemoryStore` CAS 检测并发变化，避免长时间持有文件写锁。

### 5.3 空白 Session

已实现：若确定性投影后没有任何 user、compaction summary、最终 assistant 文本或工具状态，Host 直接产生 `no-change` receipt，不创建 worker。这样可以避免空白或只有生命周期事件的 Session 消耗模型调用。

## 6. 阶段二：Worker Session

### 6.1 生命周期

已实现：每次 attempt 的执行路径由设置项 `persistWorkerSessions` 控制：

- **真·无痕模式（默认，`persistWorkerSessions: false`）**：当宿主提供 `ctx.llm.prepareCall()` 时，直接在内存中驱动多轮 `memory_review_propose` 工具调用循环（不创建任何 DSH Agent/Session，也不创建 `consolidator-workspace` 目录，receipt 中仍记录确定性 `workerSessionIdOf(reviewId, attempt)`；仅空白 `no-change`、`skipped`、`in-chat-committed` 的 `workerSessionId` 为 `null`），彻底消除侧栏「未分组」与 `session_projcache` 异步回写残留（仅在不支持 `prepareCall` 的旧/自定义宿主上回退到 Agent 路径并由 `src/consolidation-cleanup.ts` 清理）。
- **审计模式（可选，`persistWorkerSessions: true`）**：从 review id 与 attempt number 派生独立 worker Session id，使用 `$DSH_HOME/memory/consolidator-workspace` 创建独立 worker Agent/Session，先 flush 持久化 Session 并挂接到 `Memory Consolidation` 工作区，再 dispose live Agent handle，持久化 Session 保留用于回放。

worker Session 不使用 source Session id，不 resume source，也不把 source events 当成 Session seed。source 是证据，worker 是一次新的审查过程，两者在 receipt 中显式关联。

### 6.2 Workspace 与上下文

已实现：仅在审计模式（`persistWorkerSessions: true`）或回退路径下创建 `$DSH_HOME/memory/consolidator-workspace` 专属 cwd；默认无痕直连 `ctx.llm.prepareCall()` 时不创建该目录也不创建任何 DSH Session。开启审计模式且 Web Host 提供 Workspace Registry 时，插件创建或复用 `Memory Consolidation` DSH Workspace 并在 flush 成功后挂接审计 Session。该字段不进入 worker 的动态输入，`suppressRuntimeContext()` 继续关闭所有普通 Workspace runtime context；Browser、proposal 与模型仍看不到 cwd。Memory Session catalog 在分类前同时排除受控 worker id 和专属 cwd 下的全部 Session，所以该 Workspace 整体不出现在会话整理页面；Host prepare 再按 cwd 拒绝直接请求，避免任何内部审计 Session 成为整理来源。target Workspace 仍只来自冻结的 source scope，不能由 worker 的运行归属或 proposal 修改。既有 worker Session 不做迁移。

worker 的模型可见信息分两部分：

1. system-role 静态规则：职责、Global/Workspace 归属、保留/拒绝标准、proposal schema、禁止事项；
2. user-role runtime context：review id、turn evidence、Global 正文、现有 Workspace records 和明确任务。

动态输入必须通过 DSH 可记录的消息/context 通道进入 worker Session，不能只藏在临时闭包、request middleware 或日志外对象中。

### 6.3 能力限制

已实现：worker 先以 scoped restriction 拒绝全部继承工具，再只注册一个 scoped proposal tool：`memory_review_propose`。工具参数声明 `final`、Workspace `put/delete`、record 与 evidence range（离线整理不包含 `replace-global`）；Host parser 仍执行第二层严格校验。`final=false` 只校验草稿并允许下一轮，只有校验通过的 `final=true` 才结束 attempt。它不获得：

- `memory_update`；
- 文件读写、shell、网络或 MCP 工具；
- Browser RPC、MemoryStore 或 SessionPersistence；
- 任意 root、path、cwd、Workspace id/key 或 expected revision。

审计模式使用 Agent setup scope 中的 `tools.restrict({ allow: [] })` 与本地 `tools.register()`，以 complete system section 替代普通 system prompt 并通过 `suppressRuntimeContext()` 关闭普通动态上下文；默认无痕直连模式则直接向 `call.stream()` 仅传入 `memory_review_propose` 单一工具定义，物理上不存在任何其他工具。Worker 可以进行多轮 Provider 请求，只有校验通过的 `final=true` 调用才会结束本次整理。

### 6.4 模型与运行限制

已实现：完整 source events 只留在 Host。模型可见 turn evidence 通过 `@deepseek-ai/dsh-session-store` 的 `foldSurface()` 计算当前消息 surface，并按原始 `turn/start` / `turn/end` 保存证据范围：

- 只保留 `source.kind=user` 的文本 user message；普通插件注入的 runtime context 被排除；
- surface replacement 产生的 compaction summary 保留，已被遮蔽的旧消息不重复进入；
- 每个 turn 只保留最后一条非空 assistant 文本；
- tool 保留名称和成功/失败，失败工具额外保留脱敏后的末尾 ≤300 字符 `errorSummary`，不保留参数、结果正文、call id 或 metadata；
- request header/context、assistant chunks、turn/step 边界、title 和其他日志事件不进入模型；
- 非文本 user block 变成类型占位，凭据做 best-effort 脱敏，超过 4 KiB 的 fenced code block 变成带字节数的占位，超过 6 KiB 的纯文本块做头尾各 2 KiB 折叠。

完整事件不被修改，仍用于 source stability、receipt coverage 和审计。筛选不是末尾截断；动态 user-role 输入（turn evidence、Global 正文和 Workspace records）默认上限 256 KiB（`262144` bytes），超过时不创建 Agent，并写入 `evidence-too-large` receipt。debug 记录 source event/evidence 的数量和字节数，但不记录正文。

已确定：整理 worker 使用插件自己的显式模型配置，不继承 Host 当前默认模型路由。首次启动默认配置为：

```yaml
provider: deepseek-official
model: deepseek-v4-flash
maxTokens: 8192
maxSteps: 6
timeoutMs: 180000
maxInputBytes: 262144
persistWorkerSessions: false
```

这是一个可覆盖的首次启动默认 route，不做价格查询，也不在运行时自动选择“最便宜”模型。Memory 设置页从 DSH 活跃模型目录读取可用文本模型，API key 仍由 DSH Models 页面管理；插件只以 CAS 保存 provider/model。设置文件存在后，保存的 route 覆盖默认 provider/model。修改只影响之后开始的 attempt，已经运行或写入 receipt 的 attempt 保留其快照 route。插件同时保留：

- 每轮请求的期望输出 token 上限；默认 8192，并通过 DSH `resolveModelInfo()` 取它与所选模型 `defaultMaxTokens` 的较小值，兼容较低上限的 route；该上限不解除，避免多轮调用重复继承过大的 adapter 默认预算；
- 单次 attempt 的最大步数硬刹车（`maxSteps`，默认 6 步）：限制多轮工具调用的最大交互轮次，达到上限仍未提交合法 `final=true` 时中止 attempt，防止模型陷入死循环或无效拉扯；
- 整个 attempt 的端到端 timeout；
- 筛选后动态输入的最大 UTF-8 字节数。

timeout 或用户取消会 abort worker、等待其收敛并保存失败 receipt。当 Provider 返回畸形工具 JSON（`MALFORMED_RESPONSE` / JSON 解析错误）导致 `provider-failed` 时，runner 自动重试 1 次；其他失败不自动换 Provider 或降低输入质量重试。

Prompt 要求 worker 跳过逐项复述和长篇规划，使用工具反馈修正草稿，并在完整 proposal 就绪时提交 `final=true`；证据不足时优先 `no-change`。多轮共享 attempt timeout，每轮仍使用模型感知的输出预算。

## 7. 阶段三：Proposal contract

已实现的模型输出是一个封闭结构，而不是自由 Markdown：

```ts
type ConsolidationProposal =
  | {
      outcome: 'no-change'
      changes: []
    }
  | {
      outcome: 'changes'
      changes: Array<
        | {
            action: 'put'
            record: {
              name: string
              description: string
              type: 'feedback' | 'project' | 'reference'
              content: string
            }
            evidence: Array<{ fromSeq: number; toSeq: number }>
          }
        | {
            action: 'delete'
            name: string
            evidence: Array<{ fromSeq: number; toSeq: number }>
          }
      >
    }
```

> 注：历史 receipt 仍保留对旧 `replace-global` 条目的只读反序列化兼容（待 Issue #5 清理），但离线整理工具和 `parseChange()` 均拒绝新的 `replace-global`。

### 7.1 Host 校验

已实现：Host 执行以下确定性检查：

- 对象只含 schema 允许的字段；
- `no-change` 必须是空 changes；`changes` 必须至少包含一项；
- 每个 evidence range 非空、整数、顺序正确，并精确匹配一个实际提供给模型的 turn range；
- 拒绝离线 `replace-global`；
- `put` record 复用 `MemoryStore` 的 name、description、type、content 校验；
- `delete` 只能引用 frozen Workspace 中存在的记录；
- 同名重复 put/delete 拒绝；更新只使用 put，不允许对同名记录先 delete 再 put；
- 模型不能提交 revision、scope 或路径，也不能选择 source Session 之外的 Workspace；
- Host 将合法变化规范化为“delete 按 name 排序、put 按 name 排序”的 Workspace batch。

模型给出的顺序、名称、evidence 和内容都不可信。非法 draft 会返回 rejected，允许 Worker 在 attempt timeout 内修复；没有产生合法 final proposal 时写入 `invalid-proposal` receipt。

### 7.2 Evidence redaction

已确定：receipt 不复制 source event 文本、工具结果或完整记忆正文。proposal 只携带 seq range，不携带证据摘录；receipt 只保存 action、memory name、type、evidence range 和内容 hash。

worker Session 自身保留模型可见输入与原始 proposal，以满足回放。

当前不增加确定性 secret scanner。Prompt 明确要求模型不得把密码、token、私钥或其他认证材料写入持久记忆；Host 仍只执行 schema、范围、MemoryStore 内容约束与 CAS 等确定性校验。这个选择避免引入误报复杂度，但也意味着 Host 不保证识别所有语义上的敏感信息；用户仍可在 Workspace 页面审阅和修正结果。

### 7.3 删除语义

已确定：模型可以提出 `delete`，无需在初次“整理”确认之外逐条二次确认。删除必须：

- 指向 frozen Workspace 中已有的记录；
- 带有至少一个合法 evidence range；
- 与其他变化一起通过 Host 校验和 Workspace revision CAS；
- 记录在 receipt 的 change 摘要中。

该能力用于删除已被新证据明确推翻或已不再成立的 Workspace 记忆；离线整理不修改 Global，模型不能绕过 `MemoryStore` 直接操作文件。

## 8. 阶段四：二次检查与提交

### 8.1 Source check

proposal 通过校验后，Host 再次确认：

- source Session id 仍有唯一 snapshot；
- source revision 与 frozen revision 相同；
- Agent registry 中仍不存在该 Session。

该检查定义本次 review 覆盖的 source generation。检查之后新增的 Session 事件属于新的 revision，应由新的 review 处理，不修改已经提交 receipt 的证据身份。

### 8.2 Target preview

已实现：`MemoryStore` 提供 Workspace 只读 preview 能力，使用 frozen Workspace 内容和规范化 changes 计算：

- 实际是否发生变化；
- 规范化后的最终 Workspace records；
- 目标 Workspace 的 planned post revision。

preview 与 commit 复用同一套校验、规范化和 revision 计算代码，不会各自实现一份算法。

如果 proposal 没有在目标 Workspace 产生语义变化，Host 将其规范化为 `no-change`，不执行文件交换。

### 8.3 Commit barrier

已实现：Host 在提交前先原子写入 `committing` receipt，其中包含：

- source revision；
- Workspace before/planned revision；
- proposal hash；
- 规范化 change 摘要；
- worker Session id（无论无痕直连或审计模式均生成确定性 `workerSessionIdOf(reviewId, attempt)`；无痕模式下不落盘对应 Session 文件）和 attempt。

随后仅对来源 Workspace 调用 `MemoryStore` CAS 写入（离线整理不修改 `GLOBAL.md`）；expected revision 必须等于 frozen Workspace revision。冲突时不覆盖，写入 `target-conflict` receipt。审计模式下的恢复调用会从 worker Session 回放同一份已验证 plan，并用 proposal hash 绑定校验；无痕模式则按 `plannedAfterRevision` 检查是否已落盘，绝不重复调用模型，也不在 receipt 中保存正文。

进入 commit barrier 后，用户取消不再中断 receipt 与 Workspace 的一致性收尾。操作最终返回 committed、recovered 或 conflict，而不是声称取消成功。

## 9. Receipt 与崩溃恢复

### 9.1 文件职责

已确定：receipt 位于：

```text
$DSH_HOME/memory/reviews/<review-id>.md
```

它是 Host 权威审计记录，不是 Workspace memory，也不会自动进入 Agent runtime context。所有写入使用同目录临时文件加 rename，并在 review lock 内完成。

当前事务核心已实现的 receipt schema 包括：

- review id、consolidator version；
- source Session id、source revision、covered seq；
- target Workspace key 与 before/after revision；
- 当前状态；
- attempt 列表及每次 worker Session id；
- Provider/model 标识；
- proposal hash；
- 实际 change 的 action、name、type、evidence ranges 和 content hash；
- created/completed timestamps。

attempt 使用封闭状态记录成功、无变化、忽略、对话内已整理、取消、超时、source changed、target conflict、非法 proposal、Provider failure 或 internal error；失败后的下一次显式触发增加 attempt，不覆盖历史。

receipt 不保存 cwd、完整事件、工具结果、Prompt、proposal 正文或 memory content；无痕直连模式与审计模式都会为实际执行的 attempt 记录确定性 `workerSessionIdOf(reviewId, attempt)`（仅空白 `no-change`、`skipped`、`in-chat-committed` 为 `null`），审计模式下完整模型过程额外留在对应的 worker Session 中。

### 9.2 状态机

下方流程区分**内存运行阶段**（`prepared` / `running` / `proposed`，不直接作为 receipt 顶层状态落盘，其中 `proposed` 仅用于 `ConsolidationReceiptAttempt['status']`）与 `src/consolidation-receipt.ts` 中 **`ConsolidationReceiptState` 的 13 个持久化状态**：

```text
[运行阶段] prepared -> running -> proposed
  |
  | (进入提交屏障，持久化 ConsolidationReceiptState)
  +-> committing          # 1/13  持久化提交意图
        -> committed      # 2/13  提交成功终态

[运行阶段] prepared / running / proposed
  |
  | (直接收敛为持久化 ConsolidationReceiptState)
  +-> no-change           # 3/13  无语义变化或严格空白会话
  +-> skipped             # 4/13  用户手动点击「忽略」（零模型调用，可通过 sessions/unskip 撤销）
  +-> in-chat-committed   # 5/13  会话结束且最后一次成功的工作区 memory_update 后无新用户消息时自动提升
  +-> cancelled           # 6/13  用户取消
  +-> timeout             # 7/13  attempt 超出 timeoutMs（默认 180_000 ms）
  +-> source-changed      # 8/13  提交前 source revision 或 live 状态变化
  +-> target-conflict     # 9/13  Workspace CAS 冲突
  +-> invalid-proposal    # 10/13 未产生合法 final=true proposal
  +-> provider-failed     # 11/13 模型 Provider 调用失败
  +-> evidence-too-large  # 12/13 筛选后动态输入超出 maxInputBytes（默认 256 KiB）
  +-> internal-error      # 13/13 内部编排或持久化异常
```

`committed` 与 `no-change` 是成功终态，相同 review 再次触发直接幂等返回；`in-chat-committed` 默认同样幂等，但支持用户通过 UI「重新整理」传入 `forceInChat: true` 显式触发一次离线重整；`skipped` 可通过 `sessions/unskip` 撤销恢复为可整理。

失败终态允许用户手动重试：同一 review id 下增加 attempt，保留旧 attempt 摘要，不覆盖失败历史。其中 `MALFORMED_RESPONSE` / 工具参数 JSON 解析错误会自动重试 1 次，其余失败均需用户手动重试。

### 9.3 `committing` 恢复

若 Host 在写入 `committing` 后崩溃，重启后再次触发同一 review 时优先不重新调用模型：

- **审计模式（worker Session 存在）**：Host 从 worker Session 重建最终 plan，比较目标 Workspace 的当前、before 和 planned revision：处于 before 时补提交，等于 planned 时补写 `committed` receipt，为其他 revision 时写 `target-conflict`。
- **无痕模式（worker Session 未落盘）**：若目标 Workspace 当前 revision 已等于 receipt 记录的 `plannedAfterRevision`，直接收敛为 `committed`；否则将该陈旧 `committing` receipt 标记为 `internal-error` 并安全重新执行本次整理，避免永久卡死。

planned after 是内容寻址 revision。即使其他操作独立产生了完全相同 generation，最终状态等价，可以安全收敛为 committed。

若崩溃后 source Session 已增长，runner 在 prepare 新 review 前按 source Session 发现最早的旧 `committing` receipt，先恢复或收敛旧事务；扫描时若遇到损坏的 receipt 文件会记录 warning 并跳过，不阻断其他会话。

## 10. 并发与锁顺序

已实现两层锁：

1. review lock：按 review id 串行化相同 source/version 的触发、attempt 和恢复；
2. `MemoryStore` Workspace scope lock：只包围提交的短临界区。

不得在模型调用期间持有 memory scope lock。锁顺序固定为先 review、后 Workspace commit。

当前假设同一个 `$DSH_HOME` 由一个 Host 进程管理；不声称支持多个进程同时写同一 memory root。若未来支持多 Host，需要跨进程文件锁或新的事务后端，并单独做设计变更。

## 11. Browser RPC 与 UI

### 11.1 RPC

已实现：

```text
sessions/consolidate({ sessionId, forceInChat? })
sessions/skip({ sessionId })
sessions/unskip({ sessionId })
```

Browser 只提交 Session id（以及重新整理时的可选 `forceInChat`）。Host 从 persistence snapshot 解析 cwd、Workspace 和 revision。request 与 response 都在 Host/Browser 双侧运行时解析。

RPC 等待一次手动 attempt 完成，并接受 Connection 的 AbortSignal；前端通过插件级 `ConsolidationQueue` 实现多会话点击排队与严格串行执行，关闭设置页后队列继续运行。

### 11.2 UI

已实现：

- 只有 eligible Session 显示「整理」与「忽略」按钮；支持「对话内已整理」精准自动标记（仍保留「重新整理」入口）与「撤销忽略」；
- 顶部通过横向工作区胶囊条按 opaque Workspace id 一步切换分组，下方单栏列表按 DSH `session/title` 投影显示 Session；无法解析 Workspace 的条目保留在「未归属」，无标题时显示本地化占位；
- 对失败态（`evidence-too-large` / `timeout` / `provider-failed` / `invalid-proposal` / `internal-error`）持久化展示主题化警告或错误徽章及可操作指引（超长会话突出「忽略」操作）；
- 支持点击排队串行整理：只禁用当前整理中或已排队的单行，其余行可继续点击加入队列；点击「排队中 #N（点击取消）」可移出队列，有排队项时显示「清空排队 (N)」，关闭设置页不中断队列；
- 完成后刷新 Sessions；Workspace 可通过对应栏目刷新查看；
- 显示 receipt 状态、attempt 和变化数量，不展示模型路由、内部 revision、cwd、Workspace key；
- 每个 review 只显示最新一次 attempt；receipt 内部继续保留最小化的完整 attempt 历史；
- 仅对 `MALFORMED_RESPONSE`（畸形 JSON）自动重试 1 次，其他失败提供手动重试，不自动切换模型；
- 不轮询所有 Session，也不自动调度整理。

Sessions UI 会直接展示由 Host 解析好的真实绝对路径（例如 `C:\Users\<user>\.dsh\memory\debug\<review-id>\attempt-<n>.jsonl`），不再显示未展开的 `$DSH_HOME` 字面量。日志记录 worker/runner 阶段、route、数量和脱敏错误链，不复制 source evidence、memory/proposal 正文或凭据。

## 12. 错误分类

| 分类 | 是否写 receipt | 是否修改 Workspace | 是否允许手动重试 |
|---|---|---|---|
| source not found/ambiguous/live/changed（含 `ENOENT` 映射为 `not-found`） | 是，若已生成 review id | 否 | 刷新后再判断 |
| empty/no useful events | `no-change` | 否 | 成功幂等，不需要 |
| user cancelled / `timeout` | 是 | 否，commit barrier 前 | 是 |
| Provider failure | 是 | 否 | 是（畸形 JSON 自动重试 1 次） |
| filtered evidence too large | 是 | 否 | 推荐点击「忽略」，或在对话内让 Agent 写入 |
| invalid proposal | 是 | 否 | 是 |
| target conflict | 是 | 否 | 重新读取后形成新决策 |
| `skipped` / `in-chat-committed` | 是 | 否 | `skipped` 可撤销；`in-chat-committed` 可点「重新整理」 |
| committed | 是 | 仅一个完整来源 Workspace generation（不修改 `GLOBAL.md`） | 成功幂等 |
| crash during committing | 已有 committing receipt | 按恢复规则判断 | 不重复调用模型 |

在 review id 尚未生成前发生的非法 Session id、缺失 snapshot 或非法 cwd，只返回结构化错误；因为还不存在稳定 review 身份，不能安全创建 receipt 文件。

## 13. 验证策略

### 13.1 单元测试

- source snapshot 在 inspect 前后稳定、消失、重复或变化；
- live Agent 在读取前、读取后和最终提交前出现；
- inspection metadata 与 snapshot 不一致；
- 空白 Session 不调用模型；
- proposal 合法与每一种非法字段、range、重复 change，以及拒绝离线 `replace-global`；
- target preview 与实际 commit 产生相同 revision；
- review lock 并发触发只运行一个 worker attempt；
- committed / no-change / in-chat-committed / skipped 幂等与 `forceInChat` 强制重整；
- committing 崩溃恢复（审计回放与无痕收敛）；
- 取消、timeout、Provider failure、非法 proposal 和 target conflict receipt。

### 13.2 组装与回放测试

- Headless 没有 Web 服务时仍能加载；
- 默认无痕直连 `ctx.llm.prepareCall()` 不创建临时会话或目录；审计模式 worker 只有 proposal tool，没有 memory/file/shell/network 能力；
- 审计模式 replay 能重建模型可见输入；
- source Session 与 worker Session 不混写；
- RPC 对非法 request/response 均拒绝。

### 13.3 人工验证

- eligible、live、空白、source changed、timeout、evidence-too-large 和 target conflict 状态；
- 成功 put/delete/no-change 后 Workspace 页面与 Markdown 一致，且 `GLOBAL.md` 保持未改动；
- 刷新或重启后 receipt 状态与失败态指引保持；
- 相同成功 review 再触发不产生新的模型调用。

## 14. 已确认的实现边界

| 主题 | 当前结论 |
|---|---|
| 秘密与敏感信息 | 不增加确定性 secret scanner；依靠 Prompt 约束、最小化 receipt 和用户可审阅性，接受 Host 无法识别所有语义敏感信息的风险 |
| 模型选择 | 使用插件显式 provider/model 配置；默认 `deepseek-official/deepseek-v4-flash`，可由用户覆盖 |
| 无痕与审计模式 | 默认直连 `ctx.llm.prepareCall()` 做到零会话、零侧栏「未分组」与零缓存残留；需要排错回放时可在设置页按需开启「保留整理审计会话」 |
| 失败重试与展示 | UI 只显示最新 attempt；receipt 保留最小化历史；仅畸形 JSON 自动重试 1 次，其余失败展示原因指引并由用户手动重试 |
| 空白与低信息 Session | 只确定性跳过严格空白；其他低信息输入交给模型判断，合法 `no-change` 即成功 |
| 已增长 Session | 不做增量 watermark；revision 变化形成新 review，并重新审查完整逻辑事件 |
| 删除 | 允许模型提出带 evidence 的 Workspace `delete`；离线整理物理禁止修改 `GLOBAL.md`；仍受 Host 校验、receipt 审计和 CAS 保护 |
