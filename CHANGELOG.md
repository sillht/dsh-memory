# 变更日志（Changelog）

本文档记录 **DSH Memory Lite**（`@sillht/dsh-memory-lite`，原 `@sillht/dsh-memory`）基于原版 [hr98w/dsh-memory](https://github.com/hr98w/dsh-memory)（v0.1.5）所做的全部二次开发、问题修复与架构演进。

写作原则：**既记“改了什么”，也记“为什么改、改在哪个文件、带来什么效果”**，方便后续回溯与学习。

---

## 一、与原版 `hr98w/dsh-memory` 的核心差异总览

| 维度 | 原版 `hr98w/dsh-memory` (v0.1.5) | 当前 `@sillht/dsh-memory-lite` (v1.5.1) |
| --- | --- | --- |
| **全局记忆安全** | 离线会话整理可以修改 `GLOBAL.md`（容易把单项目细节污染到全局） | **三层物理锁死**（提示词 + 工具 Schema + Host 校验），离线整理只改当前工作区，全局记忆仅支持在插件设置页手动编辑，或对话中由用户明确指令触发 `memory_update` 修改 |
| **提示词结构** | 英文提示词，底层协议与偏好混写 | **双层解耦中文提示词**：底层协议（勿改）与用户偏好（可自由调整）分离，中文优先并强调沉淀踩坑经验 |
| **整理噪音与会话产物** | 每次整理都会写盘生成整理会话并创建 `Memory Consolidation` 工作区 | **原生直连真·无痕整理**（`1.3.4`）：默认直连 DSH `ctx.llm.prepareCall()`，不建任何临时会话、不建 `consolidator-workspace` 目录、彻底消除「未分组」与 `session_projcache` 残留；设置页保留“保留整理审计会话”开关按需开启 |
| **整理交互效率** | 点一个会话就锁死全表按钮，必须干等 20～70 秒再点下一个 | **插件级串行排队**（`1.1.0`）：支持连点多个会话依次排队、点击取消排队，且**关闭设置页后队列在后台继续跑完** |
| **会话管理闭环** | 缺少忽略按钮；对话内写完记忆后仍显示待整理 | 支持 **忽略 / 撤销忽略**（零 token）；仅在最后一次工作区 `memory_update` 后无新用户消息时才标为 **对话内已整理** 且保留 **重新整理** 入口；失败态区分 **内容过长 / 整理超时 / 模型调用失败 / 整理失败** 并持久化展示操作指引 |
| **Windows 与 DSH V4 兼容** | Windows 下 `DSH_HOME`/`HOME` 为空时目录退化到 `process.cwd()`；消息 `source` 为旧版 V3 格式 | 使用 `os.homedir()` 正确定位 `~/.dsh/memory`；界面显示真实绝对日志路径；兼容 DSH Session Format V4（`plugin:dsh-memory`） |
| **容错与防御韧性** | 模型 JSON 写坏直接失败；外部删文件/坏回执/坏配置会拖垮页面 | `MALFORMED_RESPONSE` 自动重试 1 次；`ENOENT` 优雅提示；单条坏回执跳过不拖垮列表；坏 `settings.yml` 安全回退默认配置 |

---

## 二、版本详细变更记录

### [1.5.1] - 2026-12-15（支持云端远程访问记忆设置页与渐进式 owner RPC 鉴权）

> 关联单据：[Issue #33](https://github.com/sillht/dsh-memory-lite/issues/33)

- **为什么要改**：
  1. 在云服务器部署 DSH（如通过 1Panel / Nginx 反向代理并用账号密码登录）时，浏览器访问地址并非 `localhost` / `127.0.0.1`，前端 `ctx.connection.isLoopback` 为 `false`，导致打开「设置 → 记忆」时直接被拦截为「此页面只能从本机回环 Web Host 访问。」；
  2. 移除前端硬拦截后，需要在 `/memory` RPC 通道补齐身份校验兜底，防止非拥有者会话读写记忆。
- **具体改动**：
  1. **移除前端 `isLoopback` 拦截与补充无权限提示**（`src/client/index.ts`、`src/client/MemorySection.tsx`、`src/client/locales.ts`）：不再向 `MemorySection` 注入或检查 `isLoopback`，支持本地桌面端与反代/云端浏览器正常访问；新增 `errorStateFromCause` 将 `forbidden:` 错误映射为本地化 `forbidden` 提示（覆盖页签全局提示与会话整理卡片级错误），并移除废弃的 `loopbackOnly` 文案键。
  2. **后端 `/memory` RPC 渐进式 `owner` 鉴权**（`src/protocol.ts`、`src/host-contracts.ts`、`src/index.ts`）：协议错误码新增 `'forbidden'`，并在 `isAuthorizedMemoryPeer()` 中检查宿主传入的 `peer` 元数据——未传 `peer`（`undefined`）时兼容沿用宿主 Connection 准入；若传入 `peer`（含 `null`、非对象、`principal` 为空或 `kind !== 'owner'`）则严格拒绝并返回 `forbidden`。
  3. **测试基线**：`pnpm run test` 扩展至 **19 个测试文件 / 190 项单测**全部通过（较 v1.5.0 新增 2 项回归测试）。

---

### [1.5.0] - 2026-12-15（工作区保存栏吸底、UI 最近更新倒序与防嵌套 frontmatter 写入校验）

> 关联单据：[Issue #30](https://github.com/sillht/dsh-memory-lite/issues/30)

- **为什么要改**：
  1. 当工作区记忆较多（如 20 条）时，在顶部点击「删除」后，底部的「未保存 / 撤销 / 保存更改」栏被顶出首屏，用户容易误以为删除已生效而直接关闭设置页，导致修改丢失；
  2. 记忆主题名称由 Agent 生成，UI 原先按名称 A → Z 排序，刚写入或修改的记忆无法置顶核对；
  3. 模型在更新已有记忆时偶发把整份旧文件（含 YAML frontmatter）直接塞进 `content` 参数，导致磁盘文件出现双 frontmatter。
- **具体改动**：
  1. **设置页保存栏吸底常驻**（`src/client/styles.ts`、`src/client/MemorySection.tsx`）：`.dsh-mem-footer` 采用 `position: sticky; bottom: 0` 与不透明主题背景，短列表紧跟内容下方、长列表自动吸附可见区域底部，并通过 `data-dirty="true"` 在工作区记忆、全局记忆与设置页均提供高亮提醒。
  2. **UI 最近更新倒序与 `.workspace.json` 时间戳**（`src/memory-store.ts`）：在 `commitWorkspaceAt` 统一记录每条记忆的 `recordUpdatedAt`（覆盖设置页保存、对话内 `memory_update` 与离线会话整理；仅新增或内容实质变化时更新，清理已删记录并保留未动记录时间戳，使用无原型对象防原型链污染）；`readWorkspaceById` 按最近更新倒序返回，`MEMORY.md` 索引与 `revision` 保持 A → Z 确定性不变。
  3. **防嵌套 YAML frontmatter 写入校验与提示词约束**（`src/memory-store.ts`、`src/index.ts`、`src/consolidation-worker.ts`）：`validateWorkspaceChanges` 拦截 `put` 提交中开头包含 YAML frontmatter 的 `content`（精确放行合法 Markdown `---` 分割线与含冒号正文，兼容读取与修复磁盘历史双 frontmatter 文件），并在对话内与离线整理提示词及工具 Schema 中明确禁止将 YAML frontmatter 放入 `content`。
  4. **测试基线**：`pnpm run test` 扩展至 **19 个测试文件 / 188 项单测**全部通过（较 v1.4.1 新增 5 项回归测试）。

---

### [1.4.1] - 2026-12-14（全仓对抗审查 P0/P1/P2 修复、测试补齐与原仓遗留清理）

> 关联单据：[Issue #28](https://github.com/sillht/dsh-memory-lite/issues/28)

- **具体改动**：
  1. **Host 后端稳健性加固**（`src/session-consolidator.ts`、`src/consolidation-replay.ts`、`src/consolidation-runner.ts`、`src/consolidation-receipt.ts`、`src/consolidation-settings.ts`、`src/consolidation-workspace.ts`、`src/memory-store.ts`、`src/session-catalog.ts`、`src/index.ts`）：修复非规范 `cwd` 触发提交屏障误报 `source-changed`、审计模式崩溃恢复过滤被拒 `final: true` 与畸形草稿、无痕/审计模式切换导致 `committing` 回执卡死、模型目录空 `description` 报错、单工作区损坏隔离、`in-chat-markers.json` 写入错误隔离及 `effect()` 生命周期补齐；纵深拒绝离线 `replace-global`、统一 `workspaceMemoryViewOf` 哈希、补齐 `atomicWrite` 临时文件清理与 Windows 路径大小写兼容。
  2. **前端 UI 状态与防丢保护**（`src/client/MemorySection.tsx`、`src/client/consolidation-queue.ts`、`src/client/locales.ts`、`src/client/styles.ts`、`src/client/index.ts`）：修复后台整理跨 Tab 完成后列表/工作区不刷新、开启 Debug 且 `attempt === 0` 时拼接不存在路径、顶部「刷新」按钮未保护全局记忆与设置页未保存草稿、非典型回执态徽章回退问题；清理 16 个 i18n 死键并补齐快照不可变性与暗色主题 fallback。
  3. **全仓文档同频与原仓遗留清理**（`.github/`、`.gitignore`、`AGENTS.md`、`CONTRIBUTING.md`、`SECURITY.md`、`docs/`）：移除上游锁死仓库的 OIDC 发布 workflow 与孤儿 DSH 0.2.2 截图、清理 `.gitignore` 死规则与已删除 LoCoMo 评测 ADR、为 6 份历史 ADR 加注 `Superseded` 状态并修正旧仓库 URL，更新全部核心文档使之与当前实现完全一致。
  4. **测试基线**：`pnpm run test` 扩展至 **19 个测试文件 / 183 项单测**全部通过（较 v1.4.0 新增 17 项回归测试：后端 +11、前端 +6）。

---

### [1.4.0] - 2026-12-13（更名为 DSH Memory Lite、全新扁平 Logo、全仓文档同频与 npm 发布就绪）

> 关联单据：[Issue #25](https://github.com/sillht/dsh-memory-lite/issues/25)

- **为什么要改**：
  1. 插件长期演进后已形成鲜明的「轻量化本地 Markdown 文件记忆」定位（无向量库/无图谱、无痕后台整理、极简主题自适应 UI），更名为 **DSH Memory Lite**（`@sillht/dsh-memory-lite`）以清晰区分上游与重型记忆方案，并准备发布至 npm；
  2. 原 README 过于冗长且保留旧 Logo、截图与上游评测图，同时 `docs/` 下部分历史文档仍残留旧包名与早期分栏/双作用域整理等过时描述。
- **具体改动**：
  1. **包名与配置同步**（`package.json`、`cordis.patch.yml`、`tsdown.config.ts`、`LICENSE`）：包名由 `@sillht/dsh-memory` 更名为 `@sillht/dsh-memory-lite`，`keywords` 补齐 `"dsh-plugin"`，同步浏览器模块加载器 ID、仓库链接并追加 MIT 二次开发版权声明（保留原 `Copyright (c) 2026 hr98w`）；内部 `~/.dsh/memory` 目录、`/memory` RPC 通道、`memory_update` 工具与设置页「记忆」导航保持完全兼容。
  2. **全新轻量化扁平 Logo**（新增 `docs/assets/dsh-memory-lite-logo.svg`）：替换旧版 Logo 为原创白底蓝扁平「轻羽便签」SVG。
  3. **中英文 README 精简重构与 `docs/` 全仓同频**（`README.md`、`README.en.md`、`docs/architecture.md`、`docs/design.md`、`docs/development.md`、`docs/roadmap.md`）：收敛 README 为 6 大核心板块，补充原作者致谢、提示词重构说明、全局记忆不做后台整理的决策理由、会话可整理时机说明及 `v1.4.0` 真实数据目录结构；同步清理 `docs/` 中沿用旧版本的过时表述。
  4. **测试基线**：`pnpm run test` 共 19 个测试文件 / 166 项单测全部通过（`benchmark/` 移除后的当前稳定基线）。

---

### [1.3.4] - 2026-12-13（原生 LLM 真·无痕整理、对话内整理精准判定与失败态指引闭环）

> 关联单据：[Issue #21](https://github.com/sillht/dsh-memory-lite/issues/21) · [Issue #22](https://github.com/sillht/dsh-memory-lite/issues/22) · [Issue #23](https://github.com/sillht/dsh-memory-lite/issues/23)

- **为什么要改**：
  1. 旧版无痕模式仍通过 `agents.create()` 创建顶层临时会话并落到未注册的 `consolidator-workspace`，导致 DSH 侧栏冒出/滞留「未分组」分组；同时 DSH `dsh-session-projection-cache` 在 `session/disposed` 时会异步回写，导致同步清理后磁盘仍残留 `session-memory-review-*.json`；
  2. 原「对话内已整理」只记录曾调用过 `memory_update`，会话中段写过一次后继续多轮对话也会被误标为全覆盖并隐藏操作按钮，后半段内容永久失去整理入口；
  3. 整理超时（`TimeoutError`）原被错误归类为 `internal-error` 或 `cancelled`，且超 256 KB / 超时 / 模型失败后离开页面再回来只显示「可整理」，缺乏醒目失败徽章与操作指引。
- **具体改动**：
  1. **原生 `ctx.llm.prepareCall()` 真·无痕整理**（`src/consolidation-worker.ts`、`src/consolidation-settings.ts`、`src/dsh-runtime.d.ts`、`src/index.ts`）：默认无痕模式不再调用 `agents.create()`，也不创建 `consolidator-workspace` 目录，直接走 DSH 原生 `ctx.llm.prepareCall()` + `call.stream()` 执行多轮 `memory_review_propose` 工具调用循环（仍完全使用设置页自选的模型供应商与模型 ID），彻底做到 0 会话、0「未分组」、0 `session_projcache` 残留；开启「保留整理审计会话」时保留原有 `Memory Consolidation` 工作区路径。
  2. **「对话内已整理」精准覆盖判定与补救入口**（`src/session-catalog.ts`、`src/consolidation-receipt.ts`、`src/consolidation-runner.ts`、`src/protocol.ts`、`src/client/consolidation-queue.ts`、`src/client/MemorySection.tsx`）：提升前按事件日志（兼容 `tool/call` 与 `assistant/message`、`surfaceOp` 折叠，排除 `replace_global` 与 `isError` 失败调用）检查最后一次成功的工作区 `memory_update` 之后是否存在新的用户消息，有新消息则不误标；UI 将「对话内已整理」与离线「已整理」在视觉上区分，并保留「重新整理」按钮（通过 `forceInChat: true` 触发离线重整）。
  3. **整理超时分类与失败态醒目指引**（`src/consolidation-worker.ts`、`src/consolidation-runner.ts`、`src/consolidation-receipt.ts`、`src/protocol.ts`、`src/client/MemorySection.tsx`、`src/client/locales.ts`、`src/client/styles.ts`）：新增 `ConsolidationTimeoutError` 与 `timeout` 终态；会话整理页对「内容过长（`evidence-too-large`）」「整理超时（`timeout`）」「模型调用失败（`provider-failed`）」「整理失败（`invalid-proposal` / `internal-error`）」展示主题化警告/错误徽章与持久化操作指引，并对超长会话突出「忽略」操作。

---

### [1.3.3] - 2026-12-13（设置页 UI 全面重构与 DSH 主题变量对齐）

> 关联单据：[Issue #19](https://github.com/sillht/dsh-memory-lite/issues/19)

- **为什么要改**：旧版设置页硬编码紫蓝主色与半透明灰底，采用宽屏分栏卡片和悬浮阴影，在 DSH 窄设置弹窗与 Everforest 等自定义主题下显得突兀且视觉杂乱。
- **具体改动**：
  1. **全面接入 DSH 宿主 `--dsw-alias-*` 主题变量**（新增 `src/client/styles.ts`、`src/client/MemorySection.tsx`）：移除硬编码 `#5b5bd6` 与按钮上浮阴影，文字、细线边框、分割线、Hover、主强调色、状态色与圆角全部随 DSH 主题自动联动。
  2. **窄窗纯上下单栏 + 严格单一左对齐基准线**（`src/client/MemorySection.tsx`）：工作区与会话页取消左右分栏，改用顶部横向工作区胶囊条一步切换；单条记忆记录展开箭头改为右置 15×15 深色线条 SVG 尖角（展开平滑旋转 90°），同行统一 `13px` 字号，派生索引收进页头「查看索引」抽屉。
  3. **精简信息密度与文案统一**（`src/client/MemorySection.tsx`、`src/client/locales.ts`）：顶部全局记忆体积改为贴合 Agent 上下文心智的估算值（`全局记忆 ≈ xxx tokens`）；`GLOBAL.md` 标题下方补充写入方式小字说明；设置页精简为「模型供应商 / 模型ID / Switch 开关 / 记忆目录（附一键复制）」；底部保存栏统一配备醒目的 `已保存 / ● 未保存` 状态胶囊。

---

### [1.3.2] - 2026-12-13（工作区记忆支持默认折叠与按需展开编辑）

> 关联单据：[Issue #17](https://github.com/sillht/dsh-memory-lite/issues/17) · [PR #18](https://github.com/sillht/dsh-memory-lite/pull/18)

- **为什么要改**：工作区记忆条目增多后，设置页中「派生索引（`MEMORY.md`）」与每条「记忆记录」默认全部展开会拉长页面，翻找特定主题很费力。
- **具体改动**：
  1. **顶部「派生索引」默认折叠**（`src/client/MemorySection.tsx`）：改为可点击展开/收起的折叠条，把首屏空间留给下面的记忆列表。
  2. **每条「记忆记录」默认折叠为单行摘要**（`src/client/MemorySection.tsx`、`src/client/locales.ts`）：折叠态展示 `▸` 箭头、主题名、类型标签与单行省略简介，点击标题栏即可展开直接查看或修改；新增「全部展开 / 全部折叠」按钮，新增记录自动展开，切换工作区时重置为默认折叠。

---

### [1.3.1] - 2026-12-13（适配 DSH 0.3.0、冷标题修复与非顶层会话过滤）

> 关联单据：[Issue #14](https://github.com/sillht/dsh-memory-lite/issues/14) · [PR #16](https://github.com/sillht/dsh-memory-lite/pull/16)
>
> **Breaking Change**：本版本起最低要求 DSH `0.3.0-rc.1`（不再兼容 DSH `0.2.x`）。

- **为什么要改**：
  1. DSH `0.3.0-rc.1` 将 `@deepseek-ai/dsh-session` 拆分为纯定义库与运行态 `@deepseek-ai/dsh-session-store`，并将 `foldSurface` 迁至新包，导致旧版插件在模块加载期抛错、`fiberPhase: null` 静默失效；
  2. DSH `0.3.0-rc.1` 移除了 `sessionProjectionCache.cachedSnapshot(header)`，冷会话标题读取静默降级为「未命名会话」；
  3. 原 `package.json` 未声明 `engines.dsh`，导致跨大版本升级时兼容性门禁静默放行而非明确提示；同时前端升级至 React 19，需要放宽 `peerDependencies.react` 范围；
  4. DSH `0.3.0` 引入 `SessionHeader.origin` 区分非顶层附属会话（`subagent` 与 `side`），这类会话无长期记忆价值且易混入设置页列表或重复扫描继承前缀。
- **具体改动**：
  1. **迁移 `foldSurface` 导入与声明**（`src/consolidation-evidence.ts`、`src/dsh-runtime.d.ts`、`vitest.config.ts`、`tests/stubs/dsh-session.ts`、`tests/stubs/dsh-session-store.ts`）：改为从 `@deepseek-ai/dsh-session-store` 导入 `foldSurface`，并拆分对应的类型声明与测试 stub，保持零 `@deepseek-ai/dsh-*` 硬依赖。
  2. **修复冷会话标题丢失并消除静默降级**（`src/host-contracts.ts`、`src/index.ts`、`src/session-catalog.ts`）：冷读服务由 `ctx.sessionProjectionCache` 切换为 `ctx.sessionData.getStatesFromCache(header, ['title'], { acceptLowerFormatVersion: true })`，仅解码 `title` 字段；对宿主接口缺失或调用异常增加一次性去重 `ctx.logger.warn` 告警。
  3. **过滤非顶层附属会话并标记分叉会话**（`src/session-catalog.ts`、`src/session-consolidator.ts`、`src/protocol.ts`、`src/client/MemorySection.tsx`）：仅保留 `header.origin === undefined` 的普通顶层会话，在列表展示与整理准备两处同步排除 `subagent` 与 `side` 会话；对 `header.isSeeded === true` 的分叉主线会话透传 `forked: true`，并在设置页卡片标题旁展示「分叉」标签。
  4. **补齐版本兼容性门禁与 React 19 范围**（`package.json`）：新增 `"engines": { "dsh": ">=0.3.0-rc.1 <0.4.0-0" }`，将 `peerDependencies.react` 放宽为 `"^18.2.0 || ^19.0.0"`，并补充全套回归测试。

---

### [1.2.2] - 2026-12-09（中文工作区名、安全阀与提示词契约对齐）

> 关联单据：[Issue #7](https://github.com/sillht/dsh-memory-lite/issues/7) · [PR #8](https://github.com/sillht/dsh-memory-lite/pull/8) · [Issue #10](https://github.com/sillht/dsh-memory-lite/issues/10) · [Issue #9](https://github.com/sillht/dsh-memory-lite/issues/9) · [PR #13](https://github.com/sillht/dsh-memory-lite/pull/13)

- **为什么要改**：
  1. 中文或含空格的工作区目录名此前在设置页会被截断成 `workspace` / `1`，难以辨认；
  2. 后台整理遇到弱模型反复试错时缺少步数上限刹车，对话内 `GLOBAL.md` 也缺少防空白覆盖底线；
  3. 对话与后台整理提示词和底层校验规则存在若干隐性契约差，容易引起静默覆盖、跨 turn 拒稿或证据不足脑补。
- **具体改动**：
  1. **保留并原样显示原始工作区名**（`src/memory-store.ts`、`src/session-catalog.ts`）：保持磁盘目录名为纯 ASCII（`<slug>-<hash16>`）且不向浏览器暴露 `cwd`，通过工作区目录内自包含 `.workspace.json` 持久化原始目录名；支持原子替换保留、损坏安全降级与自愈，以及历史老目录按需补写（绝不为无记忆项目新建空目录）。
  2. **后台整理 `maxSteps` 硬刹车与 `GLOBAL.md` 防清空**（`src/consolidation-worker.ts`、`src/memory-store.ts`、`src/index.ts`）：新增 `maxSteps`（默认 `6`）步数上限，超限通过 `agent/pre-step` 立即终止、记录诊断并照常清理隐形会话；`commitGlobal` 拦截空/纯空白覆盖，保护已有全局记忆。
  3. **提示词契约对齐**（`src/index.ts`、`src/consolidation-worker.ts`）：补齐 `put` 全量覆盖前先读旧文件、同批次 `delete` 在 `put` 之前、`description` 非空单行、禁用保留名 `memory`、`evidence` 逐字匹配单个 turn、证据不足严禁推测补全、`feedback / project / reference` 三枚举语义与正文组织结构，并移除误导模型的括号提示。
- **测试覆盖**：总计 21 个测试文件 / 154 条测试全绿（`pnpm run check` 通过）。

---

### [1.2.1] - 2026-12-07（防御性加固）

> 关联单据：[Issue #2](https://github.com/sillht/dsh-memory-lite/issues/2) · [PR #3](https://github.com/sillht/dsh-memory-lite/pull/3)

- **为什么要改**：排查发现当外部脚本或异常操作误删会话日志、写坏单条回执或配置时，插件会直接抛裸系统错误，甚至导致整个「会话整理」列表打不开。
- **具体改动**：
  1. **源会话 `ENOENT` 优雅降级**（`src/session-consolidator.ts`）：在 `prepare()` 调用 `persistence.inspect(sessionId)` 时捕获 `ENOENT`，转为结构化的 `SessionConsolidationError('not-found')`，给出清晰提示而不报裸 `internal` 错，也不阻塞排队队列后续任务。
  2. **单条损坏回执隔离**（`src/consolidation-receipt.ts`）：扫描 `reviews/*.md`（`listAll()` / `listCommittingBySourceSession()`）时逐条 `try/catch`；遇到损坏文件仅记录 `warn` 日志并跳过，保证其余有效会话正常展示。
  3. **损坏 `settings.yml` 安全回退**（`src/consolidation-settings.ts`、`src/index.ts`）：Host 运行态注入 `ctx.logger.warn`，当配置文件被外部写坏时记警告并安全回退到默认配置，避免设置页与整理功能瘫痪。
- **测试覆盖**：新增 3 项回归测试（`tests/session-consolidator.spec.ts`、`tests/consolidation-receipt.spec.ts`、`tests/consolidation-settings.spec.ts`），总计 21 个测试文件 / 144 条测试全绿。

---

### [1.2.0] - 2026-12-06（默认隐形整理）

> 关联提交：`fe4ff5e`、`3cbfa96`（merge `044ce8e`）

- **为什么要改**：原版每次整理都会把 worker 对话落盘成正式会话并建一个 `Memory Consolidation` 工作区，导致侧栏凭空冒出未命名会话、污染 `workspace.json`，还可能被通知/侧栏插件误联动。
- **具体改动**：
  1. **新增 `persistWorkerSessions` 配置与设置页开关**（`src/consolidation-settings.ts`、`src/protocol.ts`、`src/client/MemorySection.tsx`、`src/client/locales.ts`）：
     - 默认值为 **`false`（隐形整理）**，`settings.yml` 升级至 `format: 3` 并向后兼容读取 `format: 1 / 2`。
     - 设置页「记录详细调试日志」下方新增「保留整理审计会话」勾选框（默认关闭），需要看整理对话原文时可随时开启。
  2. **源头不落盘、不建工作区**（`src/consolidation-workspace.ts`、`src/consolidation-worker.ts`）：
     - 关闭审计模式时，不再调用 `registry.create(..., 'Memory Consolidation')`，跳过 `sessions.flush()` 和 `attachSession()`，内存跑完直接 `handle.dispose()`。
  3. **确定性精确扫尾**（新增 `src/consolidation-cleanup.ts`）：
     - 在 `handle.dispose()` 完成后，严格校验 ID 正则（仅认 `session-memory-review-<64位hex>-attempt-<N>`），精准清除宿主内部可能顺手生成的 `compaction-spine/shadow/<id>`、`storages/session_projcache/sessions/<id>.json` 及对应会话目录。绝不做全树差集，**0% 误删用户正常聊天会话风险**。
  4. **`committing` 崩溃恢复兜底**（`src/consolidation-runner.ts`）：
     - 若极端崩溃留下 `committing` 回执：先检查工作区是否已到达 `plannedAfterRevision`（已落盘则直接收敛为 `committed`）；否则隐形模式下重放找不到会话时自动降级重跑，绝不卡死在 `pending-recovery`。
- **测试覆盖**：新增 `tests/consolidation-cleanup.spec.ts` 及 worker/workspace/runner/settings 回归测试。

---

### [1.1.0] - 2026-12-06（插件级串行排队）

> 关联提交：`b1df487`、`1b992ed`（merge `66f7873`）

- **为什么要改**：原版前端用单值 `consolidatingSessionId` 锁死整张会话表，点完一条必须干等 20～70 秒才能点下一条；且若把队列写在 React 组件内，关闭设置页卸载组件会中断后续队列。
- **具体改动**：
  1. **前端插件级串行队列**（新增 `src/client/consolidation-queue.ts`，接入 `src/client/index.ts`）：
     - 在浏览器插件 `apply()` 生命周期内创建共享 `ConsolidationQueue` 实例（生命周期跟随整个桌面端窗口，而非设置页弹窗）。
     - 支持严格串行执行（避免同工作区记忆并发写冲突）、自动去重、单条取消排队（`dequeue`）、一键清空等待项（`clearQueued`）、单条报错不阻塞后续任务。
     - **关闭设置页回去聊天时，队列在后台继续按序跑完**；重新打开设置页自动同步实时进度与每条会话的独立结果。
  2. **极简界面交互**（`src/client/MemorySection.tsx`、`src/client/locales.ts`）：
     - 取消全表按钮禁用，可连续点击多个会话入队；排队中的按钮原地变为「排队中 #N（点击取消）」；仅当队列有等待项时，头部按需出现「清空排队 (N)」，平时零新增视觉噪音。
- **测试覆盖**：在 `tests/client.spec.ts` 新增 3 组队列串行、卸载续跑、多挂载共享实例单测。

---

### [1.0.0] - 2026-12-06（版本线重开 + 路径/重试/V4 回放修复）

> 关联提交：`06a593a`、`42d0e8c`、`a80c91a`（merge `73df191`）

- **版本号重开**：从 `0.1.5` 重开为 **`1.0.0`**，与上游 `hr98w/dsh-memory` 的 `0.1.x` 路线清晰切割，同时保持 semver 平滑升级。
- **具体修复**：
  1. **修复 Windows 记忆根目录写错位置**（`src/memory-store.ts`）：
     - 根因：原版 `defaultMemoryRoot()` 使用 `process.env.HOME ?? process.cwd()`，Windows Electron 下 `DSH_HOME`/`HOME` 为空时跌落到 `process.cwd()`（即 `profiles\desktop`），导致数据写进第二层 `.dsh`。
     - 修复：改用 `node:os` 的 `homedir()`，与 DSH 官方路径规则对齐，绝不回退到 `process.cwd()`。
  2. **修复调试日志路径未展开 `$DSH_HOME`**（`src/protocol.ts`、`src/index.ts`、`src/client/MemorySection.tsx`、`src/client/locales.ts`）：
     - 接入原本闲置的 `debug.pathFor(...)`，在整理回执响应中返回真实绝对路径 `debugLogPath`；设置页调试目录提示也改为展示真实目录路径。
  3. **模型写坏工具 JSON 自动重试 1 次**（`src/consolidation-runner.ts`、`src/consolidation-worker.ts`）：
     - 针对 `MALFORMED_RESPONSE` / JSON 解析错误引起的 `provider-failed` 自动静默重试 1 次并保留完整 attempt 历史（其他网络/限流类错误不重试）；在 worker 规则中补充中文引号与 JSON 闭合提示。
  4. **修复 DSH V4 回放兼容遗漏**（`src/consolidation-replay.ts`）：
     - 兼容新格式 `{ kind: 'plugin:dsh-memory' }` 与旧格式 `{ kind: 'plugin', plugin: 'dsh-memory' }`。

---

### [0.1.5-fork] - 2026-12-05 ~ 2026-12-06（第一阶段二次优化基线）

> 关联单据：[PR #1](https://github.com/sillht/dsh-memory-lite/pull/1) · 提交 `2506dbb`、`b03d68a`、`261bf7a`、`ebb51cc`、`a37fe99`、`dc9a48f`、`c1c2ee5`、`15fc6d8`

- **包名与环境基线**：包名调整为 `@sillht/dsh-memory`（`c1c2ee5`）；修复 17 项 Windows 路径测试兼容问题（`2506dbb`）。
- **双层解耦中文提示词 & 模板净化**（`b03d68a`）：
  - 重构在线 `MEMORY_RULES`（`src/index.ts`）与离线 `WORKER_RULES`（`src/consolidation-worker.ts`），拆分为“底层协议”与“用户偏好”两层；
  - 删除 `GLOBAL.md` 默认模板里易诱导越权写入的 `## General Tips`（`src/memory-store.ts`）；
  - 升级 `CONSOLIDATOR_VERSION` 至 `m3-workspace-only-zh-v6`（`src/session-consolidator.ts`）。
- **三层物理锁死“离线整理不改全局记忆”**（`261bf7a`）：
  - 从提示词、工具 Schema（`src/consolidation-worker.ts`）和 Host 校验器（`src/consolidation-proposal.ts`）三层禁止 `replace-global`，仅保留历史回执只读兼容（技术债见 [Issue #5](https://github.com/sillht/dsh-memory-lite/issues/5)）。
- **证据投影增强与上限放宽**（`ebb51cc`）：
  - 失败工具保留脱敏并截断至末尾 300 字的 `errorSummary`（含 `Error` 实例兼容），方便提炼踩坑经验；
  - 超长纯文本（>6 KiB）自动折叠为头尾各 2 KiB + 省略标记；
  - 默认 `maxInputBytes` 放宽至 256 KiB，`timeoutMs` 放宽至 180 秒。
- **交互闭环：忽略 / 撤销忽略 + 对话内已整理联动**（`a37fe99`、`dc9a48f`）：
  - 新增 `skipped` / `in-chat-committed` 两种终态回执与 `sessions/skip`、`sessions/unskip` RPC；
  - 聊天中调 `memory_update` 写工作区后自动标记并在会话结束时晋升为“对话内已整理”；
  - 全量待整理会话均提供「忽略 / 撤销忽略」按钮，零模型调用、不删原始聊天。
- **DSH Session Format V4 兼容修复**（`15fc6d8`）：
  - 将整理 worker 注入消息的 `source` 从 V3 格式升级为 V4 规范 `{ kind: 'plugin:dsh-memory' }`，修复 DSH 0.2.x 写盘拒收报错。
