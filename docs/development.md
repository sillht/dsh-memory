# Development

仓库开发约束见根目录 [AGENTS.md](../AGENTS.md)。本文只维护命令、验证矩阵和发布步骤。

## 环境

- Node.js `^22.19.0 || >=24.0.0`；
- pnpm；
- 一份可运行的 DeepSeek Harness `>=0.3.0-rc.1 <0.4.0-0`，用于最终 Bundle 安装冒烟。

## 命令

```sh
pnpm run typecheck
pnpm run test
pnpm run build
```

`pnpm run check` 按上述顺序运行当前代码门禁。

## 验证矩阵

| 改动 | 最小证据 |
|---|---|
| 纯文档 | 检查相对链接、文件名和当前状态描述 |
| MemoryStore | 相关 Store 测试 + typecheck |
| RPC protocol | protocol 测试中的合法与非法 wire value + typecheck |
| Host wiring | plugin 测试；涉及模型可见内容时补 assembled replay/snapshot |
| Browser UI | client build + 真实安装页面人工验证 |
| package/Bundle | `pnpm run check` + `npm pack --dry-run` + 隔离 profile 安装冒烟 |

迭代时运行最窄证据；交付代码前运行一次 `pnpm run check`。只报告实际执行过的命令。

## 本地安装冒烟

### 多进程写入诊断

使用 Node.js 24，在仓库根目录执行：

```sh
node --experimental-transform-types scripts/check-memory-concurrency.mjs
```

脚本创建临时记忆目录和两个独立子进程，在真实文件读取之后插入测试屏障，让两个写入者都拿到同一旧版本，再按顺序放行提交。当前 Global、Workspace 都会输出 `lostUpdate: true`。这是已知缺陷的诊断，不是安全性测试通过；退出码 0 只代表诊断正常执行。脚本退出时清理临时目录，不读取用户 DSH 配置、不调用模型。

后续修复需证明旧版本最多一个提交成功，并覆盖读取与目录交换并发、锁持有进程异常退出、receipt/settings 协调；目前应使用单写入进程。

### Web 安装

验证 Connection 兼容补丁（需要已安装依赖的 DSH 源码仓库；不读取用户 profile、不调用模型）：

```sh
pnpm run build
node scripts/check-memory-rpc.mjs /absolute/path/to/deepseek-harness
```

脚本使用真实补丁算法和 Connection，检查当前 web-app `connection` row 的 `webStartup` 配置依赖、`webServer` 注册、未打补丁时的子 fiber 失败、路由卸载，以及缺少 Connection 的 Headless 组合。它只创建临时记忆目录并在退出时清理，不启动 HTTP 服务或验证浏览器认证。真实页面仍需按下面步骤人工验证。标准 Headless 没有 `connection` row 时会提示跳过该补丁，不影响启动。

```sh
pnpm run build
dsh plugin --profile web add /absolute/path/to/dsh-memory-lite
dsh --profile web --dump-config
dsh web --no-open
```

确认：

1. dump config 包含 `id: dsh-memory`（包名 `@sillht/dsh-memory-lite`），且 `connection` row 的 `inject` 同时包含 `webStartup` 与 `webServer`；
2. Web boot 打印访问 URL，且没有 `startup failed`、`plugin tree failed to load` 或 missing-service 列表；
3. `__DSH_BOOT__` 包含 `@sillht/dsh-memory-lite` Client；
4. 启动页插件清单中的 `/plugins/@sillht/dsh-memory-lite/client.js?rev=...` 返回 Browser bundle，而不是 SPA fallback；
5. Settings 导航出现 Memory，顶部状态栏显示「已启用 · N 个工作区 · 全局记忆 ≈ X tokens」（本机记忆根目录路径位于「设置」Tab 并支持一键复制），而不是 `transport failure ... HTTP 405`；
6. Global 保存后 revision 变化，旧页面保存得到 conflict；
7. Headless 不包含 `connection` 时仍能加载 Prompt 和 Tool。

### 手工验证 Session 整理与模型设置

1. 在 DSH Models 页面配置并激活至少一个文本模型，然后重启 Web；
2. 打开 Settings → Memory → 设置，确认列表与 DSH Models 页面一致，保存一个 route 后刷新仍保持选择；
3. 确认“记录详细调试日志”默认关闭；关闭时触发一次整理不会创建新的 debug 文件，开启并保存后新 attempt 会写入日志；
4. 在“会话整理”顶部横向工作区胶囊条切换两个 Workspace，确认下方列表只显示所选 Workspace 的 Session；同名 Workspace 不合并，无归属 Session 仍可从“未归属”查看；
5. 确认已有 DSH 标题作为主标题显示，无标题 Session 显示本地化占位，Session id 仍作为次要信息；
6. 选择“可以整理”的 Session 并触发整理；当前 revision 成功返回“已更新记忆”或“没有发现新的长期记忆”后，确认徽标变为“已整理”且隐藏操作按钮（对话内已整理则保留“重新整理”按钮）；失败结果仍可重试，Session 新增对话后仍可再次整理；
7. 开启 Debug 后若整理失败，复制页面显示的真实绝对 Debug 路径（`<memoryRoot>/debug/<review-id>/attempt-<n>.jsonl`），按 `stage` 从后往前查看错误的 `name`、`message`、`code`、`cause` 和 `stack`；
8. 对长 Session，确认 debug 的 `sourceEventBytes`、`evidenceBytes` 和 `workerInputBytes` 明显反映筛选效果；超过 `maxInputBytes`（默认 256 KiB）时显示 `evidence-too-large`，且不会创建 worker Agent；
9. 确认 `provider-failed` 对应 `agent-error`（其中 `MALFORMED_RESPONSE` / JSON 解析错误会自动重试 1 次），而装配、flush 或 dispose 问题显示为 `internal-error`；
10. 确认 debug 文件没有 source event、memory/proposal 正文或 API key。
11. 默认无痕模式下触发整理，确认不会创建任何临时会话、不会创建 `consolidator-workspace` 目录、DSH 侧边栏**不会**冒出「未分组」或 `Memory Consolidation` Workspace，且 `storages/session_projcache/sessions/` 下不残留对应 worker 文件；随后在设置页开启「保留整理审计会话」并保存，再触发整理，确认此时会创建或复用 `Memory Consolidation` Workspace 并挂接可回放的审计 Session，且该 Workspace 不会出现在 Memory 会话整理列表中。
12. 选择一个 DSH 声明较低 `defaultMaxTokens` 的模型和一个较高或未知上限的模型分别整理；开启 Debug 时确认 `worker-model-budget-resolved` 的 `effectiveMaxTokens` 前者不超过模型上限，后者不超过插件的 8192 ceiling。
13. 在 DSH 原生 Session 页面归档一个普通 Session，刷新 Memory 的“会话整理”，确认该 Session 完全消失；直接调用其 `sessions/consolidate` 也应在创建 worker 或调用模型前被拒绝。未归档 Session 仍正常显示。
14. 在“会话整理”页面连续点击 2–3 个待整理会话，确认只禁用对应行并显示“排队中 #N（点击取消）”与顶部“清空排队 (N)”；点击某个排队项可单独取消；在整理进行中关闭设置面板再重新打开，确认队列仍在后台串行执行并正常完成。
15. 如需确认多轮修正链路，开启 Debug 后使用会先产生非法 draft 的测试模型；确认同一 attempt 的 `proposalCalls` 增加、非法 draft 得到 rejected 结果，随后合法的 `final=true` proposal 才结束 worker。正常模型可以在一轮内直接完成，不强制产生多轮调用。
16. 在“会话整理”中选择一个待整理会话，点击“忽略”，确认零模型调用即变为“已忽略”徽章且原聊天记录未被删除；再点击“撤销忽略”，确认立即恢复为可整理状态并重新展示“忽略”与“整理会话”按钮。
17. 在 DSH 对话中让 Agent 调用 `memory_update`（`update_workspace`）写入工作区记忆且之后无新用户消息，待会话释放后刷新“会话整理”，确认自动显示“对话内已整理”徽章并保留“重新整理”按钮（点击可传入 `forceInChat: true` 触发离线重整）；若最后一次成功的工作区 `memory_update` 之后还有新的用户追问，确认不会被误标为“对话内已整理”。
18. 触发一次会话整理，确认不会修改 `GLOBAL.md`，仅更新对应工作区记忆；且失败工具报错若含 `data.error`，整理证据会保留脱敏后的末尾 ≤300 字符摘要。
19. 在 DSH `0.3.0-rc.1+` 上重启后打开「会话整理」，确认冷会话标题正常显示而非全员「未命名会话」；新建子 Agent 会话和侧边对话，确认均被自动排除；对主线会话执行 Fork 后确认保留在列表中并带有「分叉」标签。
20. 打开「工作区记忆」，确认工具栏「查看索引」抽屉按钮可切换显示派生索引，且每条「记忆记录」默认折叠为单行摘要；点击条目标题栏可单独展开编辑，点击「全部展开 / 全部折叠」可一键切换，点击「新增记录」自动展开新卡片，切换工作区后重置为默认折叠。
21. 触发一次超 256 KiB（`evidence-too-large`）、超时（`timeout`）或模型调用失败（`provider-failed`）的整理后离开设置页再返回，确认会话卡片持久化展示对应的状态徽章与操作指引，且超长会话突出「忽略」操作。

Host entry 受 Node ESM module cache 影响，修改后必须重启 Web。Client bundle 变更需要重建、重新安装并刷新页面。

## 发布与分发

### npm 公开包发布（本地手工 + 2FA）

本仓库已移除上游遗留的 GitHub Actions OIDC 自动发布 workflow（`.github/workflows/publish.yml`），统一采用本地手工 `npm publish` + 2FA 发布，避免推送 tag 时误触发或因上游仓库条件锁定导致静默跳过。

`@sillht/dsh-memory-lite` 采用 **Issue → 分支 → `pnpm run check` → PR (`Closes #N`) → Merge → Tag / Release → 本地手工 npm publish + 2FA** 流程：

```sh
pnpm run check
npm pack --dry-run
npm publish --registry=https://registry.npmjs.org/
```

如需离线 `.tgz` 打包，可运行 `pnpm pack`（会自动先执行 `prepack` 即 `pnpm run check`），生成 `sillht-dsh-memory-lite-<version>.tgz`。安装方式见根目录 [README.md](../README.md#安装)，安装或升级后需完全重启 DSH Desktop / `dsh web`。

未被明确要求时，不自动执行 `npm publish`、强制推送或破坏性操作。

## 变更纪律

- 非平凡行为变化增加 `docs/decisions/implemented/<kind>/` 记录；
- 生成的 `lib/` 只由构建产生，不手工编辑；
- 新模型可见内容必须能从 Session 日志重建；
- 新 RPC endpoint 同时验证 request 和 response；
- 新 mutation 必须通过 `MemoryStore`，不得直接写 `$DSH_HOME/memory`。
