<p align="center">
  <img src="docs/assets/dsh-memory-lite-logo.svg" alt="DSH Memory Lite logo" width="112" />
</p>

<h1 align="center">DSH Memory Lite</h1>

<p align="center">
  <code>@sillht/dsh-memory-lite</code> — 为 DeepSeek Harness 打造的透明、基于本地 Markdown 的轻量化记忆插件。
</p>

<p align="center">
  中文 · <a href="README.en.md">English</a> · <a href="CHANGELOG.md">更新日志</a>
</p>

<p align="center">
  <img src="https://badgen.net/badge/version/1.5.0/2563EB" alt="version 1.5.0" />
  <img src="https://badgen.net/badge/DSH/%3E%3D0.3.0-rc.1/3B82F6" alt="DSH >=0.3.0-rc.1" />
  <img src="https://badgen.net/badge/license/MIT/10B981" alt="MIT license" />
</p>

<div align="center">

[设计灵感](#设计灵感) · [核心能力](#核心能力) · [安装](#安装) · [开始使用](#开始使用) · [数据与隐私](#数据与隐私) · [文档](#文档)

</div>

> **Fork 与评测说明**：本项目基于 [`hr98w/dsh-memory`](https://github.com/hr98w/dsh-memory)（v0.1.5，MIT 协议）二次开发并更名为 **DSH Memory Lite**，特别感谢原作者 [`hr98w`](https://github.com/hr98w) 的开创性工作（原作者在原项目中提供过 LoCoMo-10 基准评测与[结果报告](https://hr98w.github.io/dsh-memory/)）。本分支按个人使用习惯，对 **UI 界面、无痕后台整理、交互体验与整理提示词（Prompt）等** 做了较多调整与重构，未另行复跑评测。

---

## 设计灵感

**DSH Memory Lite** 借鉴了两种已经在 Coding Agent 中验证过的简单机制，把它做成一个**够用、轻巧、看得见也改得动**的本地记忆插件：

- **借鉴 [Claude Code](https://code.claude.com/docs/en/memory)**：用精简的 `MEMORY.md` 作为工作区索引，详细记忆以独立 Markdown 文件存放，由 Agent 按需读取，不把全部历史对话塞进上下文。
- **借鉴 [Codex](https://learn.chatgpt.com/docs/customization/memories)**：从已结束且稳定的历史会话中提炼可复用的项目事实与经验，持续沉淀到对应工作区。

**定位与能力边界**：
- 本插件专注**轻量化文件记忆**——不引入向量数据库、知识图谱或任何外部依赖服务。
- 仅整理顶层主会话（含分叉会话），**自动排除**子 Agent 与侧边临时会话。
- **明确不做后台自动整理全局记忆（`GLOBAL.md`）**：全局记忆会自动注入所有新会话，本身变动频率很低；如果每次整理会话都顺带分析和重写全局记忆，不仅会带来不必要的 Token 消耗，还容易误改核心个人偏好。因此 `GLOBAL.md` 仅支持在设置页手动编辑，或在对话中明确要求 Agent 调用 `memory_update` 写入。

---

## 核心能力

| 能力 | 说明 |
|---|---|
| 本地 Markdown 存储 | 所有记忆直接以可读、可备份的 Markdown 文件保存在 `$DSH_HOME/memory/` 下，无黑盒数据库 |
| Global / Workspace 隔离 | `GLOBAL.md` 保存跨项目个人偏好并自动注入新会话；项目事实与经验仅归属对应工作区 |
| 索引 + 按需渐进读取 | 对话时仅提供全局记忆与当前工作区 `MEMORY.md` 索引，详细文件由 Agent 在需要时按需打开 |
| 默认无痕后台整理 | 直连 DSH 原生 `ctx.llm.prepareCall()` 在内存中运行，不创建临时会话、不留侧栏「未分组」与缓存垃圾（完全使用设置页指定的整理模型；排错时可按需开启「保留整理审计会话」） |
| 排队整理与清晰状态反馈 | 支持连续点击排队串行整理、关闭设置页后台继续执行；精确判定「对话内已整理」；遇到内容过长、超时或模型调用失败时持久化展示状态与处理建议 |
| 主题自适应极简设置页 | 对齐 DSH 官方 CSS 主题变量（自动跟随浅色 / 深色及各类 DSH 主题插件），工作区记忆默认折叠、按需展开编辑，支持中英文双语界面 |

---

## 安装

### 环境要求

- DeepSeek Harness `>=0.3.0-rc.1 <0.4.0-0`（Desktop 或 `dsh web`；不再兼容 `0.2.x`）
- 如需从源码构建：Node.js `^22.19.0 || >=24.0.0` 与 `pnpm`

### 通过 npm 安装（推荐）

```sh
# DSH Desktop / 默认 profile
dsh plugin add @sillht/dsh-memory-lite

# 如果使用 dsh web
dsh plugin --profile web add @sillht/dsh-memory-lite
```

> **升级提示**：如果此前安装过上游 `@hr98w/dsh-memory` 或旧包名 `@sillht/dsh-memory`，请先卸载旧包再安装新包（**卸载插件不会删除 `~/.dsh/memory` 中的记忆文件**）。安装完成后请**完全退出并重启** DSH Desktop 或 `dsh web`。

### 从本地 `.tgz` 或源码安装

```sh
# 方式 A：安装离线 .tgz 包
dsh plugin add ./sillht-dsh-memory-lite-1.5.0.tgz

# 方式 B：从源码构建并安装
pnpm install
pnpm run build
dsh plugin add .
```

---

## 开始使用

1. **指定会话整理模型**：确保在 DSH 的「模型」页面已激活至少一个文本模型，然后打开「设置 → 记忆 → 设置」，选择专门用于**后台「会话整理」**的模型供应商与模型 ID。（而在日常对话里直接让 Agent 记住某件事、触发 `memory_update` 工具时，使用的是你当前正在聊天的那个模型。）
2. **管理全局记忆**：在「全局记忆」页填写你的跨项目通用偏好（如回复语言、代码风格约定），或在对话中直接要求 Agent 写入全局记忆。
3. **体验跨会话记忆**：在某个工作区对话中告诉 Agent：“记住，这个项目的发布检查代号是松果。”确认 `memory_update` 写入成功后，新开同工作区会话追问，即可验证它已记住并在「工作区记忆」中查看对应 Markdown 文件。
4. **整理历史会话**：在「会话整理」页选择可整理的会话点击「整理」（支持连续点击加入串行队列），整理完成后可在「工作区记忆」中查看或编辑生成的主题记录。
   - **什么时候可以点击「整理」？** 只有当该会话的 Agent 实例已经从 DSH 内存中释放（不再处于活跃状态）时，状态才会从「正在运行」变为可整理。如果你刚结束一个对话、界面仍显示「正在运行」，说明 DSH 还在内存中保留着该会话，待其释放或**重启 DSH** 后即可点击整理。

---

## 数据与隐私

当前版本（v1.5.0）在 `$DSH_HOME/memory/` 下的真实目录结构如下（未设置 `DSH_HOME` 时自动解析为用户主目录下的 `.dsh/memory`）：

```text
$DSH_HOME/memory/
├── GLOBAL.md                             # 全局记忆（自动注入所有新会话）
├── settings.yml                          # 插件设置（整理模型、Debug 与审计开关）
├── reviews/
│   ├── review-<hash>.md                  # 单次会话整理的精简回执
│   └── in-chat-markers.json              # 对话内触发 memory_update 的覆盖标记
├── debug/<review-id>/attempt-<n>.jsonl   # 仅在手动开启 Debug 日志后写入（不含对话正文）
├── consolidator-workspace/               # 仅在手动开启「保留整理审计会话」时按需创建
└── workspaces/<workspace-key>/
    ├── .workspace.json                   # 保存工作区原始显示名（支持中文与特殊字符）
    ├── MEMORY.md                         # 自动派生的工作区索引（可随时重建）
    └── <memory-name>.md                  # 权威主题记忆文件
```

- **访问权限边界**：设置页管理界面与 `/memory` RPC 通道沿用 DSH Connection 的 Host/Origin 与登录准入机制（支持本地桌面端与反代/云端部署），并在宿主提供 `peer` 身份元数据时校验 `owner` 身份；API Key 始终由 DSH 托管，不经插件保存。
- **默认无痕运行**：后台整理默认通过 DSH 原生 `ctx.llm.prepareCall()` 直接在内存中调用你指定的模型，不会新建临时会话，也不会产生 `consolidator-workspace/`、侧栏「未分组」或投影缓存残留。
- **数据流向透明**：“本地优先”指权威记忆保存在本机 Markdown 文件，并不代表模型推理离线。正常对话会将当前可见记忆发送给当前会话模型；手动会话整理会将筛选后的对话内容与当前工作区记忆发送给你在设置页指定的整理模型服务商。
- **日志脱敏与并发**：Debug 日志默认关闭，开启后也只记录脱敏阶段与错误链，不记录对话正文或凭据。请保持同一 `$DSH_HOME` 目录仅由一个 DSH 进程写入；安全问题请参见 [SECURITY.md](SECURITY.md)。

---

## 文档

- [更新日志](CHANGELOG.md)：各版本完整改动记录
- [架构说明](docs/architecture.md)：组件划分与 Host / Browser 请求流
- [设计文档](docs/design.md)：稳定产品规则与边界
- [Session 整理设计](docs/session-consolidation.md)：整理流程、状态机与数据契约
- [路线图](docs/roadmap.md)：已完成里程碑与后续方向
- [开发指南](docs/development.md)：本地检查命令、验证矩阵与发版步骤
- [决策记录](docs/decisions/implemented/)：关键架构与交互决策记录

---

## 开源协议

本项目基于 **MIT License** 开源（详见 [LICENSE](LICENSE)）：

- 上游原项目：[`hr98w/dsh-memory`](https://github.com/hr98w/dsh-memory) — `Copyright (c) 2026 hr98w`（MIT License）
- 本项目二次开发与维护：[`sillht/dsh-memory-lite`](https://github.com/sillht/dsh-memory-lite) — `Copyright (c) 2026 sillht`（MIT License）

欢迎自由使用、修改与再分发，请按 MIT 协议要求保留上述版权声明与许可证文件。
