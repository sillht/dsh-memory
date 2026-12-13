# Contributing to DSH Memory Lite

感谢你参与 **DSH Memory Lite**（`@sillht/dsh-memory-lite`）。提交变更前请先阅读 [AGENTS.md](AGENTS.md) 中的产品边界、目录结构与实现规则。

## 开发环境

- Node.js `^22.19.0 || >=24.0.0`；
- pnpm；
- 涉及真实 UI 或安装流程时，需要一份运行 DSH `>=0.3.0-rc.1 <0.4.0-0` 的 DeepSeek Harness Web profile。

```sh
pnpm install
pnpm run check
```

## 提交变更

1. 先创建 Issue 或在 Pull Request 中清楚描述问题、期望行为和范围；小型修复可以直接提交 PR。
2. 保持改动聚焦，不混入无关重构或手工修改 `lib/` 构建产物。
3. 为行为变化补充相应单元测试；只报告实际运行过的验证。
4. UI 变化请构建 Client，并在真实安装的 DSH Web 设置页中人工验证，建议在 PR 中附验证步骤或截图。
5. 非平凡架构、行为、安全、持久化或协议选择，应在 `docs/decisions/implemented/` 增加决策记录。
6. 提交前运行 `pnpm run check`。

详细命令、验收步骤与本地发布流程见 [docs/development.md](docs/development.md)。

## 设计边界

- 保持 Session-native、local-first、轻量化（不引入外部记忆 Provider、向量库或图谱）；
- 权威记忆必须是 `$DSH_HOME/memory` 下可读的 Markdown；
- 持久 scope 只包含 `global` 和 `workspace`；离线会话整理只更新工作区记忆，不修改 `GLOBAL.md`；
- 所有持久写入必须通过 `MemoryStore`；
- Browser/Host wire value 必须在两侧进行运行时校验；
- 不要添加跨 Workspace recall、外部记忆 Provider 或模型侧 `memory_recall`，除非先完成明确的设计变更和证据评估。

## Pull Request 说明

请在 PR 中包含：

- 变更目的和用户可见结果；
- 涉及的关键文件或决策；
- 实际运行的测试命令及结果；
- 尚未验证的部分；
- UI 改动的截图或验证说明（如适用）。

## English

Contributions to **DSH Memory Lite** (`@sillht/dsh-memory-lite`) are welcome. Before changing behavior, read [AGENTS.md](AGENTS.md) and the relevant documents under `docs/`. Keep changes scoped, add tests for behavior changes, run `pnpm run check`, and report only checks that were actually executed. UI changes should be verified in a real installed DSH Web settings page (`>=0.3.0-rc.1 <0.4.0-0`), with verification notes or screenshots attached to the PR when helpful.
